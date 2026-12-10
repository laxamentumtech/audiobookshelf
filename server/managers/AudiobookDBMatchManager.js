const { v4: uuidv4 } = require('uuid')

const Database = require('../Database')
const Logger = require('../Logger')
const SocketAuthority = require('../SocketAuthority')
const TaskManager = require('./TaskManager')
const Task = require('../objects/Task')
const LibraryScanner = require('../scanner/LibraryScanner')
const Scanner = require('../scanner/Scanner')
const AudiobookDBError = require('../providers/AudiobookDBError')

const TASK_ACTION = 'audiobookdb-match'
const PROGRESS_EMIT_INTERVAL = 1000
const SCAN_CONFLICT_RETRY_DELAY = 10000

/**
 * @typedef AudiobookDBMatchCheckpointState
 * @property {string} jobId
 * @property {number} cursor - index of the next item to process
 * @property {number} processed
 * @property {number} total
 * @property {number} updated
 * @property {number} unmatched
 * @property {number} skipped
 * @property {number|null} resumeAt - epoch ms until the job may resume
 */

/**
 * @typedef AudiobookDBMatchJobState
 * @property {string} id
 * @property {string} userId
 * @property {'library'|'selection'} kind
 * @property {string} title
 * @property {string[]} libraryIds
 * @property {string[]} itemIds
 * @property {Object} options
 * @property {AudiobookDBMatchCheckpointState} checkpoint
 */

/**
 * Durable, restart-safe runner for AudiobookDB quick match batches.
 *
 * A job is two rows: an immutable AudiobookDBMatchJob (scope, item ids,
 * options) and a frequently written AudiobookDBMatchCheckpoint (cursor and
 * counters). The manager runs one job at a time, takes the same
 * LibraryScanner.librariesScanning guards a library scan uses while it is
 * actively processing, and releases those guards whenever it waits so scans
 * and quota pauses cannot deadlock each other.
 */
class AudiobookDBMatchManager {
  constructor() {
    /** @type {import('../routers/ApiRouter')} */
    this.apiRouterCtx = null
    /** @type {Promise<void>|null} */
    this._initPromise = null
    this._stopping = false

    // Serializes enqueue reservations so two requests cannot both pass the
    // overlap checks and persist jobs for the same scope.
    this._enqueueChain = Promise.resolve()

    /** @type {string[]} - FIFO of durable job ids */
    this._jobQueue = []
    /** @type {Map<string, Task>} */
    this._tasks = new Map()
    /** @type {Set<string>} */
    this._cancelRequested = new Set()
    /** @type {Map<string, number>} */
    this._lastTaskEmitAt = new Map()

    this._workerPromise = null
    /** @type {string|null} - job currently being processed */
    this._processingJobId = null
    /** @type {string|null} - head job waiting on a quota timer */
    this._pausedJobId = null
    /** @type {NodeJS.Timeout|null} */
    this._wakeTimer = null
    /** @type {string[]} - library ids this manager added to librariesScanning */
    this._scanLockIds = []
  }

  /**
   * Load durable jobs after the database is ready and resume them in order.
   * This deliberately returns before the worker finishes so server startup is
   * never held up by a long match batch.
   *
   * @param {import('../routers/ApiRouter')} apiRouterCtx
   */
  async init(apiRouterCtx) {
    this.apiRouterCtx = apiRouterCtx
    this._stopping = false
    if (!this._initPromise) {
      this._initPromise = this._restoreJobs().then(() => {
        this._kickWorker()
      })
    }
    return this._initPromise
  }

  /**
   * Stop scheduling new work while leaving every durable job in place. An
   * in-flight item is allowed to finish and checkpoint so a process restart
   * resumes from the same place instead of replaying a completed item.
   */
  async stop() {
    this._stopping = true
    this._clearWakeTimer()
    if (this._initPromise) {
      try {
        await this._initPromise
      } catch (error) {
        Logger.error('[AudiobookDBMatchManager] Restore failed while stopping', error)
      }
    }
    if (this._workerPromise) {
      try {
        await this._workerPromise
      } catch (error) {
        Logger.error('[AudiobookDBMatchManager] Worker failed while stopping', error)
      }
    }
    this._clearWakeTimer()
    this._pausedJobId = null
    this._releaseScanLock()
    this._jobQueue = []
    this._cancelRequested.clear()
    this._initPromise = null
  }

  async _restoreJobs() {
    const [jobRows, checkpointRows] = await Promise.all([
      Database.audiobookDBMatchJobModel.findAll({ order: [['createdAt', 'ASC']] }),
      Database.audiobookDBMatchCheckpointModel.findAll()
    ])
    const checkpointsByJobId = new Map(checkpointRows.map((checkpoint) => [checkpoint.jobId, checkpoint]))

    for (const jobRow of jobRows) {
      const job = this._jobFromRows(jobRow, checkpointsByJobId.get(jobRow.id))
      if (!this._jobQueue.includes(job.id)) this._jobQueue.push(job.id)
      this._ensureTask(job)
    }
  }

  /**
   * Persist a new match job and queue it.
   *
   * @param {Object} data
   * @param {string} data.userId
   * @param {string[]} data.libraryIds
   * @param {string[]} data.itemIds
   * @param {Object} data.options
   * @param {string} data.title
   * @param {'library'|'selection'} data.kind
   * @returns {Promise<string|null>} job id or null when the scope overlaps
   */
  async enqueue(data) {
    // Chain before the first await so concurrent callers reserve in order.
    const run = () => this._enqueue(data || {})
    const result = this._enqueueChain.then(run, run)
    this._enqueueChain = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  /**
   * @param {Object} data
   * @returns {Promise<string|null>}
   */
  async _enqueue({ userId, libraryIds, itemIds, options, title, kind }) {
    if (this._initPromise) await this._initPromise
    const normalizedLibraryIds = Array.isArray(libraryIds) ? [...new Set(libraryIds.filter(Boolean))] : []
    const normalizedItemIds = Array.isArray(itemIds) ? [...new Set(itemIds.filter(Boolean))] : []
    if (!userId || !normalizedLibraryIds.length || !normalizedItemIds.length || (kind !== 'library' && kind !== 'selection')) return null

    const existingJobs = await Database.audiobookDBMatchJobModel.findAll()
    const hasOverlap = existingJobs.some((jobRow) => {
      const existingLibraryIds = Array.isArray(jobRow.libraryIds) ? jobRow.libraryIds : []
      const existingItemIds = Array.isArray(jobRow.itemIds) ? jobRow.itemIds : []
      return existingLibraryIds.some((libraryId) => normalizedLibraryIds.includes(libraryId)) || existingItemIds.some((itemId) => normalizedItemIds.includes(itemId))
    })
    if (hasOverlap) return null

    if (normalizedLibraryIds.some((libraryId) => LibraryScanner.isLibraryScanning(libraryId))) return null

    const jobId = uuidv4()
    const jobOptions = options && typeof options === 'object' ? { ...options } : {}
    const jobTitle = typeof title === 'string' && title ? title : 'AudiobookDB quick match'

    await Database.sequelize.transaction(async (transaction) => {
      await Database.audiobookDBMatchJobModel.create(
        {
          id: jobId,
          userId,
          kind,
          title: jobTitle,
          libraryIds: normalizedLibraryIds,
          itemIds: normalizedItemIds,
          options: jobOptions
        },
        { transaction }
      )
      await Database.audiobookDBMatchCheckpointModel.create(
        {
          jobId,
          cursor: 0,
          processed: 0,
          total: normalizedItemIds.length,
          updated: 0,
          unmatched: 0,
          skipped: 0,
          resumeAt: null
        },
        { transaction }
      )
    })

    const job = this._jobFromRows(
      {
        id: jobId,
        userId,
        kind,
        title: jobTitle,
        libraryIds: normalizedLibraryIds,
        itemIds: normalizedItemIds,
        options: jobOptions
      },
      null
    )
    this._ensureTask(job)
    this._jobQueue.push(jobId)
    this._kickWorker()
    return jobId
  }

  /**
   * Cancel a durable job. A job actively waiting on an upstream request is
   * marked for cancellation and cleaned up as soon as that item settles.
   *
   * @param {string} jobId
   * @returns {Promise<boolean>}
   */
  async cancel(jobId) {
    if (!jobId) return false
    if (this._initPromise) await this._initPromise

    const jobRow = await Database.audiobookDBMatchJobModel.findByPk(jobId)
    if (!jobRow) return false

    this._cancelRequested.add(jobId)
    if (this._processingJobId === jobId) {
      // The worker owns the durable rows until the in-flight item settles.
      return true
    }

    // The worker may already be loading the head job. Leave the cancellation
    // flag for it to consume so a stale row read cannot start the job again.
    const workerMayLoad = !!this._workerPromise && this._jobQueue[0] === jobId
    const job = this._jobFromRows(jobRow, await Database.audiobookDBMatchCheckpointModel.findByPk(jobId))
    this._jobQueue = this._jobQueue.filter((queuedId) => queuedId !== jobId)

    if (this._pausedJobId === jobId) {
      this._pausedJobId = null
      this._clearWakeTimer()
    } else if (!this._pausedJobId && !this._processingJobId) {
      this._clearWakeTimer()
    }

    await this._finishCanceled(job)
    if (!workerMayLoad) this._cancelRequested.delete(jobId)
    if (!this._pausedJobId) this._kickWorker()
    return true
  }

  /**
   * @param {Object} jobRow
   * @param {Object|null} checkpointRow
   * @returns {AudiobookDBMatchJobState}
   */
  _jobFromRows(jobRow, checkpointRow) {
    const itemIds = Array.isArray(jobRow.itemIds) ? jobRow.itemIds : []
    const libraryIds = Array.isArray(jobRow.libraryIds) ? jobRow.libraryIds : []
    const options = jobRow.options && typeof jobRow.options === 'object' ? jobRow.options : {}
    const total = itemIds.length
    const rawCursor = Number(checkpointRow?.cursor)
    const cursor = Number.isFinite(rawCursor) ? Math.min(Math.max(0, rawCursor), total) : 0
    const rawProcessed = Number(checkpointRow?.processed)
    const rawResumeAt = Number(checkpointRow?.resumeAt)

    return {
      id: jobRow.id,
      userId: jobRow.userId,
      kind: jobRow.kind,
      title: jobRow.title || 'AudiobookDB quick match',
      libraryIds,
      itemIds,
      options,
      checkpoint: {
        jobId: jobRow.id,
        cursor,
        processed: Number.isFinite(rawProcessed) ? Math.min(Math.max(cursor, rawProcessed), total) : cursor,
        total,
        updated: Number(checkpointRow?.updated) || 0,
        unmatched: Number(checkpointRow?.unmatched) || 0,
        skipped: Number(checkpointRow?.skipped) || 0,
        resumeAt: Number.isFinite(rawResumeAt) && rawResumeAt > 0 ? rawResumeAt : null
      }
    }
  }

  /**
   * @param {AudiobookDBMatchJobState} job
   */
  _ensureTask(job) {
    const existingTask = this._tasks.get(job.id) || TaskManager.tasks.find((task) => task.id === job.id)
    if (existingTask) {
      this._tasks.set(job.id, existingTask)
      this._syncTask(job, { forceEmit: false })
      return existingTask
    }

    const paused = this._isPaused(job.checkpoint)
    const task = new Task()
    task.setData(TASK_ACTION, { text: job.title }, { text: this._taskDescription(job.checkpoint, paused) }, true, this._taskData(job.checkpoint, paused))
    task.id = job.id
    TaskManager.addTask(task)
    this._tasks.set(job.id, task)
    return task
  }

  /**
   * @param {AudiobookDBMatchCheckpointState} checkpoint
   * @param {boolean} [paused]
   * @returns {Object}
   */
  _taskData(checkpoint, paused = this._isPaused(checkpoint)) {
    return {
      audiobookdbMatchJob: true,
      pausedUntil: paused && checkpoint.resumeAt ? checkpoint.resumeAt : null,
      processed: checkpoint.processed,
      total: checkpoint.total,
      scanResults: {
        updated: checkpoint.updated,
        unmatched: checkpoint.unmatched,
        skipped: checkpoint.skipped
      }
    }
  }

  /**
   * @param {AudiobookDBMatchCheckpointState} checkpoint
   * @returns {boolean}
   */
  _isPaused(checkpoint) {
    return !!checkpoint.resumeAt && checkpoint.resumeAt > Date.now()
  }

  /**
   * @param {AudiobookDBMatchCheckpointState} checkpoint
   * @param {boolean} paused
   * @returns {string}
   */
  _taskDescription(checkpoint, paused) {
    const counts = `${checkpoint.processed} of ${checkpoint.total} processed`
    if (!paused || !checkpoint.resumeAt) return counts
    return `Paused until ${this._formatUtc(checkpoint.resumeAt)}. ${counts}`
  }

  /**
   * @param {number} timestamp
   * @returns {string}
   */
  _formatUtc(timestamp) {
    return `${new Date(timestamp).toISOString().replace('T', ' ').slice(0, 19)} UTC`
  }

  /**
   * @param {AudiobookDBMatchJobState} job
   * @param {Object} [options]
   * @param {boolean} [options.forceEmit]
   * @param {boolean|null} [options.paused]
   */
  _syncTask(job, { forceEmit = false, paused = null } = {}) {
    const task = this._tasks.get(job.id)
    if (!task) return

    const isPaused = paused ?? this._isPaused(job.checkpoint)
    task.data = this._taskData(job.checkpoint, isPaused)
    task.description = this._taskDescription(job.checkpoint, isPaused)
    task.descriptionKey = null
    task.descriptionSubs = null

    const now = Date.now()
    const lastEmit = this._lastTaskEmitAt.get(job.id) || 0
    if (forceEmit || now - lastEmit >= PROGRESS_EMIT_INTERVAL) {
      this._lastTaskEmitAt.set(job.id, now)
      SocketAuthority.emitter('task_started', task.toJSON())
    }
  }

  /**
   * @param {AudiobookDBMatchCheckpointState} checkpoint
   */
  async _saveCheckpoint(checkpoint) {
    checkpoint.processed = checkpoint.cursor
    await Database.audiobookDBMatchCheckpointModel.upsert({
      jobId: checkpoint.jobId,
      cursor: checkpoint.cursor,
      processed: checkpoint.processed,
      total: checkpoint.total,
      updated: checkpoint.updated,
      unmatched: checkpoint.unmatched,
      skipped: checkpoint.skipped,
      resumeAt: checkpoint.resumeAt ?? null
    })
  }

  /**
   * @param {string} jobId
   * @returns {Promise<AudiobookDBMatchJobState|null>}
   */
  async _loadJob(jobId) {
    const [jobRow, checkpointRow] = await Promise.all([
      Database.audiobookDBMatchJobModel.findByPk(jobId),
      Database.audiobookDBMatchCheckpointModel.findByPk(jobId)
    ])
    if (!jobRow) return null
    return this._jobFromRows(jobRow, checkpointRow)
  }

  _kickWorker() {
    if (this._stopping || this._pausedJobId || this._workerPromise || !this._jobQueue.length) return

    this._workerPromise = this._runWorker()
      .catch((error) => {
        Logger.error('[AudiobookDBMatchManager] Worker stopped unexpectedly', error)
        // A pause marker without a live timer would wedge the queue forever.
        this._pausedJobId = null
        this._scheduleWake(SCAN_CONFLICT_RETRY_DELAY, () => this._kickWorker())
      })
      .finally(() => {
        this._workerPromise = null
        for (const canceledJobId of this._cancelRequested) {
          if (!this._jobQueue.includes(canceledJobId)) this._cancelRequested.delete(canceledJobId)
        }
        if (!this._wakeTimer) this._kickWorker()
      })
  }

  async _runWorker() {
    while (!this._stopping && !this._pausedJobId && this._jobQueue.length) {
      const jobId = this._jobQueue[0]
      const job = await this._loadJob(jobId)
      if (!job) {
        this._jobQueue = this._jobQueue.filter((queuedId) => queuedId !== jobId)
        this._finishMissingTask(jobId)
        continue
      }

      this._processingJobId = jobId
      let outcome
      try {
        outcome = await this._processJob(job)
      } finally {
        this._processingJobId = null
        this._releaseScanLock()
      }

      if (outcome === 'stopped') return
      if (outcome === 'paused') return
      if (outcome === 'retry') {
        this._scheduleWake(SCAN_CONFLICT_RETRY_DELAY, () => this._kickWorker())
        return
      }
      this._jobQueue = this._jobQueue.filter((queuedId) => queuedId !== jobId)
    }
  }

  /**
   * @param {AudiobookDBMatchJobState} job
   * @returns {Promise<'done'|'paused'|'retry'|'stopped'>}
   */
  async _processJob(job) {
    if (this._cancelRequested.has(job.id)) {
      await this._finishCanceled(job, { fromWorker: true })
      return 'done'
    }
    if (this._stopping) return 'stopped'

    const user = await Database.userModel.findByPk(job.userId, { attributes: ['id', 'type', 'isActive', 'permissions'] })
    if (this._cancelRequested.has(job.id)) {
      await this._finishCanceled(job, { fromWorker: true })
      return 'done'
    }
    if (this._stopping) return 'stopped'
    const requesterFailure = this._checkRequester(user)
    if (requesterFailure) {
      await this._finishFailed(job, requesterFailure)
      return 'done'
    }

    if (job.checkpoint.resumeAt && job.checkpoint.resumeAt > Date.now()) {
      if (this._stopping) return 'stopped'
      this._markPaused(job, job.checkpoint.resumeAt)
      return 'paused'
    }
    if (job.checkpoint.resumeAt) {
      job.checkpoint.resumeAt = null
      await this._saveCheckpoint(job.checkpoint)
      this._syncTask(job, { forceEmit: true })
    }
    if (this._stopping) return 'stopped'

    const scanConflict = job.libraryIds.some((libraryId) => LibraryScanner.isLibraryScanning(libraryId))
    if (scanConflict) {
      this._syncTask(job, { forceEmit: true })
      return 'retry'
    }
    this._acquireScanLock(job.libraryIds)

    while (!this._stopping && job.checkpoint.cursor < job.itemIds.length) {
      if (this._cancelRequested.has(job.id)) {
        await this._finishCanceled(job, { fromWorker: true })
        return 'done'
      }

      const itemId = job.itemIds[job.checkpoint.cursor]
      let rateLimitError = null
      try {
        const currentItem = await Database.libraryItemModel.getExpandedById(itemId)
        if (this._cancelRequested.has(job.id)) {
          await this._finishCanceled(job, { fromWorker: true })
          return 'done'
        }
        if (this._stopping) return 'stopped'
        if (!currentItem || currentItem.isMissing || currentItem.mediaType !== 'book' || !currentItem.media || !job.libraryIds.includes(currentItem.libraryId) || !user.checkCanAccessLibraryItem(currentItem)) {
          job.checkpoint.skipped++
        } else {
          const result = await Scanner.quickMatchLibraryItem(this.apiRouterCtx, currentItem, { ...job.options })
          if (result?.warning) {
            job.checkpoint.unmatched++
          } else if (result?.updated) {
            job.checkpoint.updated++
          }
        }
      } catch (error) {
        if (error instanceof AudiobookDBError && error.code === 'audiobookdb_rate_limited') {
          rateLimitError = error
        } else {
          Logger.error(`[AudiobookDBMatchManager] Failed to match library item "${itemId}"`, error)
          if (this._cancelRequested.has(job.id)) {
            await this._finishCanceled(job, { fromWorker: true })
          } else {
            const text = error instanceof AudiobookDBError ? error.message : 'Matching failed. Check the server logs and try again.'
            await this._finishFailed(job, { text, key: null })
          }
          return 'done'
        }
      }

      if (rateLimitError) {
        if (this._cancelRequested.has(job.id)) {
          await this._finishCanceled(job, { fromWorker: true })
          return 'done'
        }
        const resumeAt = this._rateLimitResumeAt(rateLimitError)
        job.checkpoint.resumeAt = resumeAt
        this._releaseScanLock()
        await this._saveCheckpoint(job.checkpoint)
        if (this._cancelRequested.has(job.id)) {
          await this._finishCanceled(job, { fromWorker: true })
          return 'done'
        }
        if (this._stopping) return 'stopped'
        this._markPaused(job, resumeAt)
        return 'paused'
      }

      job.checkpoint.cursor++
      job.checkpoint.resumeAt = null
      await this._saveCheckpoint(job.checkpoint)
      this._syncTask(job)
    }

    if (this._cancelRequested.has(job.id)) {
      await this._finishCanceled(job, { fromWorker: true })
      return 'done'
    }
    if (this._stopping) return 'stopped'
    await this._finishCompleted(job)
    return 'done'
  }

  /**
   * @param {import('../models/User')|null} user
   * @returns {{text: string, key: null}|null}
   */
  _checkRequester(user) {
    if (!user || !user.isActive) {
      return { text: 'The user who started this match job is no longer active.', key: null }
    }
    if (!user.isAdminOrUp) {
      return { text: 'The user who started this match job is no longer an admin.', key: null }
    }
    return null
  }

  /**
   * @param {AudiobookDBError} error
   * @returns {number} epoch ms
   */
  _rateLimitResumeAt(error) {
    const now = Date.now()
    const enriched = error.resumeAt
    if (Number.isFinite(enriched) && enriched <= 8640000000000000) return enriched > now ? enriched : now + 1000
    const seconds = error.resumeAt === undefined ? (error.retryAfter ?? 60) : 60
    return now + Math.max(1, seconds) * 1000
  }

  /**
   * @param {string[]} libraryIds
   */
  _acquireScanLock(libraryIds) {
    this._scanLockIds = []
    for (const libraryId of libraryIds) {
      if (!LibraryScanner.librariesScanning.includes(libraryId)) {
        LibraryScanner.librariesScanning.push(libraryId)
        this._scanLockIds.push(libraryId)
      }
      // A canceled scan from before this job must not leak into this job or
      // the next real library scan.
      delete LibraryScanner.cancelLibraryScan[libraryId]
    }
  }

  _releaseScanLock() {
    for (const libraryId of this._scanLockIds) {
      LibraryScanner.librariesScanning = LibraryScanner.librariesScanning.filter((scanningId) => scanningId !== libraryId)
      delete LibraryScanner.cancelLibraryScan[libraryId]
    }
    this._scanLockIds = []
  }

  /**
   * @param {AudiobookDBMatchJobState} job
   * @param {number} resumeAt
   */
  _markPaused(job, resumeAt) {
    if (this._stopping) return
    job.checkpoint.resumeAt = resumeAt
    this._pausedJobId = job.id
    this._scheduleWake(Math.max(0, resumeAt - Date.now()), () => {
      if (this._pausedJobId !== job.id) return
      this._pausedJobId = null
      this._kickWorker()
    })
    this._syncTask(job, { forceEmit: true, paused: true })
  }

  /**
   * Schedule the single wake timer used for quota pauses and scan retries.
   *
   * @param {number} delayMs
   * @param {Function} callback
   */
  _scheduleWake(delayMs, callback) {
    if (this._stopping) return
    this._clearWakeTimer()
    this._wakeTimer = setTimeout(() => {
      this._wakeTimer = null
      if (this._stopping) return
      callback()
    }, Math.min(2147483647, Math.max(0, delayMs)))
    if (this._wakeTimer.unref) this._wakeTimer.unref()
  }

  _clearWakeTimer() {
    if (this._wakeTimer) {
      clearTimeout(this._wakeTimer)
      this._wakeTimer = null
    }
  }

  /**
   * @param {AudiobookDBMatchJobState} job
   */
  async _finishCompleted(job) {
    await this._deleteJobState(job.id)
    this._finishTask(job, (task) => task.setFinished(null, true))
    this._cancelRequested.delete(job.id)
  }

  /**
   * @param {AudiobookDBMatchJobState} job
   * @param {Object} [options]
   * @param {boolean} [options.fromWorker] - the worker consumed the cancel flag
   */
  async _finishCanceled(job, { fromWorker = false } = {}) {
    await this._deleteJobState(job.id)
    if (this._pausedJobId === job.id) {
      this._pausedJobId = null
      this._clearWakeTimer()
    }
    this._finishTask(job, (task) => task.setFinished({ text: 'Task canceled by user', key: 'MessageTaskCanceledByUser' }))
    if (fromWorker) this._cancelRequested.delete(job.id)
  }

  /**
   * @param {AudiobookDBMatchJobState} job
   * @param {{text: string, key: string|null}} messageString
   */
  async _finishFailed(job, messageString) {
    await this._deleteJobState(job.id)
    this._finishTask(job, (task) => task.setFailed(messageString))
    this._cancelRequested.delete(job.id)
  }

  /**
   * @param {string} jobId
   */
  _finishMissingTask(jobId) {
    const task = this._tasks.get(jobId) || TaskManager.tasks.find((entry) => entry.id === jobId)
    if (task) {
      task.setFinished({ text: 'Task canceled by user', key: 'MessageTaskCanceledByUser' })
      TaskManager.taskFinished(task)
    }
    this._tasks.delete(jobId)
    this._lastTaskEmitAt.delete(jobId)
    this._cancelRequested.delete(jobId)
  }

  /**
   * @param {AudiobookDBMatchJobState} job
   * @param {(task: Task) => void} apply
   */
  _finishTask(job, apply) {
    const task = this._tasks.get(job.id) || TaskManager.tasks.find((entry) => entry.id === job.id)
    if (task) {
      job.checkpoint.resumeAt = null
      task.data = this._taskData(job.checkpoint)
      task.descriptionKey = null
      task.descriptionSubs = null
      apply(task)
      TaskManager.taskFinished(task)
    }
    this._tasks.delete(job.id)
    this._lastTaskEmitAt.delete(job.id)
    this._jobQueue = this._jobQueue.filter((queuedId) => queuedId !== job.id)
  }

  /**
   * @param {string} jobId
   */
  async _deleteJobState(jobId) {
    await Database.sequelize.transaction(async (transaction) => {
      await Database.audiobookDBMatchCheckpointModel.destroy({ where: { jobId }, transaction })
      await Database.audiobookDBMatchJobModel.destroy({ where: { id: jobId }, transaction })
    })
  }
}

const audiobookDBMatchManager = new AudiobookDBMatchManager()
module.exports = audiobookDBMatchManager
module.exports.AudiobookDBMatchManager = AudiobookDBMatchManager
