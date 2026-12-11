const crypto = require('crypto')
const { Op, QueryTypes } = require('sequelize')
const { v4: uuidv4 } = require('uuid')
const Database = require('../Database')
const BookFinder = require('../finders/BookFinder')
const AudiobookDBError = require('../providers/AudiobookDBError')
const Logger = require('../Logger')
const SocketAuthority = require('../SocketAuthority')
const TaskManager = require('./TaskManager')
const cron = require('../libs/nodeCron')
const htmlSanitizer = require('../utils/htmlSanitizer')
const { getTitleIgnorePrefix } = require('../utils')

const PROVIDER = 'audiobookdb'
const PROJECTION = 'legacy-exact@1'
const NORMALIZER_VERSION = 'audiobookdb-refresh-v1'
const SUPPORTED_PARTS = ['metadata', 'cover', 'chapters']
const MAX_SELECTION_ITEMS = 500
const MAX_PREVIEW_ITEMS = 50
const MAX_PREVIEW_AGE_MS = 15 * 60 * 1000
const MAX_DECISIONS = 50
const MAX_FIELDS_PER_DECISION = 30
const MAX_PAGE_SIZE = 100
const MAX_SCHEDULE_BUDGET = 10000
const ACTIVE_JOB_STATUSES = ['queued', 'running', 'paused']
const APPLY_FIELDS = new Set(['title', 'subtitle', 'description', 'publisher', 'publishedDate', 'publishedYear', 'language', 'asin', 'isbn', 'explicit', 'narrators'])

class RefreshError extends Error {
  constructor(status, message, details = null) {
    super(message)
    this.name = 'RefreshError'
    this.status = status
    this.details = details
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (!value || typeof value !== 'object') return value
  return Object.keys(value).sort().reduce((result, key) => {
    result[key] = canonical(value[key])
    return result
  }, {})
}

function stableStringify(value) {
  return JSON.stringify(canonical(value))
}

function fingerprint(value) {
  const serialized = stableStringify(value)
  return crypto.createHash('sha256').update(serialized === undefined ? 'undefined' : serialized).digest('hex')
}

function normalizeComparable(value, field) {
  if (value === undefined) return undefined
  if (typeof value === 'string') {
    const normalized = field === 'description' ? htmlSanitizer.stripAllTags(value) : value
    const text = normalized.normalize('NFKC').replace(/\s+/g, ' ').trim()
    return field === 'genres' || field === 'tags' ? text.toLocaleLowerCase('en-US') : text
  }
  if (Array.isArray(value)) {
    if (field === 'series') return value.map((entry) => normalizeComparable({ series: entry?.series ?? entry?.name, sequence: entry?.sequence ?? null }, 'seriesEntry'))
    const values = value.map((entry) => normalizeComparable(entry, field))
    if (field === 'genres' || field === 'tags') {
      return values.sort((a, b) => stableStringify(a).localeCompare(stableStringify(b)))
    }
    return values
  }
  if (!value || typeof value !== 'object') return value
  return Object.keys(value).sort().reduce((result, key) => {
    result[key] = normalizeComparable(value[key], key)
    return result
  }, {})
}

function valuesEqual(a, b, field) {
  return stableStringify(normalizeComparable(a, field)) === stableStringify(normalizeComparable(b, field))
}

function isEmpty(value) {
  return value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0)
}

function parsePage(query) {
  const page = Number.parseInt(query.page, 10)
  const limit = Number.parseInt(query.limit, 10)
  return {
    page: Number.isInteger(page) && page > 0 ? Math.min(page, 100000) : 1,
    limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_PAGE_SIZE) : 20
  }
}

function iso(value) {
  return value ? new Date(value).toISOString() : undefined
}

function metadataSpecs(snapshot) {
  return [
    ['title', 'metadata', 'metadata', snapshot.metadata?.title],
    ['subtitle', 'metadata', 'metadata', snapshot.metadata?.subtitle],
    ['description', 'metadata', 'metadata', snapshot.metadata?.description],
    ['authors', 'credits', 'metadata', snapshot.metadata?.authorNames],
    ['narrators', 'credits', 'metadata', snapshot.metadata?.narratorNames],
    ['publisher', 'metadata', 'metadata', snapshot.metadata?.publisher],
    ['publishedDate', 'metadata', 'metadata', snapshot.metadata?.publishedDate],
    ['publishedYear', 'metadata', 'metadata', snapshot.metadata?.publishedYear],
    ['language', 'metadata', 'metadata', snapshot.metadata?.language],
    ['asin', 'metadata', 'metadata', snapshot.metadata?.asin],
    ['isbn', 'metadata', 'metadata', snapshot.metadata?.isbn],
    ['explicit', 'metadata', 'metadata', snapshot.metadata?.explicit],
    ['genres', 'metadata', 'metadata', snapshot.metadata?.genres],
    ['tags', 'metadata', 'metadata', snapshot.metadata?.tags],
    ['series', 'series', 'metadata', snapshot.metadata?.series],
    ['cover', 'cover', 'cover', snapshot.cover],
    ['chapters', 'chapters', 'chapters', snapshot.chapters]
  ]
}

function localValues(item) {
  const media = item.media
  const authors = Array.isArray(media.authors) ? media.authors.map((author) => author?.name).filter((name) => typeof name === 'string') : []
  const series = Array.isArray(media.series) ? media.series.map((entry) => ({
    name: entry?.name,
    sequence: entry?.bookSeries?.sequence ?? entry?.sequence ?? null
  })).filter((entry) => typeof entry.name === 'string') : []
  return {
    title: media.title,
    subtitle: media.subtitle,
    description: media.description,
    authors,
    narrators: Array.isArray(media.narrators) ? media.narrators : [],
    publisher: media.publisher,
    publishedDate: media.publishedDate,
    publishedYear: media.publishedYear,
    language: media.language,
    asin: media.asin,
    isbn: media.isbn,
    explicit: media.explicit,
    genres: Array.isArray(media.genres) ? media.genres : [],
    tags: Array.isArray(media.tags) ? media.tags : [],
    series,
    cover: media.coverPath || null,
    chapters: Array.isArray(media.chapters) ? media.chapters : []
  }
}

function partAvailability(snapshot, part) {
  return snapshot.availability?.[part] || 'unknown'
}

function computeNextRunAt(expression, from = new Date()) {
  if (!cron.validate(expression)) return null
  const fields = String(expression).trim().split(/\s+/)
  if (fields.length !== 5) return null

  const parseField = (value, min, max, names = null) => {
    const result = new Set()
    const normalized = value.toUpperCase()
    for (const part of normalized.split(',')) {
      const [rangePart, stepText] = part.split('/')
      const step = stepText ? Number(stepText) : 1
      if (!Number.isInteger(step) || step < 1) return null
      let start
      let end
      if (rangePart === '*') {
        start = min
        end = max
      } else if (rangePart.includes('-')) {
        const [a, b] = rangePart.split('-')
        start = names?.[a] ?? Number(a)
        end = names?.[b] ?? Number(b)
      } else {
        start = names?.[rangePart] ?? Number(rangePart)
        end = stepText ? max : start
      }
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) return null
      for (let current = start; current <= end; current += step) result.add(current)
    }
    return result
  }

  const months = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 }
  const weekdays = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 }
  const minuteSet = parseField(fields[0], 0, 59)
  const hourSet = parseField(fields[1], 0, 23)
  const daySet = parseField(fields[2], 1, 31)
  const monthSet = parseField(fields[3], 1, 12, months)
  const weekdaySet = parseField(fields[4], 0, 7, weekdays)
  if (!minuteSet || !hourSet || !daySet || !monthSet || !weekdaySet) return null

  const dayIsWildcard = fields[2] === '*'
  const weekdayIsWildcard = fields[4] === '*'
  const cursor = new Date(from)
  cursor.setUTCSeconds(0, 0)
  cursor.setUTCMinutes(cursor.getUTCMinutes() + 1)
  const maxMinutes = 366 * 24 * 60
  for (let index = 0; index < maxMinutes; index++, cursor.setUTCMinutes(cursor.getUTCMinutes() + 1)) {
    const weekday = cursor.getUTCDay()
    const dayMatches = daySet.has(cursor.getUTCDate())
    const weekdayMatches = weekdaySet.has(weekday) || (weekday === 0 && weekdaySet.has(7))
    const calendarMatches = dayIsWildcard ? weekdayMatches : weekdayIsWildcard ? dayMatches : dayMatches || weekdayMatches
    if (minuteSet.has(cursor.getUTCMinutes()) && hourSet.has(cursor.getUTCHours()) && monthSet.has(cursor.getUTCMonth() + 1) && calendarMatches) {
      return new Date(cursor)
    }
  }
  return null
}

class AudiobookDBRefreshManager {
  constructor(provider = BookFinder.audiobookdb) {
    this.provider = provider
    this._creationChain = Promise.resolve()
    this._workerPromise = null
    this._stopping = false
    this._wakeTimer = null
    this._tasks = new Map()
    this._scheduleTasks = new Map()
    this._previewJobs = new Map()
    this._previewProposals = new Map()
    this._previewResources = new Map()
    this._previewBindings = new Map()
    this._previewIdempotency = new Map()
    this._previewWorker = null
    this._previewExpiryTimer = null
    this._initPromise = null
  }

  async _expireDurableState() {
    const retentionDays = Number.parseInt(process.env.AUDIOBOOKDB_REFRESH_RETENTION_DAYS || '', 10)
    if (!Number.isInteger(retentionDays) || retentionDays < 1) return
    const cutoff = new Date(Date.now() - retentionDays * 86400000)
    const now = new Date()
    await Database.sequelize.transaction(async (transaction) => {
      await Database.models.refreshProposal.destroy({ where: { expiresAt: { [Op.lte]: now } }, transaction })
      await Database.models.refreshResourcePart.destroy({ where: { updatedAt: { [Op.lte]: cutoff } }, transaction })
      await Database.models.refreshIdempotency.destroy({ where: { createdAt: { [Op.lte]: cutoff } }, transaction })
      const expiredJobs = await Database.models.refreshJob.findAll({
        attributes: ['id'],
        where: { status: { [Op.notIn]: ACTIVE_JOB_STATUSES }, completedAt: { [Op.lte]: cutoff } },
        transaction
      })
      const expiredJobIds = expiredJobs.map((job) => job.id)
      if (expiredJobIds.length) {
        await Database.models.refreshWork.destroy({ where: { jobId: expiredJobIds }, transaction })
        await Database.models.refreshJob.destroy({ where: { id: expiredJobIds }, transaction })
      }
      await Database.models.refreshScheduleSlot.destroy({ where: { dueSlotUtc: { [Op.lte]: cutoff } }, transaction })
    })
  }

  getCapabilities() {
    const requestedMode = String(process.env.AUDIOBOOKDB_REFRESH_MODE || 'disabled').toLowerCase()
    const hasKey = Boolean(this.provider.apiKey && this.provider.apiKey !== 'anonymous')
    const previewAllowed = process.env.AUDIOBOOKDB_REFRESH_PREVIEW_ALLOWED === 'true'
    const storageApproved = process.env.AUDIOBOOKDB_REFRESH_STORAGE_APPROVED === 'true'
    const backupApproved = process.env.AUDIOBOOKDB_REFRESH_BACKUP_APPROVED === 'true'
    const retentionDays = Number.parseInt(process.env.AUDIOBOOKDB_REFRESH_RETENTION_DAYS || '', 10)
    const maxRequestCost = Number.parseInt(process.env.AUDIOBOOKDB_REFRESH_MAX_REQUEST_COST || '', 10)
    let mode = 'disabled'
    let blockingReason = null

    if (!hasKey) {
      blockingReason = 'An AudiobookDB account API key is required.'
    } else if (requestedMode === 'preview') {
      if (previewAllowed) mode = 'preview'
      else blockingReason = 'Transient AudiobookDB preview use has not been enabled by the operator.'
    } else if (requestedMode === 'durable') {
      if (!storageApproved || !backupApproved || !Number.isInteger(retentionDays) || retentionDays < 1) {
        blockingReason = 'Durable AudiobookDB storage requires approved retention and backup policies.'
      } else if (!Number.isInteger(maxRequestCost) || maxRequestCost < 1) {
        blockingReason = 'Durable refresh requires the advertised maximum cost of an exact-read request.'
      } else {
        mode = 'durable'
      }
    } else {
      blockingReason = 'AudiobookDB refresh is disabled by server configuration.'
    }

    return {
      enabled: mode !== 'disabled',
      mode,
      supportedModes: ['disabled', 'preview', 'durable'],
      parts: mode === 'disabled' ? [] : [...SUPPORTED_PARTS],
      supportsLinkedProfiles: false,
      blockingReason: blockingReason || undefined,
      reportOnlyByDefault: true,
      maxPreviewItems: MAX_PREVIEW_ITEMS,
      maxPreviewLifetimeMs: MAX_PREVIEW_AGE_MS,
      maxRequestCost: Number.isInteger(maxRequestCost) && maxRequestCost > 0 ? maxRequestCost : undefined,
      legacyAdapter: mode !== 'disabled'
    }
  }

  async init() {
    if (this._initPromise) return this._initPromise
    this._stopping = false
    this._initPromise = (async () => {
      if (this.getCapabilities().mode === 'durable') {
        await this._expireDurableState()
        const [jobs, schedules] = await Promise.all([
          Database.models.refreshJob.findAll({ where: { status: ['queued', 'running', 'paused'] }, order: [['createdAt', 'ASC']] }),
          Database.models.refreshSchedule.findAll({ where: { enabled: true } })
        ])
        for (const job of jobs) {
          if (job.status === 'running') {
            await job.update({ status: 'queued', phase: 'queued', resumeAt: null })
            await Database.models.refreshWork.update(
              { status: 'queued', phase: 'queued' },
              { where: { jobId: job.id, status: 'running' } }
            )
          } else if (job.status === 'paused') {
            if (job.resumeAt && job.resumeAt > Date.now()) this._scheduleWake(job.resumeAt)
            else await job.update({ status: 'queued', phase: 'queued', resumeAt: null })
          }
          this._ensureTask(job.id)
        }
        for (const schedule of schedules) {
          this._syncSchedule(schedule)
          await this._catchUpSchedule(schedule)
        }
        this._kickWorker()
      }
    })().finally(() => {
      this._initPromise = null
    })
    return this._initPromise
  }

  async stop() {
    this._stopping = true
    clearTimeout(this._wakeTimer)
    clearTimeout(this._previewExpiryTimer)
    this._wakeTimer = null
    this._previewExpiryTimer = null
    for (const scheduled of this._scheduleTasks.values()) scheduled.stop?.()
    this._scheduleTasks.clear()
    if (this._workerPromise) await this._workerPromise.catch((error) => Logger.error('[AudiobookDBRefreshManager] Worker stopped with an error', error))
    if (this._previewWorker) await this._previewWorker.catch((error) => Logger.error('[AudiobookDBRefreshManager] Preview worker stopped with an error', error))
    for (const task of this._tasks.values()) TaskManager.taskFinished(task)
    this._tasks.clear()
    this._previewJobs.clear()
    this._previewProposals.clear()
    this._previewResources.clear()
    this._previewBindings.clear()
    this._previewIdempotency.clear()
  }

  createCheck(user, request, idempotencyKey, options = {}) {
    const run = () => this._createCheck(user, request, idempotencyKey, options)
    const result = this._creationChain.then(run, run)
    this._creationChain = result.then(() => undefined, () => undefined)
    return result
  }

  async _createCheck(user, request, idempotencyKey, options = {}) {
    const capabilities = this.getCapabilities()
    if (!capabilities.enabled) throw new RefreshError(503, capabilities.blockingReason || 'AudiobookDB refresh is unavailable.')
    if (!user?.id || !user.isActive || !user.isAdminOrUp) throw new RefreshError(403, 'An active administrator is required.')
    if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 128) {
      throw new RefreshError(400, 'A valid Idempotency-Key header is required.')
    }
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new RefreshError(400, 'Invalid refresh request.')
    if (request.includeLinkedProfiles === true) throw new RefreshError(400, 'Linked author and series profiles are not supported by this refresh adapter.')

    const scope = this._normalizeScope(request.scope)
    const parts = [...new Set(Array.isArray(request.parts) ? request.parts : [])]
    if (!parts.length || parts.some((part) => !SUPPORTED_PARTS.includes(part)) || parts.some((part) => !capabilities.parts.includes(part))) {
      throw new RefreshError(400, 'The requested refresh parts are not supported.')
    }
    const normalizedRequest = { scope, parts: parts.slice().sort(), includeLinkedProfiles: false }
    const requestFingerprint = fingerprint(normalizedRequest)
    const discovery = await this._discoverScope(user, scope, options)
    const entries = discovery.entries
    if (capabilities.mode === 'preview' && entries.length > MAX_PREVIEW_ITEMS) {
      throw new RefreshError(413, `Preview checks are limited to ${MAX_PREVIEW_ITEMS} accessible linked books.`)
    }

    if (capabilities.mode === 'preview') {
      return this._createPreviewJob(user, normalizedRequest, requestFingerprint, entries, idempotencyKey, options)
    }
    return this._createDurableJob(user, normalizedRequest, requestFingerprint, entries, idempotencyKey, options)
  }

  _normalizeScope(scope) {
    if (!scope || typeof scope !== 'object' || Array.isArray(scope)) throw new RefreshError(400, 'A refresh scope is required.')
    if (scope.kind === 'item' && typeof scope.itemId === 'string' && scope.itemId) return { kind: 'item', itemId: scope.itemId }
    if (scope.kind === 'library' && typeof scope.libraryId === 'string' && scope.libraryId) return { kind: 'library', libraryId: scope.libraryId }
    if (scope.kind === 'selection' && Array.isArray(scope.itemIds)) {
      const itemIds = [...new Set(scope.itemIds.filter((id) => typeof id === 'string' && id))].sort()
      if (!itemIds.length || itemIds.length > MAX_SELECTION_ITEMS) throw new RefreshError(400, `Selections require 1 to ${MAX_SELECTION_ITEMS} library items.`)
      return { kind: 'selection', itemIds }
    }
    throw new RefreshError(400, 'Invalid refresh scope.')
  }

  async _discoverScope(user, scope, options = {}) {
    let itemIds = []
    if (scope.kind === 'item') {
      itemIds = [scope.itemId]
    } else if (scope.kind === 'selection') {
      itemIds = scope.itemIds
    } else {
      if (!user.checkCanAccessLibrary(scope.libraryId)) throw new RefreshError(403, 'You do not have access to this library.')
      const library = await Database.libraryModel.findByPk(scope.libraryId)
      if (!library) throw new RefreshError(404, 'Library not found.')
      if (library.mediaType !== 'book') throw new RefreshError(400, 'AudiobookDB refresh supports book libraries only.')
      const pageSize = 200
      const discovered = []
      if (options.scheduleSlot) {
        const maxRequestCost = Number.parseInt(process.env.AUDIOBOOKDB_REFRESH_MAX_REQUEST_COST || '', 10)
        const budget = Number(options.scheduleBudget)
        const maxReleases = Number.isInteger(maxRequestCost) && maxRequestCost > 0 ? Math.floor(budget / (maxRequestCost * 2)) : 0
        if (!Number.isInteger(budget) || maxReleases < 1) throw new RefreshError(400, 'The schedule budget must cover at least one exact release and parent-book read pair.')
        const releaseIds = new Set()
        let afterId = options.scheduleCursor || null
        let nextCursor = null
        let reachedLimit = false
        while (!reachedLimit) {
          const rows = await Database.sequelize.query(
            `SELECT li.id, identity.externalId FROM providerLibraryItemIdentities AS identity
             INNER JOIN libraryItems AS li ON li.id = identity.libraryItemId
             WHERE identity.provider = :provider AND li.libraryId = :libraryId AND li.mediaType = 'book'
               AND COALESCE(li.isMissing, 0) = 0 AND COALESCE(li.isInvalid, 0) = 0
               AND (:afterId IS NULL OR li.id > :afterId)
             ORDER BY li.id LIMIT :limit`,
            { replacements: { provider: PROVIDER, libraryId: scope.libraryId, afterId, limit: pageSize }, type: QueryTypes.SELECT }
          )
          if (!rows.length) {
            nextCursor = null
            break
          }
          let lastIncludedId = null
          for (const row of rows) {
            const validRelease = this.provider.constructor.isValidReleaseId(row.externalId)
            if (validRelease && !releaseIds.has(row.externalId) && releaseIds.size >= maxReleases) {
              reachedLimit = true
              break
            }
            if (validRelease) releaseIds.add(row.externalId)
            discovered.push(row.id)
            lastIncludedId = row.id
          }
          if (reachedLimit) {
            nextCursor = lastIncludedId || afterId
            break
          }
          if (rows.length < pageSize) {
            nextCursor = null
            break
          }
          afterId = rows[rows.length - 1].id
          nextCursor = afterId
        }
        options.scheduleSlot.nextCursor = nextCursor
      } else {
        let offset = 0
        while (true) {
          const rows = await Database.sequelize.query(
            `SELECT li.id FROM providerLibraryItemIdentities AS identity
             INNER JOIN libraryItems AS li ON li.id = identity.libraryItemId
             WHERE identity.provider = :provider AND li.libraryId = :libraryId AND li.mediaType = 'book'
               AND COALESCE(li.isMissing, 0) = 0 AND COALESCE(li.isInvalid, 0) = 0
             ORDER BY li.id LIMIT :limit OFFSET :offset`,
            { replacements: { provider: PROVIDER, libraryId: scope.libraryId, limit: pageSize, offset }, type: QueryTypes.SELECT }
          )
          if (!rows.length) break
          discovered.push(...rows.map((row) => row.id))
          offset += rows.length
        }
      }
      itemIds = discovered
    }

    const entries = []
    for (const itemId of itemIds) {
      const item = await Database.libraryItemModel.getExpandedById(itemId)
      if (!item) {
        if (scope.kind === 'library') continue
        throw new RefreshError(404, 'Library item not found.')
      }
      if (!user.checkCanAccessLibraryItem(item)) {
        if (scope.kind === 'library') continue
        throw new RefreshError(403, 'You do not have access to every selected item.')
      }
      const unavailable = item.isMissing || item.isInvalid
      const releaseId = !unavailable && item.mediaType === 'book' ? await Database.providerLibraryItemIdentityModel.getExternalId(item.id, PROVIDER) : null
      const validRelease = this.provider.constructor.isValidReleaseId(releaseId)
      entries.push({
        targetType: 'item',
        targetId: item.id,
        libraryId: item.libraryId,
        releaseId: validRelease ? releaseId : null,
        initialStatus: item.mediaType === 'book' && validRelease ? 'queued' : 'skipped',
        initialResult: item.mediaType === 'book' && validRelease ? null : { itemId: item.id, status: 'skipped' }
      })
    }
    return { entries }
  }

  async _createPreviewJob(user, normalizedRequest, requestFingerprint, entries, idempotencyKey, options) {
    this._prunePreview()
    const idempotencyId = `${user.id}\u0000${idempotencyKey}`
    const previous = this._previewIdempotency.get(idempotencyId)
    if (previous) {
      if (previous.fingerprint !== requestFingerprint) throw new RefreshError(409, 'The Idempotency-Key was already used for a different refresh request.')
      const previousJob = this._previewJobs.get(previous.jobId)
      if (previousJob && await this._canSeePreviewJob(user, previousJob)) return { jobId: previous.jobId, status: previousJob.status }
    }
    const now = Date.now()
    const jobId = uuidv4()
    const job = {
      id: jobId,
      requesterId: user.id,
      operation: 'check',
      status: 'queued',
      scope: normalizedRequest.scope,
      parts: normalizedRequest.parts,
      includeLinkedProfiles: false,
      trigger: options.trigger || 'interactive',
      phase: 'queued',
      counts: { total: entries.length, matched: 0, unchanged: 0, proposed: 0, skipped: 0, failed: 0 },
      createdAt: new Date(now),
      expiresAt: now + MAX_PREVIEW_AGE_MS,
      resumeAt: null,
      work: entries.map((entry) => ({ ...entry, id: uuidv4(), status: entry.initialStatus, phase: entry.initialStatus === 'queued' ? 'queued' : 'complete', attempts: 0, result: entry.initialResult }))
    }
    this._previewJobs.set(jobId, job)
    this._previewIdempotency.set(idempotencyId, { fingerprint: requestFingerprint, jobId })
    this._schedulePreviewCleanup()
    this._kickPreviewWorker()
    return { jobId, status: job.status }
  }

  async _createDurableJob(user, normalizedRequest, requestFingerprint, entries, idempotencyKey, options) {
    const idempotencyModel = Database.models.refreshIdempotency
    const jobModel = Database.models.refreshJob
    const workModel = Database.models.refreshWork
    const bindingModel = Database.models.refreshBinding
    const slot = options.scheduleSlot || null
    const response = await Database.sequelize.transaction(async (transaction) => {
      const previous = await idempotencyModel.findOne({ where: { requesterId: user.id, idempotencyKey }, transaction })
      if (previous) {
        if (previous.fingerprint !== requestFingerprint) throw new RefreshError(409, 'The Idempotency-Key was already used for a different refresh request.')
        const existingJob = await jobModel.findByPk(previous.jobId, { transaction })
        if (!existingJob || !await this._canSeeJob(user, existingJob, transaction)) throw new RefreshError(404, 'Refresh job not found.')
        return { jobId: existingJob.id, status: existingJob.status, existing: true }
      }

      if (slot) {
        const existingSlot = await Database.models.refreshScheduleSlot.findOne({ where: { libraryId: slot.libraryId, dueSlotUtc: slot.dueSlotUtc }, transaction })
        if (existingSlot) {
          const existingJob = await jobModel.findByPk(existingSlot.jobId, { transaction })
          return existingJob ? { jobId: existingJob.id, status: existingJob.status, existing: true } : null
        }
      }

      const activeJobs = await jobModel.findAll({ where: { status: ACTIVE_JOB_STATUSES }, order: [['createdAt', 'ASC']], transaction })
      const wanted = new Set(entries.map((entry) => entry.targetId))
      const equivalentKey = stableStringify({ scope: normalizedRequest.scope, parts: normalizedRequest.parts, includeLinkedProfiles: false })
      for (const activeJob of activeJobs) {
        const activeWork = await workModel.findAll({ where: { jobId: activeJob.id }, transaction })
        const activeKey = stableStringify({ scope: activeJob.scope, parts: (activeJob.parts || []).slice().sort(), includeLinkedProfiles: !!activeJob.includeLinkedProfiles })
        if (activeKey === equivalentKey && await this._canSeeJob(user, activeJob, transaction)) {
          if (slot) {
            await Database.models.refreshScheduleSlot.create({ libraryId: slot.libraryId, dueSlotUtc: slot.dueSlotUtc, jobId: activeJob.id }, { transaction })
            const scheduleRow = await Database.models.refreshSchedule.findByPk(slot.libraryId, { transaction })
            if (scheduleRow) {
              await scheduleRow.update({
                lastRunAt: new Date(),
                nextRunAt: slot.nextRunAt || null,
                cursorItemId: slot.nextCursor || null,
                coalescedSlots: (scheduleRow.coalescedSlots || 0) + 1
              }, { transaction })
            }
          }
          return { jobId: activeJob.id, status: activeJob.status, existing: true }
        }
        const overlap = activeWork.some((work) => wanted.has(work.targetId) && ['queued', 'running', 'paused'].includes(work.status))
        if (overlap) {
          const details = activeJob.requesterId === user.id && await this._canSeeJob(user, activeJob, transaction) ? { activeJobId: activeJob.id } : undefined
          throw new RefreshError(409, 'An AudiobookDB refresh is already active for part of this scope.', details)
        }
      }

      const jobId = uuidv4()
      const job = await jobModel.create({
        id: jobId,
        requesterId: user.id,
        operation: 'check',
        status: 'queued',
        scope: normalizedRequest.scope,
        parts: normalizedRequest.parts,
        includeLinkedProfiles: false,
        trigger: options.trigger || 'interactive',
        phase: 'queued',
        counts: { total: entries.length, matched: 0, unchanged: 0, proposed: 0, skipped: 0, failed: 0 }
      }, { transaction })

      for (const entry of entries) {
        const [binding] = await bindingModel.findOrCreate({
          where: { provider: PROVIDER, targetType: entry.targetType, targetId: entry.targetId },
          defaults: {
            provider: PROVIDER,
            targetType: entry.targetType,
            targetId: entry.targetId,
            libraryId: entry.libraryId,
            sourceType: entry.releaseId ? 'release' : null,
            sourceId: entry.releaseId,
            generation: 1,
            dirty: true
          },
          transaction
        })
        if (binding.sourceId !== entry.releaseId) {
          await binding.update({
            sourceType: entry.releaseId ? 'release' : null,
            sourceId: entry.releaseId,
            generation: binding.generation + 1,
            comparedRevisions: {},
            localFingerprints: {},
            providerFingerprints: {},
            dirty: true
          }, { transaction })
          await Database.models.refreshProposal.update({ stale: true, state: 'stale' }, { where: { bindingId: binding.id }, transaction })
        } else if (binding.libraryId !== entry.libraryId) {
          await binding.update({ libraryId: entry.libraryId, dirty: true }, { transaction })
        }
        await workModel.create({
          jobId,
          targetType: entry.targetType,
          targetId: entry.targetId,
          libraryId: entry.libraryId,
          releaseId: entry.releaseId,
          bindingId: binding.id,
          expectedGeneration: binding.generation,
          status: entry.initialStatus,
          phase: entry.initialStatus === 'queued' ? 'queued' : 'complete',
          result: entry.initialResult
        }, { transaction })
      }
      const storedResponse = { jobId, status: 'queued' }
      await idempotencyModel.create({ requesterId: user.id, idempotencyKey, fingerprint: requestFingerprint, jobId, response: storedResponse }, { transaction })
      if (slot) {
        await Database.models.refreshScheduleSlot.create({ libraryId: slot.libraryId, dueSlotUtc: slot.dueSlotUtc, jobId }, { transaction })
        await Database.models.refreshSchedule.update({ lastRunAt: new Date(), nextRunAt: slot.nextRunAt || null, cursorItemId: slot.nextCursor || null }, { where: { libraryId: slot.libraryId }, transaction })
      }
      return { ...storedResponse, existing: false, job }
    })

    if (!response) throw new RefreshError(409, 'The scheduled refresh slot has already been claimed.')
    if (!response.existing) {
      this._ensureTask(response.job.id)
      this._kickWorker()
    }
    return { jobId: response.jobId, status: response.status }
  }

  async _ensureBinding(entry, transaction, transient) {
    if (transient) {
      const key = `${PROVIDER}:item:${entry.targetId}`
      let binding = this._previewBindings.get(key)
      if (!binding) {
        binding = { id: uuidv4(), provider: PROVIDER, targetType: 'item', targetId: entry.targetId, libraryId: entry.libraryId, sourceType: entry.releaseId ? 'release' : null, sourceId: entry.releaseId, generation: 1, comparedRevisions: {}, localFingerprints: {}, providerFingerprints: {}, dismissalFingerprints: {}, lastAppliedFingerprints: {}, dirty: true }
        this._previewBindings.set(key, binding)
      } else if (binding.sourceId !== entry.releaseId) {
        binding.sourceId = entry.releaseId
        binding.sourceType = entry.releaseId ? 'release' : null
        binding.generation += 1
        binding.comparedRevisions = {}
        binding.localFingerprints = {}
        binding.providerFingerprints = {}
        binding.dirty = true
      }
      return binding
    }
    const model = Database.models.refreshBinding
    let binding = await model.findOne({ where: { provider: PROVIDER, targetType: 'item', targetId: entry.targetId }, transaction })
    if (!binding) {
      binding = await model.create({
        provider: PROVIDER,
        targetType: 'item',
        targetId: entry.targetId,
        libraryId: entry.libraryId,
        sourceType: entry.releaseId ? 'release' : null,
        sourceId: entry.releaseId,
        generation: 1,
        dirty: true
      }, { transaction })
    } else if (binding.sourceId !== entry.releaseId) {
      await binding.update({
        sourceType: entry.releaseId ? 'release' : null,
        sourceId: entry.releaseId,
        generation: binding.generation + 1,
        comparedRevisions: {},
        localFingerprints: {},
        providerFingerprints: {},
        dirty: true
      }, { transaction })
      await Database.models.refreshProposal.update({ stale: true, state: 'stale' }, { where: { bindingId: binding.id }, transaction })
    }
    if (binding.libraryId !== entry.libraryId) await binding.update({ libraryId: entry.libraryId, dirty: true }, { transaction })
    return binding
  }

  _credentialScope() {
    return fingerprint(this.provider.apiKey || 'missing')
  }

  _resourceWhere(releaseId, part) {
    return {
      credentialScope: this._credentialScope(),
      projection: PROJECTION,
      visibilityScope: 'legacy-current-api',
      normalizerVersion: NORMALIZER_VERSION,
      sourceType: 'release',
      sourceId: releaseId,
      part
    }
  }

  async _readResourcePart(releaseId, part, transient) {
    const where = this._resourceWhere(releaseId, part)
    if (transient) return this._previewResources.get(stableStringify(where)) || null
    const row = await Database.models.refreshResourcePart.findOne({ where })
    if (!row || !row.complete) return null
    const retentionDays = Number.parseInt(process.env.AUDIOBOOKDB_REFRESH_RETENTION_DAYS || '', 10)
    if (Number.isInteger(retentionDays) && retentionDays > 0 && Date.now() - new Date(row.updatedAt).getTime() > retentionDays * 86400000) return null
    return row
  }

  async _admitBackgroundReadPair() {
    const maxRequestCost = Number.parseInt(process.env.AUDIOBOOKDB_REFRESH_MAX_REQUEST_COST || '', 10)
    const dailyBudget = Number.parseInt(process.env.AUDIOBOOKDB_REFRESH_DAILY_BUDGET || '10000', 10)
    const configuredReserve = Number.parseInt(process.env.AUDIOBOOKDB_REFRESH_FOREGROUND_RESERVE_UNITS || '', 10)
    if (!Number.isInteger(maxRequestCost) || maxRequestCost < 1 || !Number.isInteger(dailyBudget) || dailyBudget < 1) {
      const error = new Error('Known daily quota and maximum exact-read cost are required for background refresh.')
      error.code = 'audiobookdb_quota_unknown'
      throw error
    }
    const reserve = Number.isInteger(configuredReserve) && configuredReserve >= 0 ? configuredReserve : Math.ceil(dailyBudget * 0.1)
    const credentialScope = this._credentialScope()
    const stateModel = Database.models.refreshProviderState
    const cached = await stateModel.findByPk(credentialScope)
    const now = Date.now()
    const providerObservation = this.provider.quotaObservation
    let remaining = null
    let resetAt = null
    let observedAt = null

    if (providerObservation && Number.isFinite(providerObservation.remaining) && String(providerObservation.period || '').toLowerCase() === 'daily' && now - providerObservation.observedAt < 30000) {
      remaining = providerObservation.remaining
      resetAt = providerObservation.resetAt || null
      observedAt = providerObservation.observedAt
    } else if (cached?.quotaObservedAt && now - new Date(cached.quotaObservedAt).getTime() < 30000 && Number.isFinite(cached.quotaRemaining)) {
      remaining = cached.quotaRemaining
      resetAt = cached.quotaResetAt ? new Date(cached.quotaResetAt).getTime() : null
      observedAt = new Date(cached.quotaObservedAt).getTime()
    } else {
      const quota = await this.provider.getRefreshQuota()
      remaining = Number(quota?.remaining)
      const rawReset = quota?.resetAt
      const numericReset = Number(rawReset)
      if (Number.isFinite(numericReset) && numericReset > 0) resetAt = numericReset < 1000000000000 ? numericReset * 1000 : numericReset
      else if (typeof rawReset === 'string' && Number.isFinite(Date.parse(rawReset))) resetAt = Date.parse(rawReset)
      observedAt = Date.now()
      if (!Number.isFinite(remaining) || remaining < 0) {
        const error = new Error('AudiobookDB daily quota is unknown; background refresh was deferred.')
        error.code = 'audiobookdb_quota_unknown'
        throw error
      }
      const [state, created] = await stateModel.findOrCreate({
        where: { credentialScope },
        defaults: { credentialScope, quotaRemaining: remaining, quotaObservedAt: new Date(observedAt), quotaResetAt: resetAt ? new Date(resetAt) : null }
      })
      if (!created) await state.update({ quotaRemaining: remaining, quotaObservedAt: new Date(observedAt), quotaResetAt: resetAt ? new Date(resetAt) : null })
    }

    if (!Number.isFinite(remaining) || remaining < 0) {
      const error = new Error('AudiobookDB daily quota is unknown; background refresh was deferred.')
      error.code = 'audiobookdb_quota_unknown'
      throw error
    }
    const required = reserve + maxRequestCost * 2
    if (remaining < required) {
      const resumeAt = resetAt && resetAt > now ? resetAt : now + 60000
      const retryAfter = Math.max(1, Math.ceil((resumeAt - now) / 1000))
      throw new AudiobookDBError('audiobookdb_rate_limited', retryAfter, resumeAt)
    }

    const estimatedRemaining = remaining - maxRequestCost * 2
    const [state, created] = await stateModel.findOrCreate({
      where: { credentialScope },
      defaults: { credentialScope, quotaRemaining: estimatedRemaining, quotaObservedAt: new Date(observedAt || now), quotaResetAt: resetAt ? new Date(resetAt) : null }
    })
    if (!created) await state.update({ quotaRemaining: estimatedRemaining, quotaObservedAt: new Date(observedAt || now), quotaResetAt: resetAt ? new Date(resetAt) : null })
  }

  async _writeResourcePart(releaseId, part, value, availability, snapshot, transient, transaction = null) {
    if (availability !== 'present' && availability !== 'empty') return null
    const revision = fingerprint(value)
    const where = this._resourceWhere(releaseId, part)
    const parentBookId = snapshot.parentBookId
    const parentRevision = fingerprint({
      title: snapshot.metadata.title,
      subtitle: snapshot.metadata.subtitle,
      description: snapshot.metadata.description,
      authorNames: snapshot.metadata.authorNames,
      genres: snapshot.metadata.genres,
      tags: snapshot.metadata.tags,
      series: snapshot.metadata.series
    })
    const data = {
      observedRevision: revision,
      observedAvailability: availability,
      hydratedRevision: revision,
      hydratedAvailability: availability,
      parentBookId,
      parentRevision,
      snapshot: value,
      complete: true,
      etag: null
    }
    if (transient) {
      const key = stableStringify(where)
      const previous = this._previewResources.get(key)
      const row = { ...where, ...(previous || {}), ...data, observationGeneration: (previous?.observationGeneration || 0) + 1, updatedAt: new Date() }
      this._previewResources.set(key, row)
      return row
    }
    const model = Database.models.refreshResourcePart
    const options = transaction ? { transaction } : {}
    const [row, created] = await model.findOrCreate({ where, defaults: { ...where, ...data, observationGeneration: 1 }, ...options })
    if (!created) {
      await row.update({ ...data, observationGeneration: row.observationGeneration + 1 }, options)
    }
    return created ? row : await model.findByPk(row.id, options)
  }

  async _reloadTarget(userId, itemId, expectedReleaseId = null, transaction = null) {
    const options = transaction ? { transaction } : {}
    const user = await Database.userModel.findByPk(userId, options)
    if (!user?.isActive || !user.isAdminOrUp || !user.canUpdate) return { status: 'permission' }
    const item = transaction
      ? await Database.libraryItemModel.findByPk(itemId, options)
      : await Database.libraryItemModel.getExpandedById(itemId)
    if (!item || item.isMissing || item.isInvalid || item.mediaType !== 'book') return { status: 'skipped' }
    if (transaction) {
      item.media = await item.getMedia({
        include: [
          { model: Database.models.author, through: { attributes: [] } },
          { model: Database.models.series, through: { attributes: ['id', 'sequence'] } }
        ],
        order: [
          [Database.models.author, Database.models.bookAuthor, 'createdAt', 'ASC'],
          [Database.models.series, 'bookSeries', 'createdAt', 'ASC']
        ],
        transaction
      })
      if (!item.media) return { status: 'skipped' }
    }
    if (!user.checkCanAccessLibraryItem(item)) return { status: 'permission' }
    const releaseId = await Database.providerLibraryItemIdentityModel.getExternalId(item.id, PROVIDER, options)
    if (!releaseId || !this.provider.constructor.isValidReleaseId(releaseId)) return { status: 'skipped', item, user, releaseId: null }
    if (expectedReleaseId && releaseId !== expectedReleaseId) return { status: 'relinked', item, user, releaseId }
    return { status: 'ok', item, user, releaseId }
  }

  async _processCheckGroup(job, works, transient) {
    const releaseId = works[0].releaseId
    const eligible = []
    for (const work of works) {
      const target = await this._reloadTarget(job.requesterId, work.targetId, releaseId)
      if (target.status !== 'ok') {
        await this._setWorkResult(job, work, target.status === 'relinked' ? 'relinked' : target.status === 'permission' ? 'permission' : 'skipped', null, transient)
        continue
      }
      eligible.push({ work, target })
    }
    if (!eligible.length) return

    for (const { work } of eligible) {
      if (transient) {
        work.status = 'running'
        work.phase = 'hydrate'
        work.attempts += 1
      } else {
        await work.update({ status: 'running', phase: 'hydrate', attempts: work.attempts + 1 })
      }
    }

    const requestedParts = job.parts || []
    if (!transient) await this._admitBackgroundReadPair()
    const previousParts = {}
    for (const part of requestedParts) previousParts[part] = await this._readResourcePart(releaseId, part, transient)

    const exactRead = await this.provider.getRefreshReleaseAndParentBookById(releaseId)
    const release = exactRead?.release
    if (!release || release.id !== releaseId) throw new Error('The exact AudiobookDB release was unavailable or returned a different identity.')
    const parentBookId = release?.book?.id || release?.bookId || release?.parentBook?.id
    if (!this.provider.constructor.isValidReleaseId(parentBookId)) throw new Error('The exact AudiobookDB release did not include a valid parent book identity.')
    const book = exactRead.book
    if (!book || book.id !== parentBookId) throw new Error('The exact AudiobookDB parent book was unavailable or returned a different identity.')
    const snapshot = this.provider.buildRefreshSnapshot(book, release)
    if (!snapshot || snapshot.releaseId !== releaseId || snapshot.parentBookId !== parentBookId) {
      throw new Error('The exact AudiobookDB release and parent book were not coherent.')
    }
    if (transient && this._isCancelled(job)) return

    const partValues = {
      metadata: snapshot.metadata,
      cover: snapshot.cover ? { url: snapshot.cover } : undefined,
      chapters: Array.isArray(snapshot.chapters) ? { chapters: snapshot.chapters } : undefined
    }
    for (const { work } of eligible) {
      if (transient && this._isCancelled(job)) break
      try {
        const target = await this._reloadTarget(job.requesterId, work.targetId, releaseId)
        if (target.status !== 'ok') {
          await this._setWorkResult(job, work, target.status === 'relinked' ? 'relinked' : target.status === 'permission' ? 'permission' : 'skipped', null, transient)
          continue
        }
        await this._compareTarget(job, work, target, snapshot, previousParts, transient)
      } catch (error) {
        Logger.error('[AudiobookDBRefreshManager] Failed to compare one linked item', error)
        await this._setWorkResult(job, work, 'failed', 'The linked item could not be compared.', transient)
      }
    }

    if (transient) {
      if (this._isCancelled(job)) return
      let linked = false
      for (const { work } of eligible) {
        const key = `${PROVIDER}:item:${work.targetId}`
        const target = await this._reloadTarget(job.requesterId, work.targetId, releaseId)
        if (target.status === 'ok' && this._previewBindings.get(key)?.sourceId === releaseId) {
          linked = true
          break
        }
        if (target.status === 'skipped') {
          this._previewBindings.delete(key)
          this._previewProposals.delete(key)
        }
      }
      if (linked) {
        for (const part of requestedParts) {
          const value = partValues[part]
          const availability = partAvailability(snapshot, part)
          if (value !== undefined) await this._writeResourcePart(releaseId, part, value, availability, snapshot, true)
        }
      }
    } else {
      await Database.sequelize.transaction(async (transaction) => {
        const linked = await Database.models.refreshBinding.count({
          where: { provider: PROVIDER, sourceType: 'release', sourceId: releaseId },
          transaction
        })
        if (!linked) return
        for (const part of requestedParts) {
          const value = partValues[part]
          const availability = partAvailability(snapshot, part)
          if (value !== undefined) await this._writeResourcePart(releaseId, part, value, availability, snapshot, false, transaction)
        }
      })
    }
  }

  async _compareTarget(job, work, target, snapshot, previousParts, transient) {
    let binding
    let proposalId = null
    let resultStatus = 'unchanged'
    const requestedParts = job.parts || []

    const compare = async (transaction = null) => {
      const currentTarget = await this._reloadTarget(job.requesterId, target.item.id, target.releaseId, transaction)
      if (currentTarget.status !== 'ok') {
        await this._setWorkResult(job, work, currentTarget.status === 'relinked' ? 'relinked' : currentTarget.status === 'permission' ? 'permission' : 'skipped', null, transient, transaction)
        return
      }
      const entry = { targetType: 'item', targetId: currentTarget.item.id, libraryId: currentTarget.item.libraryId, releaseId: currentTarget.releaseId }
      const itemLocal = localValues(currentTarget.item)
      binding = await this._ensureBinding(entry, transaction, transient)
      if (work.expectedGeneration && binding.generation !== work.expectedGeneration && binding.sourceId === currentTarget.releaseId) {
        await this._setWorkResult(job, work, 'relinked', null, transient, transaction)
        return
      }
      const oldLocalFingerprints = binding.localFingerprints || {}
      const oldProviderFingerprints = binding.providerFingerprints || {}
      const localFingerprints = { ...oldLocalFingerprints }
      const providerFingerprints = { ...oldProviderFingerprints }
      const comparedRevisions = { ...(binding.comparedRevisions || {}) }
      const fieldSpecs = metadataSpecs(snapshot)
      const proposalFields = []
      let incomplete = false

      for (const [key, group, part, providerValue] of fieldSpecs) {
        if (!requestedParts.includes(part)) continue
        const availability = partAvailability(snapshot, part)
        if (availability !== 'present' && availability !== 'empty') {
          incomplete = true
          continue
        }
        if (providerValue === undefined) {
          if (part !== 'metadata') incomplete = true
          continue
        }
        const localValue = itemLocal[key]
        const fieldKey = `${group}:${key}`
        const localFingerprint = fingerprint(normalizeComparable(localValue, key))
        const providerFingerprint = fingerprint(normalizeComparable(providerValue, key))
        localFingerprints[fieldKey] = localFingerprint
        providerFingerprints[fieldKey] = providerFingerprint
        const previousPart = previousParts[part]
        const previousValue = part === 'metadata' ? previousPart?.snapshot?.[key === 'authors' ? 'authorNames' : key === 'narrators' ? 'narratorNames' : key] : part === 'cover' ? previousPart?.snapshot?.url : previousPart?.snapshot?.chapters
        const hasPrevious = Boolean(previousPart?.complete && (previousValue !== undefined || (part === 'chapters' && previousValue === undefined && Array.isArray(snapshot.chapters))))
        const upstreamChanged = hasPrevious && !valuesEqual(previousValue, providerValue, key)
        const localChanged = oldLocalFingerprints[fieldKey] !== undefined && oldLocalFingerprints[fieldKey] !== localFingerprint
        const sameAsLocal = valuesEqual(localValue, providerValue, key)
        if (sameAsLocal) continue

        const priorProposal = transient
          ? this._previewProposals.get(`${PROVIDER}:item:${currentTarget.item.id}`)
          : await Database.models.refreshProposal.findOne({ where: { bindingId: binding.id }, transaction })
        const priorField = priorProposal?.fields?.find((field) => field.group === group && field.field === key)
        if (priorField?.disposition === 'keep_local' && valuesEqual(priorField.proposedValue, providerValue, key)) continue

        const status = upstreamChanged || localChanged ? 'changed' : 'unbaselined'
        const provenance = upstreamChanged ? 'provider_change' : localChanged ? 'local_edit' : 'first_comparison'
        const field = {
          field: key,
          group,
          ...(localValue !== undefined ? { currentValue: localValue } : {}),
          proposedValue: providerValue,
          status,
          availability,
          provenance,
          protected: group === 'cover' || group === 'chapters' || !isEmpty(localValue),
          ...(group === 'cover' || group === 'chapters'
            ? { protectedReason: 'Assets require a separate individual review.' }
            : !APPLY_FIELDS.has(key)
              ? { protectedReason: 'This field requires identity-aware review.' }
              : !isEmpty(localValue)
                ? { protectedReason: 'No provider-write ownership is recorded for this local value.' }
                : undefined)
        }
        if (part === 'chapters' && availability === 'empty' && Array.isArray(providerValue) && providerValue.length === 0) field.proposedValue = []
        proposalFields.push(field)
        if (status === 'changed') resultStatus = 'proposed'
      }

      for (const part of requestedParts) {
        const availability = partAvailability(snapshot, part)
        if (availability === 'present' || availability === 'empty') {
          const value = partValuesForBinding(snapshot, part)
          comparedRevisions[part] = fingerprint(value)
        } else {
          incomplete = true
        }
      }

      const existingProposal = transient
        ? this._previewProposals.get(`${PROVIDER}:item:${currentTarget.item.id}`)
        : await Database.models.refreshProposal.findOne({ where: { bindingId: binding.id }, transaction })
      let nextProposal = null
      const proposalCandidate = this._mergePendingFields(existingProposal?.fields || [], proposalFields)
      if (proposalCandidate.length) {
        if (existingProposal?.state === 'queued') {
          nextProposal = existingProposal
        } else {
          const unchangedFields = existingProposal && stableStringify(existingProposal.fields) === stableStringify(proposalCandidate)
          const version = existingProposal ? existingProposal.version + (unchangedFields ? 0 : 1) : 1
          const proposalData = {
            bindingId: binding.id,
            version,
            jobId: job.id,
            requesterId: job.requesterId,
            libraryId: currentTarget.item.libraryId,
            targetType: 'item',
            targetId: currentTarget.item.id,
            releaseId: currentTarget.releaseId,
            fields: proposalCandidate,
            provenance: proposalCandidate.some((field) => field.provenance === 'provider_change') ? 'provider_change' : proposalCandidate.some((field) => field.provenance === 'local_edit') ? 'local_edit' : 'first_comparison',
            sourceScope: JSON.stringify({ credentialScope: this._credentialScope(), projection: PROJECTION, normalizerVersion: NORMALIZER_VERSION, revisions: comparedRevisions }),
            state: 'pending',
            stale: false,
            conflict: false,
            checkedAt: new Date(),
            expiresAt: this._proposalExpiry()
          }
          if (transient) {
            nextProposal = { ...(existingProposal || {}), ...proposalData, id: existingProposal?.id || uuidv4() }
            this._previewProposals.set(`${PROVIDER}:item:${currentTarget.item.id}`, nextProposal)
          } else if (existingProposal) {
            await existingProposal.update(proposalData, { transaction })
            nextProposal = existingProposal
          } else {
            nextProposal = await Database.models.refreshProposal.create({ ...proposalData, id: uuidv4() }, { transaction })
          }
        }
        proposalId = nextProposal.id
        resultStatus = 'proposed'
      } else if (existingProposal && existingProposal.state === 'pending') {
        if (transient) {
          existingProposal.state = 'resolved'
          existingProposal.version += 1
        } else {
          await existingProposal.update({ state: 'resolved', version: existingProposal.version + 1 }, { transaction })
        }
      }

      for (const [key, group, part, providerValue] of fieldSpecs) {
        if (!requestedParts.includes(part) || providerValue === undefined) continue
        const availability = partAvailability(snapshot, part)
        if (availability !== 'present' && availability !== 'empty') continue
        const fieldKey = `${group}:${key}`
        localFingerprints[fieldKey] = fingerprint(normalizeComparable(itemLocal[key], key))
        providerFingerprints[fieldKey] = fingerprint(normalizeComparable(providerValue, key))
      }
      if (transient) {
        binding.localFingerprints = localFingerprints
        binding.providerFingerprints = providerFingerprints
        binding.comparedRevisions = comparedRevisions
        binding.parentBookId = snapshot.parentBookId
        binding.dirty = incomplete
      } else {
        await binding.update({
          libraryId: currentTarget.item.libraryId,
          sourceType: 'release',
          sourceId: currentTarget.releaseId,
          parentBookId: snapshot.parentBookId,
          localFingerprints,
          providerFingerprints,
          comparedRevisions,
          normalizerVersion: NORMALIZER_VERSION,
          dirty: incomplete
        }, { transaction })
      }

      const status = incomplete ? 'partial' : resultStatus
      const result = { itemId: currentTarget.item.id, status, ...(proposalId ? { proposalId } : {}) }
      await this._setWorkResult(job, work, status, result, transient, transaction)
    }

    if (transient) {
      await compare()
    } else {
      await Database.sequelize.transaction(async (transaction) => compare(transaction))
    }
  }

  _mergePendingFields(previousFields, currentFields) {
    const current = new Map(currentFields.map((field) => [`${field.group}:${field.field}`, field]))
    const output = []
    for (const field of previousFields) {
      const key = `${field.group}:${field.field}`
      const next = current.get(key)
      if (!next) continue
      if (field.disposition === 'keep_local' && valuesEqual(field.proposedValue, next.proposedValue, field.field)) {
        continue
      }
      if (field.disposition && valuesEqual(field.proposedValue, next.proposedValue, field.field)) next.disposition = field.disposition
      output.push(next)
      current.delete(key)
    }
    output.push(...current.values())
    return output
  }

  _proposalExpiry() {
    const retentionDays = Number.parseInt(process.env.AUDIOBOOKDB_REFRESH_RETENTION_DAYS || '', 10)
    return Number.isInteger(retentionDays) && retentionDays > 0 ? new Date(Date.now() + retentionDays * 86400000) : null
  }

  async _setWorkResult(job, work, status, detail = null, transient, transaction = null) {
    const result = typeof detail === 'object' && detail ? detail : { itemId: work.targetId, status, ...(detail ? { error: detail } : {}) }
    if (transient) {
      work.status = status === 'proposed' || status === 'unchanged' ? 'completed' : status
      work.phase = 'complete'
      work.result = result
      work.proposalId = result.proposalId || null
      return
    }
    await work.update({
      status: status === 'proposed' || status === 'unchanged' ? 'completed' : status,
      phase: 'complete',
      result,
      ...(result.proposalId ? { decision: work.decision } : {})
    }, transaction ? { transaction } : undefined)
  }

  async _runCheckJob(job, transient) {
    const work = transient ? job.work : await Database.models.refreshWork.findAll({ where: { jobId: job.id }, order: [['createdAt', 'ASC']] })
    const queued = work.filter((entry) => entry.status === 'queued')
    const byRelease = new Map()
    for (const entry of queued) {
      if (!entry.releaseId) {
        await this._setWorkResult(job, entry, 'skipped', null, transient)
        continue
      }
      const group = byRelease.get(entry.releaseId) || []
      group.push(entry)
      byRelease.set(entry.releaseId, group)
    }

    for (const group of byRelease.values()) {
      if (this._isCancelled(job)) break
      if (!transient) {
        const latest = await Database.models.refreshJob.findByPk(job.id)
        if (latest?.cancelRequestedAt) {
          job.cancelRequestedAt = latest.cancelRequestedAt
          break
        }
        await latest.update({ phase: 'hydrate' })
      } else {
        job.phase = 'hydrate'
      }
      try {
        await this._processCheckGroup(job, group, transient)
      } catch (error) {
        if (error?.code === 'audiobookdb_quota_unknown') {
          await this._pauseJob(job, group, Date.now() + 300000, transient, error.message)
          return 'paused'
        }
        if (error?.code === 'audiobookdb_rate_limited' || error?.status === 429) {
          const resumeAt = Math.max(error.resumeAt || Date.now() + (error.retryAfter || 60) * 1000, this.provider.cooldownUntil || 0)
          await this._pauseJob(job, group, resumeAt, transient)
          return 'paused'
        }
        const canRetry = error?.code === 'audiobookdb_unavailable' && group.some((work) => work.attempts < 3)
        if (canRetry) {
          const maxAttempts = Math.max(...group.map((work) => work.attempts || 1))
          const resumeAt = Date.now() + Math.min(300000, 30000 * (2 ** Math.max(0, maxAttempts - 1)))
          await this._pauseJob(job, group, resumeAt, transient)
          return 'paused'
        }
        Logger.error('[AudiobookDBRefreshManager] Exact AudiobookDB read failed', error)
        for (const entry of group) await this._setWorkResult(job, entry, 'failed', 'The linked AudiobookDB release could not be read.', transient)
      }
      await this._updateCounts(job, transient)
    }
    return this._isCancelled(job) ? 'cancelled' : 'done'
  }

  async _pauseJob(job, group, resumeAt, transient, reason = null) {
    for (const work of group) {
      if (work.status === 'running') {
        if (transient) {
          work.status = 'queued'
          work.phase = 'hydrate'
          if (reason) work.result = { itemId: work.targetId, status: 'paused', error: reason }
        } else {
          await work.update({
            status: 'queued',
            phase: 'hydrate',
            ...(reason ? { result: { itemId: work.targetId, status: 'paused', error: reason } } : {})
          })
        }
      }
    }
    if (transient) {
      job.status = 'paused'
      job.resumeAt = resumeAt
      job.phase = 'paused'
    } else {
      await job.update({ status: 'paused', phase: 'paused', resumeAt })
    }
    if (!transient) this._scheduleWake(resumeAt)
  }

  _isCancelled(job) {
    return job.cancelRequestedAt != null || (job.expiresAt != null && job.expiresAt <= Date.now())
  }

  async _processApplyJob(job) {
    const works = await Database.models.refreshWork.findAll({ where: { jobId: job.id, status: 'queued' }, order: [['createdAt', 'ASC']] })
    for (const work of works) {
      const latestJob = await Database.models.refreshJob.findByPk(job.id)
      if (latestJob?.cancelRequestedAt) return 'cancelled'
      await job.update({ phase: 'apply' })
      await this._processApplyWork(job, work)
      await this._updateCounts(job, false)
    }
    return 'done'
  }

  async _processApplyWork(job, work) {
    const decision = work.decision
    const user = await Database.userModel.findByPk(job.requesterId)
    if (!user?.isActive || !user.isAdminOrUp || !user.canUpdate) {
      await this._setWorkResult(job, work, 'permission', 'Permission to apply this decision is no longer available.', false)
      return
    }
    const item = await Database.libraryItemModel.getExpandedById(work.targetId)
    if (!item || !user.checkCanAccessLibraryItem(item)) {
      await this._setWorkResult(job, work, 'permission', 'The target item is no longer accessible.', false)
      return
    }
    const currentReleaseId = await Database.providerLibraryItemIdentityModel.getExternalId(item.id, PROVIDER)
    const binding = await Database.models.refreshBinding.findByPk(decision.bindingId)
    const proposal = await Database.models.refreshProposal.findByPk(decision.proposalId)
    if (!binding || !proposal || currentReleaseId !== decision.releaseId || binding.generation !== decision.expectedGeneration || binding.sourceId !== decision.releaseId) {
      await this._markApplyStale(work, proposal, 'The AudiobookDB release link changed before apply.')
      return
    }
    if (proposal.state !== 'queued' || proposal.version !== decision.version + 1 || proposal.stale) {
      await this._markApplyStale(work, proposal, 'The proposal changed before apply.')
      return
    }
    const source = JSON.parse(decision.sourceScope || '{}')
    if (source.credentialScope !== this._credentialScope() || source.projection !== PROJECTION || source.normalizerVersion !== NORMALIZER_VERSION) {
      await this._markApplyStale(work, proposal, 'The provider comparison scope changed before apply.')
      return
    }

    const local = localValues(item)
    const updates = {}
    for (const field of decision.fields) {
      const current = local[field]
      const expectedFingerprint = decision.localFingerprints[field]
      if (fingerprint(normalizeComparable(current, field)) !== expectedFingerprint) {
        await this._markApplyStale(work, proposal, 'The local metadata changed after review.')
        return
      }
      const proposedValue = decision.values[field]
      if (decision.action === 'fill_empty' && !isEmpty(current)) {
        await this._setWorkResult(job, work, 'conflict', 'The field is no longer empty; no metadata was changed.', false)
        await proposal.update({ state: 'pending', version: proposal.version + 1, conflict: true })
        return
      }
      if (decision.action === 'replace_selected' && decision.confirmations?.[field] !== true && decision.confirmations?.replace !== true && decision.confirmations?.replaceEditedOrUnowned !== true) {
        await this._setWorkResult(job, work, 'conflict', 'Explicit replacement confirmation is required.', false)
        await proposal.update({ state: 'pending', version: proposal.version + 1, conflict: true })
        return
      }
      if (field === 'description') updates.description = htmlSanitizer.sanitize(proposedValue)
      else if (field === 'explicit') updates.explicit = proposedValue
      else if (field === 'narrators') updates.narrators = proposedValue
      else updates[field] = proposedValue
    }

    const publicationFields = ['publishedDate', 'publishedYear']
    if (decision.fields.some((field) => publicationFields.includes(field)) && publicationFields.some((field) => !decision.fields.includes(field) && decision.values[field] !== undefined)) {
      await this._setWorkResult(job, work, 'conflict', 'Publication date and year must be reviewed together.', false)
      await proposal.update({ state: 'pending', version: proposal.version + 1, conflict: true })
      return
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'title')) updates.titleIgnorePrefix = getTitleIgnorePrefix(updates.title)

    await Database.sequelize.transaction(async (transaction) => {
      const currentBinding = await Database.models.refreshBinding.findByPk(binding.id, { transaction })
      const currentProposal = await Database.models.refreshProposal.findByPk(proposal.id, { transaction })
      if (!currentBinding || currentBinding.generation !== decision.expectedGeneration || currentBinding.sourceId !== decision.releaseId || currentProposal?.state !== 'queued' || currentProposal.version !== decision.version + 1) {
        throw new RefreshError(409, 'The reviewed binding or proposal is stale.')
      }
      const partByField = {
        title: 'metadata', subtitle: 'metadata', description: 'metadata', publisher: 'metadata', publishedDate: 'metadata', publishedYear: 'metadata', language: 'metadata', asin: 'metadata', isbn: 'metadata', explicit: 'metadata', narrators: 'metadata'
      }
      for (const field of decision.fields) {
        const resource = await Database.models.refreshResourcePart.findOne({
          where: { ...this._resourceWhere(decision.releaseId, partByField[field]), hydratedRevision: source.revisions?.[partByField[field]], complete: true },
          transaction
        })
        if (!resource) throw new RefreshError(409, 'A newer or incomplete provider observation superseded this proposal.')
      }
      await item.media.update(updates, { transaction })
      if (Object.prototype.hasOwnProperty.call(updates, 'tags')) item.media.changed('tags', true)
      await Database.models.refreshProposal.update({ state: 'applied', version: currentProposal.version + 1, conflict: false }, { where: { id: currentProposal.id }, transaction })
      const newLocal = { ...local, ...updates }
      const lastAppliedFingerprints = { ...(currentBinding.lastAppliedFingerprints || {}) }
      for (const field of decision.fields) lastAppliedFingerprints[field] = fingerprint(normalizeComparable(newLocal[field], field))
      await currentBinding.update({ lastAppliedFingerprints, dirty: false }, { transaction })
      await work.update({ status: 'completed', phase: 'complete', result: { itemId: item.id, status: 'changed' } }, { transaction })
    }).catch(async (error) => {
      if (error.status === 409) {
        await this._markApplyStale(work, proposal, error.message)
        return
      }
      throw error
    })

    if (work.status !== 'completed') return
    try {
      await item.media.reload()
      await item.saveMetadataFile()
      SocketAuthority.libraryItemEmitter('item_updated', item)
    } catch (error) {
      Logger.error('[AudiobookDBRefreshManager] Applied refresh metadata but failed to update its sidecar', error)
      await work.update({ status: 'partial', result: { itemId: item.id, status: 'partial', error: 'Metadata was saved, but the metadata sidecar could not be updated.' } })
    }
  }

  async _markApplyStale(work, proposal, message) {
    if (proposal && proposal.state === 'queued') await proposal.update({ state: 'stale', stale: true, version: proposal.version + 1 })
    await this._setWorkResult({ id: work.jobId }, work, 'stale', message, false)
  }

  async _updateCounts(job, transient) {
    const works = transient ? job.work : await Database.models.refreshWork.findAll({ where: { jobId: job.id } })
    const counts = { total: works.length, matched: 0, unchanged: 0, proposed: 0, skipped: 0, failed: 0 }
    for (const work of works) {
      const resultStatus = work.result?.status || work.status
      if (resultStatus === 'proposed') { counts.matched += 1; counts.proposed += 1 }
      else if (resultStatus === 'unchanged' || resultStatus === 'no_changes') { counts.matched += 1; counts.unchanged += 1 }
      else if (resultStatus === 'partial' && work.result?.proposalId) { counts.matched += 1; counts.proposed += 1; counts.failed += 1 }
      else if (resultStatus === 'skipped' || resultStatus === 'relinked' || resultStatus === 'permission') counts.skipped += 1
      else if (resultStatus === 'failed' || resultStatus === 'partial' || resultStatus === 'error' || resultStatus === 'conflict' || resultStatus === 'stale') counts.failed += 1
    }
    if (transient) job.counts = counts
    else await job.update({ counts })
  }

  async _finishJob(job, state, transient) {
    await this._updateCounts(job, transient)
    const works = transient ? job.work : await Database.models.refreshWork.findAll({ where: { jobId: job.id } })
    const hasFailure = works.some((work) => ['failed', 'partial', 'conflict', 'stale', 'permission'].includes(work.result?.status || work.status))
    const finalStatus = state === 'cancelled' ? 'cancelled' : hasFailure ? 'partial' : state === 'paused' ? 'paused' : 'completed'
    if (transient) {
      job.status = finalStatus
      job.phase = finalStatus
      job.resumeAt = finalStatus === 'paused' ? job.resumeAt : null
      job.completedAt = finalStatus === 'paused' ? null : new Date()
    } else {
      await job.update({ status: finalStatus, phase: finalStatus, resumeAt: finalStatus === 'paused' ? job.resumeAt : null, completedAt: finalStatus === 'paused' ? null : new Date() })
      if (finalStatus !== 'paused') this._finishTask(job.id)
    }
  }

  _kickWorker() {
    if (this._stopping || this._workerPromise || this.getCapabilities().mode !== 'durable') return
    this._workerPromise = Promise.resolve().then(() => this._drainJobs()).catch((error) => {
      Logger.error('[AudiobookDBRefreshManager] Refresh worker failed', error)
    }).finally(async () => {
      this._workerPromise = null
      if (!this._stopping) {
        const next = await Database.models.refreshJob.findOne({ where: { status: 'queued' }, order: [['createdAt', 'ASC']] }).catch(() => null)
        if (next) this._kickWorker()
      }
    })
  }

  async _drainJobs() {
    while (!this._stopping) {
      const job = await Database.models.refreshJob.findOne({ where: { status: 'queued' }, order: [['createdAt', 'ASC']] })
      if (!job) return
      if (job.resumeAt && job.resumeAt > Date.now()) {
        await job.update({ status: 'paused', phase: 'paused' })
        this._scheduleWake(job.resumeAt)
        return
      }
      await job.update({ status: 'running', phase: job.operation === 'apply' ? 'apply' : 'discover', resumeAt: null })
      this._ensureTask(job.id)
      const state = job.operation === 'apply' ? await this._processApplyJob(job) : await this._runCheckJob(job, false)
      await this._finishJob(job, state, false)
      if (state === 'paused') return
    }
  }

  _scheduleWake(resumeAt) {
    clearTimeout(this._wakeTimer)
    const delay = Math.max(0, resumeAt - Date.now())
    this._wakeTimer = setTimeout(async () => {
      this._wakeTimer = null
      const paused = await Database.models.refreshJob.findOne({ where: { status: 'paused' }, order: [['createdAt', 'ASC']] }).catch(() => null)
      if (paused && paused.resumeAt <= Date.now()) {
        await paused.update({ status: 'queued', phase: 'queued', resumeAt: null })
        this._kickWorker()
      }
    }, delay)
    this._wakeTimer.unref?.()
  }

  _ensureTask(jobId) {
    if (this._tasks.has(jobId)) return
    const task = TaskManager.createAndAddTask(
      'audiobookdb-refresh',
      { text: 'AudiobookDB refresh', key: 'AudiobookDBRefresh' },
      { text: 'Report-only catalog check', key: 'AudiobookDBRefreshDescription' },
      false,
      { audiobookdbRefresh: true }
    )
    this._tasks.set(jobId, task)
  }

  _finishTask(jobId) {
    const task = this._tasks.get(jobId)
    if (!task) return
    task.setFinished()
    TaskManager.taskFinished(task)
    this._tasks.delete(jobId)
  }

  _kickPreviewWorker() {
    if (this._previewWorker || this.getCapabilities().mode !== 'preview') return
    this._previewWorker = Promise.resolve().then(async () => {
      this._prunePreview()
      for (const job of this._previewJobs.values()) {
        if (job.status !== 'queued') continue
        job.status = 'running'
        job.phase = 'discover'
        const state = await this._runCheckJob(job, true)
        if (job.cancelRequestedAt) job.status = 'cancelled'
        else if (state === 'paused') job.status = 'paused'
        else {
          const hasFailure = job.work.some((work) => ['failed', 'partial'].includes(work.result?.status || work.status))
          job.status = hasFailure ? 'partial' : 'completed'
        }
        job.phase = job.status
        job.completedAt = job.status === 'paused' ? null : new Date()
        await this._updateCounts(job, true)
      }
    }).catch((error) => Logger.error('[AudiobookDBRefreshManager] Preview worker failed', error)).finally(() => {
      this._previewWorker = null
    })
  }

  _schedulePreviewCleanup() {
    clearTimeout(this._previewExpiryTimer)
    if (!this._previewJobs.size) {
      this._previewExpiryTimer = null
      return
    }
    const expiresAt = Math.min(...[...this._previewJobs.values()].map((job) => job.expiresAt))
    this._previewExpiryTimer = setTimeout(() => {
      this._previewExpiryTimer = null
      this._prunePreview()
    }, Math.max(0, expiresAt - Date.now()))
    this._previewExpiryTimer.unref?.()
  }

  _prunePreview() {
    const now = Date.now()
    for (const [id, job] of this._previewJobs) {
      if (job.expiresAt <= now) {
        this._previewJobs.delete(id)
        for (const work of job.work) {
          const proposal = this._previewProposals.get(`${PROVIDER}:item:${work.targetId}`)
          if (proposal?.jobId === id) this._previewProposals.delete(`${PROVIDER}:item:${work.targetId}`)
        }
      }
    }
    for (const [key, value] of this._previewIdempotency) {
      if (!this._previewJobs.has(value.jobId)) this._previewIdempotency.delete(key)
    }
    if (!this._previewJobs.size) {
      this._previewProposals.clear()
      this._previewResources.clear()
      this._previewBindings.clear()
    }
    this._schedulePreviewCleanup()
  }

  async _canSeePreviewJob(user, job) {
    if (!user?.isActive || !user.isAdminOrUp) return false
    for (const work of job.work) {
      const item = await Database.libraryItemModel.getExpandedById(work.targetId)
      if (item && !user.checkCanAccessLibraryItem(item)) return false
      if (!item && work.libraryId && !user.checkCanAccessLibrary(work.libraryId)) return false
    }
    return true
  }

  async _canSeeJob(user, job, transaction = null) {
    if (!user?.isActive || !user.isAdminOrUp) return false
    const works = await Database.models.refreshWork.findAll({ where: { jobId: job.id }, transaction })
    if (job.scope?.kind === 'library' && !user.checkCanAccessLibrary(job.scope.libraryId)) return false
    for (const work of works) {
      const item = await Database.libraryItemModel.getExpandedById(work.targetId)
      if (item && !user.checkCanAccessLibraryItem(item)) return false
      if (!item && work.libraryId && !user.checkCanAccessLibrary(work.libraryId)) return false
    }
    return true
  }

  async listJobs(user, query = {}) {
    const { page, limit } = parsePage(query)
    if (this.getCapabilities().mode === 'preview') {
      this._prunePreview()
      const visible = []
      for (const job of this._previewJobs.values()) if (await this._canSeePreviewJob(user, job)) visible.push(job)
      visible.sort((a, b) => b.createdAt - a.createdAt)
      return { jobs: visible.slice((page - 1) * limit, page * limit).map((job) => this._serializeJob(job, true)), total: visible.length, page, limit }
    }
    const rows = await Database.models.refreshJob.findAll({ order: [['createdAt', 'DESC']], limit: 1000 })
    const visible = []
    for (const job of rows) if (await this._canSeeJob(user, job)) visible.push(job)
    return { jobs: visible.slice((page - 1) * limit, page * limit).map((job) => this._serializeJob(job, false)), total: visible.length, page, limit }
  }

  async getJob(user, jobId) {
    if (this.getCapabilities().mode === 'preview') {
      this._prunePreview()
      const job = this._previewJobs.get(jobId)
      if (!job || !await this._canSeePreviewJob(user, job)) throw new RefreshError(404, 'Refresh job not found.')
      return this._serializeJob(job, true)
    }
    const job = await Database.models.refreshJob.findByPk(jobId)
    if (!job || !await this._canSeeJob(user, job)) throw new RefreshError(404, 'Refresh job not found.')
    return this._serializeJob(job, false)
  }

  async getJobResults(user, jobId, query = {}) {
    const job = await this.getJob(user, jobId)
    const { page, limit } = parsePage(query)
    let works
    if (this.getCapabilities().mode === 'preview') works = this._previewJobs.get(jobId).work
    else works = await Database.models.refreshWork.findAll({ where: { jobId }, order: [['createdAt', 'ASC']] })
    const results = works.slice((page - 1) * limit, page * limit).map((work) => {
      const result = work.result || { itemId: work.targetId, status: work.status }
      return { ...result, itemId: result.itemId || work.targetId }
    })
    return { results, total: works.length, page, limit, jobId: job.id }
  }

  _serializeJob(job, transient) {
    const jobData = transient ? job : job.toJSON()
    const works = transient ? job.work : null
    const counts = jobData.counts || {}
    const coverage = {
      noChanges: counts.unchanged || 0,
      partial: counts.failed || 0,
      paused: jobData.status === 'paused' ? 1 : 0,
      failed: counts.failed || 0,
      proposed: counts.proposed || 0
    }
    return {
      id: jobData.id,
      operation: jobData.operation,
      status: jobData.status,
      scope: jobData.scope,
      parts: jobData.parts || [],
      includeLinkedProfiles: !!jobData.includeLinkedProfiles,
      phase: jobData.phase,
      counts,
      coverage,
      ...(jobData.resumeAt ? { resumeAt: new Date(jobData.resumeAt).toISOString() } : {}),
      createdAt: iso(jobData.createdAt),
      ...(jobData.cancelRequestedAt ? { cancelledAt: iso(jobData.cancelRequestedAt) } : {}),
      ...(works ? { resultsAvailable: true } : {})
    }
  }

  async cancelJob(user, jobId) {
    if (this.getCapabilities().mode === 'preview') {
      const job = this._previewJobs.get(jobId)
      if (!job || !await this._canSeePreviewJob(user, job)) throw new RefreshError(404, 'Refresh job not found.')
      if (!ACTIVE_JOB_STATUSES.includes(job.status)) return
      job.cancelRequestedAt = new Date()
      if (job.status === 'queued') job.status = 'cancelled'
      return
    }
    const job = await Database.models.refreshJob.findByPk(jobId)
    if (!job || !await this._canSeeJob(user, job)) throw new RefreshError(404, 'Refresh job not found.')
    if (!ACTIVE_JOB_STATUSES.includes(job.status)) return
    if (job.status === 'queued' || job.status === 'paused') {
      await Database.sequelize.transaction(async (transaction) => {
        await job.update({ status: 'cancelled', phase: 'cancelled', cancelRequestedAt: new Date(), completedAt: new Date() }, { transaction })
        await Database.models.refreshWork.update({ status: 'cancelled', phase: 'complete' }, { where: { jobId, status: 'queued' }, transaction })
      })
      this._finishTask(job.id)
    } else {
      await job.update({ cancelRequestedAt: new Date() })
    }
  }

  async retryJob(user, jobId) {
    if (this.getCapabilities().mode === 'preview') {
      const job = this._previewJobs.get(jobId)
      if (!job || !await this._canSeePreviewJob(user, job)) throw new RefreshError(404, 'Refresh job not found.')
      const unresolved = job.work.filter((work) => ['failed', 'partial', 'paused'].includes(work.status) || work.result?.status === 'paused')
      if (!unresolved.length) throw new RefreshError(409, 'This refresh job has no unresolved work to retry.')
      for (const work of unresolved) { work.status = 'queued'; work.phase = 'queued'; work.result = null }
      job.status = 'queued'
      job.phase = 'queued'
      job.resumeAt = null
      this._kickPreviewWorker()
      return
    }
    const job = await Database.models.refreshJob.findByPk(jobId)
    if (!job || !await this._canSeeJob(user, job)) throw new RefreshError(404, 'Refresh job not found.')
    if (!['partial', 'failed', 'paused'].includes(job.status)) throw new RefreshError(409, 'This refresh job cannot be retried.')
    const unresolved = (await Database.models.refreshWork.findAll({ where: { jobId } }))
      .filter((work) => ['failed', 'partial', 'paused'].includes(work.status) || work.result?.status === 'paused')
    if (!unresolved.length) throw new RefreshError(409, 'This refresh job has no unresolved work to retry.')
    const cooldown = this.provider.cooldownUntil || 0
    const resumeAt = Math.max(cooldown, job.resumeAt || 0)
    await Database.sequelize.transaction(async (transaction) => {
      await Database.models.refreshWork.update({ status: 'queued', phase: 'queued', result: null }, { where: { id: unresolved.map((work) => work.id) }, transaction })
      await job.update({ status: resumeAt > Date.now() ? 'paused' : 'queued', phase: resumeAt > Date.now() ? 'paused' : 'queued', resumeAt: resumeAt > Date.now() ? resumeAt : null, completedAt: null }, { transaction })
    })
    this._ensureTask(job.id)
    if (resumeAt > Date.now()) this._scheduleWake(resumeAt)
    else this._kickWorker()
  }

  async listProposals(user, query = {}) {
    const { page, limit } = parsePage(query)
    let rows
    if (this.getCapabilities().mode === 'preview') {
      this._prunePreview()
      rows = [...this._previewProposals.values()]
    } else {
      const where = {}
      if (query.libraryId) where.libraryId = query.libraryId
      if (query.jobId) where.jobId = query.jobId
      if (query.itemId) where.targetId = query.itemId
      if (query.state) where.state = query.state
      else where.state = 'pending'
      rows = await Database.models.refreshProposal.findAll({ where, order: [['checkedAt', 'DESC']], limit: 2000 })
    }
    const filtered = []
    for (const proposal of rows) {
      if (query.libraryId && proposal.libraryId !== query.libraryId) continue
      if (query.jobId && proposal.jobId !== query.jobId) continue
      if (query.itemId && proposal.targetId !== query.itemId) continue
      if (query.state && proposal.state !== query.state) continue
      if (!query.state && proposal.state !== 'pending') continue
      if (proposal.expiresAt && new Date(proposal.expiresAt).getTime() <= Date.now()) continue
      if (proposal.targetType !== 'item') continue
      const item = await Database.libraryItemModel.getExpandedById(proposal.targetId)
      if (!item || !user.checkCanAccessLibraryItem(item)) continue
      filtered.push(proposal)
    }
    filtered.sort((a, b) => new Date(b.checkedAt || 0).getTime() - new Date(a.checkedAt || 0).getTime())
    return { proposals: filtered.slice((page - 1) * limit, page * limit).map((proposal) => this._serializeProposal(proposal)), total: filtered.length, page, limit }
  }

  async getProposal(user, proposalId) {
    let proposal
    if (this.getCapabilities().mode === 'preview') {
      this._prunePreview()
      proposal = [...this._previewProposals.values()].find((entry) => entry.id === proposalId)
    } else {
      proposal = await Database.models.refreshProposal.findByPk(proposalId)
    }
    if (!proposal || proposal.targetType !== 'item' || proposal.expiresAt && new Date(proposal.expiresAt).getTime() <= Date.now()) throw new RefreshError(404, 'Refresh proposal not found.')
    const item = await Database.libraryItemModel.getExpandedById(proposal.targetId)
    if (!item || !user.checkCanAccessLibraryItem(item)) throw new RefreshError(404, 'Refresh proposal not found.')
    return this._serializeProposal(proposal)
  }

  _serializeProposal(proposal) {
    const value = proposal.toJSON ? proposal.toJSON() : proposal
    return {
      id: value.id,
      version: value.version,
      target: { kind: value.targetType, itemId: value.targetId },
      kind: value.targetType,
      targetId: value.targetId,
      libraryId: value.libraryId,
      releaseId: value.releaseId,
      linkedReleaseId: value.releaseId,
      fields: value.fields || [],
      provenance: value.provenance,
      stale: !!value.stale,
      conflict: !!value.conflict,
      source: PROVIDER,
      checkedAt: iso(value.checkedAt),
      state: value.state
    }
  }

  async submitDecisions(user, decisions, idempotencyKey) {
    if (this.getCapabilities().mode !== 'durable') throw new RefreshError(403, 'Review decisions require durable refresh mode.')
    if (!user?.id || !user.isActive || !user.isAdminOrUp || !user.canUpdate) throw new RefreshError(403, 'Update permission is required.')
    if (!Array.isArray(decisions) || !decisions.length || decisions.length > MAX_DECISIONS) throw new RefreshError(400, `Submit 1 to ${MAX_DECISIONS} refresh decisions.`)
    if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 128) throw new RefreshError(400, 'A valid Idempotency-Key header is required.')

    const seen = new Set()
    const normalized = []
    for (const decision of decisions) {
      const allowedKeys = new Set(['proposalId', 'version', 'action', 'fields', 'policy', 'confirmations', 'identityChoice'])
      if (!decision || typeof decision !== 'object' || Array.isArray(decision) || Object.keys(decision).some((key) => !allowedKeys.has(key))) {
        throw new RefreshError(400, 'Decisions may contain choices only; replacement metadata values are server-owned.')
      }
      if (typeof decision.proposalId !== 'string' || !Number.isInteger(decision.version) || !['fill_empty', 'replace_selected', 'keep_local'].includes(decision.action)) throw new RefreshError(400, 'Invalid refresh decision.')
      if (seen.has(decision.proposalId)) throw new RefreshError(400, 'A proposal may only be decided once per request.')
      seen.add(decision.proposalId)
      if (!Array.isArray(decision.fields) || !decision.fields.length || decision.fields.length > MAX_FIELDS_PER_DECISION || decision.fields.some((field) => typeof field !== 'string')) throw new RefreshError(400, 'Invalid decision field list.')
      const fields = [...new Set(decision.fields)]
      if (fields.length !== decision.fields.length) throw new RefreshError(400, 'Decision fields must be unique.')
      if (decision.policy !== undefined && decision.policy !== decision.action) throw new RefreshError(400, 'Decision policy must match the selected action.')
      if (decision.identityChoice?.length && decision.action !== 'keep_local') throw new RefreshError(400, 'Identity resolution choices are not supported by this refresh slice.')
      normalized.push({ proposalId: decision.proposalId, version: decision.version, action: decision.action, fields, confirmations: decision.confirmations || {} })
    }
    const requestFingerprint = fingerprint(normalized)

    const result = await Database.sequelize.transaction(async (transaction) => {
      const previous = await Database.models.refreshIdempotency.findOne({ where: { requesterId: user.id, idempotencyKey }, transaction })
      if (previous) {
        if (previous.fingerprint !== requestFingerprint) throw new RefreshError(409, 'The Idempotency-Key was already used for a different decision request.')
        const existingJob = await Database.models.refreshJob.findByPk(previous.jobId, { transaction })
        if (!existingJob || !await this._canSeeJob(user, existingJob, transaction)) throw new RefreshError(404, 'Refresh job not found.')
        return { jobId: existingJob.id, status: existingJob.status, existing: true }
      }

      const targets = []
      for (const decision of normalized) {
        const proposal = await Database.models.refreshProposal.findByPk(decision.proposalId, { transaction })
        if (!proposal || proposal.targetType !== 'item' || proposal.state !== 'pending' || proposal.stale || proposal.version !== decision.version) {
          throw new RefreshError(409, 'A refresh proposal is stale or already has a decision.')
        }
        const item = await Database.libraryItemModel.getExpandedById(proposal.targetId)
        if (!item || !user.checkCanAccessLibraryItem(item) || !user.canUpdate) throw new RefreshError(403, 'Update permission is required for every proposal target.')
        const fieldsByKey = new Map((proposal.fields || []).map((field) => [`${field.group}:${field.field}`, field]))
        const selected = []
        for (const name of decision.fields) {
          const field = (proposal.fields || []).find((entry) => entry.field === name)
          if (!field || !fieldsByKey.has(`${field.group}:${field.field}`)) throw new RefreshError(400, `Field ${name} is not part of this proposal.`)
          if (field.group === 'cover' || field.group === 'chapters') throw new RefreshError(400, 'Cover and chapter fields require separate individual review and cannot be included in a bulk decision.')
          if (decision.action !== 'keep_local' && (field.group !== 'metadata' || !APPLY_FIELDS.has(name))) throw new RefreshError(400, `Field ${name} requires identity-aware review and cannot be applied by this refresh slice.`)
          if (decision.action === 'replace_selected' && (field.protected || !isEmpty(field.currentValue)) && decision.confirmations[name] !== true && decision.confirmations.replace !== true && decision.confirmations.replaceEditedOrUnowned !== true) {
            throw new RefreshError(400, `Explicit replacement confirmation is required for ${name}.`)
          }
          selected.push(field)
        }
        const publicationFields = ['publishedDate', 'publishedYear']
        if (decision.action !== 'keep_local' && decision.fields.some((field) => publicationFields.includes(field)) && publicationFields.some((field) => !decision.fields.includes(field) && (proposal.fields || []).some((entry) => entry.field === field))) {
          throw new RefreshError(400, 'Publication date and year must be reviewed together.')
        }
        const binding = await Database.models.refreshBinding.findByPk(proposal.bindingId, { transaction })
        if (!binding || binding.sourceId !== proposal.releaseId) throw new RefreshError(409, 'The AudiobookDB release binding is stale.')
        targets.push({ decision, proposal, item, binding, selected })
      }

      const jobId = uuidv4()
      const scope = { kind: 'selection', itemIds: [...new Set(targets.map((target) => target.item.id))].sort() }
      const job = await Database.models.refreshJob.create({
        id: jobId,
        requesterId: user.id,
        operation: 'apply',
        status: 'queued',
        scope,
        parts: ['metadata'],
        includeLinkedProfiles: false,
        trigger: 'decision',
        phase: 'queued',
        counts: { total: targets.length, matched: 0, unchanged: 0, proposed: 0, skipped: 0, failed: 0 }
      }, { transaction })

      for (const target of targets) {
        const { decision, proposal, item, binding, selected } = target
        const values = {}
        const localFingerprints = {}
        for (const field of selected) {
          values[field.field] = field.proposedValue
          localFingerprints[field.field] = fingerprint(normalizeComparable(localValues(item)[field.field], field.field))
        }
        const sourceScope = proposal.sourceScope
        if (decision.action === 'keep_local') {
          const selectedSet = new Set(decision.fields)
          const nextFields = (proposal.fields || []).map((field) => selectedSet.has(field.field) ? { ...field, disposition: 'keep_local' } : field)
          const state = nextFields.every((field) => field.disposition === 'keep_local') ? 'dismissed' : 'pending'
          await proposal.update({ fields: nextFields, state, version: proposal.version + 1 }, { transaction })
          await Database.models.refreshWork.create({
            jobId,
            targetType: 'item',
            targetId: item.id,
            libraryId: item.libraryId,
            releaseId: proposal.releaseId,
            bindingId: binding.id,
            expectedGeneration: binding.generation,
            status: 'completed',
            phase: 'complete',
            decision: { proposalId: proposal.id, version: decision.version, action: 'keep_local', fields: decision.fields },
            result: { itemId: item.id, status: 'unchanged' }
          }, { transaction })
        } else {
          await proposal.update({ state: 'queued', version: proposal.version + 1, conflict: false }, { transaction })
          await Database.models.refreshWork.create({
            jobId,
            targetType: 'item',
            targetId: item.id,
            libraryId: item.libraryId,
            releaseId: proposal.releaseId,
            bindingId: binding.id,
            expectedGeneration: binding.generation,
            status: 'queued',
            phase: 'queued',
            decision: {
              proposalId: proposal.id,
              version: decision.version,
              action: decision.action,
              fields: decision.fields,
              confirmations: decision.confirmations,
              values,
              localFingerprints,
              bindingId: binding.id,
              expectedGeneration: binding.generation,
              releaseId: proposal.releaseId,
              sourceScope
            }
          }, { transaction })
        }
      }
      const storedResponse = { jobId, status: 'queued' }
      await Database.models.refreshIdempotency.create({ requesterId: user.id, idempotencyKey, fingerprint: requestFingerprint, jobId, response: storedResponse }, { transaction })
      return { ...storedResponse, existing: false, job }
    })

    if (!result.existing) {
      this._ensureTask(result.job.id)
      this._kickWorker()
    }
    return { jobId: result.jobId, status: result.status }
  }

  async getSchedule(user, libraryId) {
    if (this.getCapabilities().mode !== 'durable') throw new RefreshError(403, 'Schedules require durable refresh mode.')
    const schedule = await Database.models.refreshSchedule.findByPk(libraryId)
    const ownerOptions = await this._scheduleOwners(user, libraryId)
    if (!schedule) {
      return {
        libraryId,
        enabled: false,
        parts: ['metadata'],
        includeLinkedProfiles: false,
        budget: 50,
        reportOnly: true,
        missedSlots: 0,
        coalescedSlots: 0,
        ownerOptions
      }
    }
    const owner = schedule.ownerId ? await Database.userModel.findByPk(schedule.ownerId) : null
    return {
      libraryId: schedule.libraryId,
      enabled: !!schedule.enabled,
      cron: schedule.cron || undefined,
      ownerId: schedule.ownerId || undefined,
      ownerName: owner?.username,
      ownerOptions,
      parts: schedule.parts || ['metadata'],
      includeLinkedProfiles: false,
      budget: schedule.budget,
      reportOnly: true,
      nextRunAt: iso(schedule.nextRunAt),
      lastRunAt: iso(schedule.lastRunAt),
      missedSlots: schedule.missedSlots || 0,
      coalescedSlots: schedule.coalescedSlots || 0
    }
  }

  async _scheduleOwners(user, libraryId) {
    const users = await Database.userModel.findAll({ where: { type: 'admin', isActive: true }, attributes: ['id', 'username'] })
    const owners = []
    for (const candidate of users) {
      if (candidate.isRoot || !candidate.checkCanAccessLibrary(libraryId)) continue
      owners.push({ id: candidate.id, name: candidate.username })
    }
    if (!owners.some((owner) => owner.id === user.id) && !user.isRoot && user.checkCanAccessLibrary(libraryId)) owners.push({ id: user.id, name: user.username })
    return owners
  }

  async saveSchedule(user, libraryId, body) {
    if (this.getCapabilities().mode !== 'durable') throw new RefreshError(403, 'Schedules require durable refresh mode.')
    if (!user?.isActive || !user.isAdminOrUp || !user.canUpdate) throw new RefreshError(403, 'Update permission is required.')
    const current = await Database.models.refreshSchedule.findByPk(libraryId)
    const enabled = body.enabled === true
    const expression = typeof body.cron === 'string' ? body.cron.trim() : current?.cron
    if (enabled && (!expression || !cron.validate(expression))) throw new RefreshError(400, 'A valid UTC cron expression is required for an enabled schedule.')
    if (body.includeLinkedProfiles === true) throw new RefreshError(400, 'Linked author and series profiles are not supported by this refresh adapter.')
    if (body.reportOnly === false) throw new RefreshError(400, 'AudiobookDB refresh schedules are report-only.')
    const parts = body.parts === undefined ? (current?.parts || ['metadata']) : [...new Set(Array.isArray(body.parts) ? body.parts : [])]
    if (!parts.length || parts.some((part) => !SUPPORTED_PARTS.includes(part))) throw new RefreshError(400, 'At least one supported refresh part is required.')
    const budget = body.budget === undefined ? (current?.budget || 50) : Number(body.budget)
    if (!Number.isInteger(budget) || budget < 1 || budget > MAX_SCHEDULE_BUDGET) throw new RefreshError(400, `Schedule budget must be between 1 and ${MAX_SCHEDULE_BUDGET}.`)
    const maxRequestCost = Number.parseInt(process.env.AUDIOBOOKDB_REFRESH_MAX_REQUEST_COST || '', 10)
    if (enabled && (!Number.isInteger(maxRequestCost) || budget < maxRequestCost * 2)) {
      throw new RefreshError(400, 'The schedule budget must cover at least one exact release and parent-book read pair.')
    }
    const ownerId = body.ownerId || current?.ownerId || user.id
    const owner = await Database.userModel.findByPk(ownerId)
    if (!owner || !owner.isActive || !owner.isAdminOrUp || owner.isRoot || !owner.checkCanAccessLibrary(libraryId)) {
      throw new RefreshError(400, 'The schedule owner must be an active non-root administrator with library access.')
    }
    const nextRunAt = enabled ? computeNextRunAt(expression) : null
    const payload = {
      libraryId,
      enabled,
      cron: expression || null,
      ownerId,
      parts,
      includeLinkedProfiles: false,
      budget,
      reportOnly: true,
      nextRunAt,
      missedSlots: current?.missedSlots || 0,
      coalescedSlots: current?.coalescedSlots || 0
    }
    const [schedule] = await Database.models.refreshSchedule.findOrCreate({ where: { libraryId }, defaults: payload })
    if (schedule) await schedule.update(payload)
    this._syncSchedule(schedule)
    return this.getSchedule(user, libraryId)
  }

  _syncSchedule(schedule) {
    const existing = this._scheduleTasks.get(schedule.libraryId)
    existing?.task?.stop?.()
    this._scheduleTasks.delete(schedule.libraryId)
    if (!schedule.enabled || !schedule.cron || !cron.validate(schedule.cron) || this.getCapabilities().mode !== 'durable') return
    const task = cron.schedule(schedule.cron, () => {
      const dueSlotUtc = new Date()
      dueSlotUtc.setUTCSeconds(0, 0)
      void this._runSchedule(schedule.libraryId, dueSlotUtc).catch((error) => Logger.error('[AudiobookDBRefreshManager] Scheduled refresh could not be queued', error))
    }, { timezone: 'UTC', recoverMissedExecutions: false })
    this._scheduleTasks.set(schedule.libraryId, { expression: schedule.cron, task })
  }

  async _catchUpSchedule(schedule) {
    if (!schedule.enabled || !schedule.cron || !schedule.nextRunAt) return
    const now = Date.now()
    let latestDue = new Date(schedule.nextRunAt)
    if (latestDue.getTime() > now) return
    let nextRunAt = computeNextRunAt(schedule.cron, latestDue)
    let coalesced = 0
    while (nextRunAt && nextRunAt.getTime() <= now && coalesced < 10000) {
      latestDue = nextRunAt
      nextRunAt = computeNextRunAt(schedule.cron, latestDue)
      coalesced += 1
    }
    await schedule.update({
      missedSlots: (schedule.missedSlots || 0) + coalesced + 1,
      coalescedSlots: (schedule.coalescedSlots || 0) + coalesced,
      nextRunAt
    })
    void this._runSchedule(schedule.libraryId, latestDue, nextRunAt).catch((error) => {
      Logger.error('[AudiobookDBRefreshManager] Missed schedule slot could not be recovered', error)
    })
  }

  async _runSchedule(libraryId, dueSlotUtc, nextRunAtOverride = null) {
    const schedule = await Database.models.refreshSchedule.findByPk(libraryId)
    if (!schedule?.enabled) return
    const owner = await Database.userModel.findByPk(schedule.ownerId)
    if (!owner?.isActive || !owner.isAdminOrUp || owner.isRoot || !owner.canUpdate || !owner.checkCanAccessLibrary(libraryId)) {
      await schedule.update({
        missedSlots: (schedule.missedSlots || 0) + 1,
        nextRunAt: nextRunAtOverride || computeNextRunAt(schedule.cron, dueSlotUtc)
      })
      return
    }
    const nextRunAt = nextRunAtOverride || computeNextRunAt(schedule.cron, dueSlotUtc)
    try {
      await this.createCheck(owner, {
        scope: { kind: 'library', libraryId },
        parts: schedule.parts || ['metadata'],
        includeLinkedProfiles: false
      }, `schedule:${libraryId}:${dueSlotUtc.getTime()}`, {
        trigger: 'schedule',
        scheduleSlot: { libraryId, dueSlotUtc, nextRunAt },
        scheduleBudget: schedule.budget,
        scheduleCursor: schedule.cursorItemId
      })
    } catch (error) {
      if (error instanceof RefreshError && error.status === 409) {
        await schedule.update({
          lastRunAt: dueSlotUtc,
          nextRunAt,
          missedSlots: (schedule.missedSlots || 0) + 1,
          coalescedSlots: (schedule.coalescedSlots || 0) + 1
        })
        return
      }
      throw error
    }
  }
}

function partValuesForBinding(snapshot, part) {
  if (part === 'metadata') return snapshot.metadata
  if (part === 'cover') return snapshot.cover ? { url: snapshot.cover } : undefined
  if (part === 'chapters') return Array.isArray(snapshot.chapters) ? { chapters: snapshot.chapters } : undefined
  return undefined
}

const manager = new AudiobookDBRefreshManager()
module.exports = manager
module.exports.AudiobookDBRefreshManager = AudiobookDBRefreshManager
module.exports.RefreshError = RefreshError
module.exports.normalizeComparable = normalizeComparable
module.exports.valuesEqual = valuesEqual
module.exports.fingerprint = fingerprint
module.exports.computeNextRunAt = computeNextRunAt
