const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const { v4: uuidv4 } = require('uuid')

const Database = require('../../../server/Database')
const { AudiobookDBRefreshManager, RefreshError } = require('../../../server/managers/AudiobookDBRefreshManager')

const REFRESH_ENV = [
  'AUDIOBOOKDB_REFRESH_MODE',
  'AUDIOBOOKDB_REFRESH_STORAGE_APPROVED',
  'AUDIOBOOKDB_REFRESH_BACKUP_APPROVED',
  'AUDIOBOOKDB_REFRESH_RETENTION_DAYS',
  'AUDIOBOOKDB_REFRESH_MAX_REQUEST_COST',
  'AUDIOBOOKDB_REFRESH_DAILY_BUDGET',
  'AUDIOBOOKDB_REFRESH_FOREGROUND_RESERVE_UNITS',
  'AUDIOBOOKDB_REFRESH_PREVIEW_ALLOWED'
]

class ExactReadProvider {
  constructor() {
    this.apiKey = 'test-refresh-key'
    this.cooldownUntil = 0
    this.quotaObservation = { remaining: 5000, period: 'daily', observedAt: Date.now(), resetAt: null }
    this.releaseReads = []
    this.bookReads = []
  }

  static isValidReleaseId(id) {
    return typeof id === 'string' && /^[a-zA-Z0-9_-]{6,}$/.test(id)
  }

  async getRefreshReleaseById(releaseId) {
    this.releaseReads.push(releaseId)
    return { id: releaseId, book: { id: 'parent-book-001' } }
  }

  async getRefreshBookById(bookId) {
    this.bookReads.push(bookId)
    return { id: bookId }
  }

  async getRefreshReleaseAndParentBookById(releaseId) {
    const release = await this.getRefreshReleaseById(releaseId)
    const book = release?.book?.id ? await this.getRefreshBookById(release.book.id) : null
    return { release, book }
  }

  buildRefreshSnapshot(book, release) {
    return {
      releaseId: release.id,
      parentBookId: book.id,
      metadata: { title: 'Remote Title' },
      availability: { metadata: 'present' }
    }
  }
}

describe('AudiobookDBRefreshManager', () => {
  let manager
  let provider
  let user
  let library
  let libraryFolder
  let item
  let previousEnvironment

  beforeEach(async () => {
    previousEnvironment = Object.fromEntries(REFRESH_ENV.map((key) => [key, process.env[key]]))
    process.env.AUDIOBOOKDB_REFRESH_MODE = 'durable'
    process.env.AUDIOBOOKDB_REFRESH_STORAGE_APPROVED = 'true'
    process.env.AUDIOBOOKDB_REFRESH_BACKUP_APPROVED = 'true'
    process.env.AUDIOBOOKDB_REFRESH_RETENTION_DAYS = '30'
    process.env.AUDIOBOOKDB_REFRESH_MAX_REQUEST_COST = '10'
    process.env.AUDIOBOOKDB_REFRESH_DAILY_BUDGET = '1000'
    process.env.AUDIOBOOKDB_REFRESH_FOREGROUND_RESERVE_UNITS = '0'
    process.env.AUDIOBOOKDB_REFRESH_PREVIEW_ALLOWED = 'true'

    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (value) => (value ? `${value[0].toUpperCase()}${value.slice(1)}` : '')
    await Database.buildModels()

    library = await Database.libraryModel.create({ name: 'Refresh test', mediaType: 'book' })
    libraryFolder = await Database.libraryFolderModel.create({ path: '/refresh-test', libraryId: library.id })
    user = await Database.userModel.create({
      username: `refresh-admin-${uuidv4()}`,
      type: 'admin',
      isActive: true,
      permissions: {
        accessAllLibraries: true,
        accessAllTags: true,
        accessExplicitContent: true,
        update: true
      }
    })
    const book = await Database.bookModel.create({ title: 'Local Title', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    item = await Database.libraryItemModel.create({
      path: '/refresh-test/local-title',
      isFile: false,
      libraryFiles: [],
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    await Database.providerLibraryItemIdentityModel.upsertIdentity(item.id, 'audiobookdb', 'release-001')

    provider = new ExactReadProvider()
    manager = new AudiobookDBRefreshManager(provider)
    manager._ensureTask = () => {}
    manager._kickWorker = () => {}
  })

  afterEach(async () => {
    await manager?.stop()
    for (const [key, value] of Object.entries(previousEnvironment || {})) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (Database.sequelize) await Database.sequelize.close()
  })

  it('checks the stored release identity, returns client-shaped results, and never writes local metadata', async () => {
    const request = { scope: { kind: 'item', itemId: item.id }, parts: ['metadata'] }
    const created = await manager.createCheck(user, request, 'refresh-check-1')
    const duplicate = await manager.createCheck(user, request, 'refresh-check-1')
    expect(duplicate.jobId).to.equal(created.jobId)

    let idempotencyError
    try {
      await manager.createCheck(user, { ...request, parts: ['cover'] }, 'refresh-check-1')
    } catch (error) {
      idempotencyError = error
    }
    expect(idempotencyError).to.be.instanceOf(RefreshError)
    expect(idempotencyError.status).to.equal(409)

    const job = await Database.models.refreshJob.findByPk(created.jobId)
    const work = await Database.models.refreshWork.findOne({ where: { jobId: created.jobId } })
    await manager._processCheckGroup(job, [work], false)
    await manager._finishJob(job, 'done', false)

    expect(provider.releaseReads).to.deep.equal(['release-001'])
    expect(provider.bookReads).to.deep.equal(['parent-book-001'])
    const storedBook = await Database.bookModel.findByPk(item.mediaId)
    expect(storedBook.title).to.equal('Local Title')

    const clientJob = await manager.getJob(user, created.jobId)
    expect(clientJob).to.include({ id: created.jobId, operation: 'check', status: 'completed' })
    expect(clientJob).to.have.property('coverage')
    expect(clientJob.counts).to.include({ total: 1, proposed: 1 })

    const results = await manager.getJobResults(user, created.jobId, { page: '1', limit: '20' })
    expect(results).to.include({ jobId: created.jobId, total: 1, page: 1, limit: 20 })
    expect(results.results[0]).to.include({ itemId: item.id, status: 'proposed' })

    const proposalPage = await manager.listProposals(user, { libraryId: library.id })
    expect(proposalPage).to.have.property('proposals').with.length(1)
    const proposal = proposalPage.proposals[0]
    expect(proposal).to.include({ libraryId: library.id, releaseId: 'release-001', state: 'pending' })
    expect(proposal.fields[0]).to.include({ field: 'title', currentValue: 'Local Title', proposedValue: 'Remote Title' })

    const unauthorizedUser = await Database.userModel.create({
      username: `refresh-user-${uuidv4()}`,
      type: 'user',
      isActive: true,
      permissions: { accessAllLibraries: true, accessAllTags: true, accessExplicitContent: true }
    })
    let authorizationError
    try {
      await manager.getJob(unauthorizedUser, created.jobId)
    } catch (error) {
      authorizationError = error
    }
    expect(authorizationError).to.be.instanceOf(RefreshError)
    expect(authorizationError.status).to.equal(404)

    expect(user.isActive).to.equal(true)
    expect(user.isAdminOrUp).to.equal(true)
    expect(user.canUpdate).to.equal(true)
    let injectedValueError
    try {
      await manager.submitDecisions(user, [{
        proposalId: proposal.id,
        version: proposal.version,
        action: 'replace_selected',
        fields: ['title'],
        value: 'Client-controlled metadata'
      }], 'refresh-decision-injection')
    } catch (error) {
      injectedValueError = error
    }
    expect(injectedValueError).to.be.instanceOf(RefreshError)
    expect(injectedValueError.status, injectedValueError.message).to.equal(400)

    await manager.submitDecisions(user, [{
      proposalId: proposal.id,
      version: proposal.version,
      action: 'keep_local',
      fields: ['title']
    }], 'refresh-keep-local')
    const keptProposal = await Database.models.refreshProposal.findByPk(proposal.id)
    expect(keptProposal.state).to.equal('dismissed')
    expect((await Database.bookModel.findByPk(item.mediaId)).title).to.equal('Local Title')

    await (await Database.libraryItemModel.findByPk(item.id)).destroy()
    expect(await Database.models.refreshProposal.findByPk(proposal.id)).to.equal(null)
    expect(await Database.models.refreshBinding.findOne({ where: { targetId: item.id } })).to.equal(null)
    expect(await Database.models.refreshWork.count({ where: { targetId: item.id } })).to.equal(0)
    expect(await Database.models.refreshResourcePart.count({ where: { sourceId: 'release-001' } })).to.equal(0)
  })

  it('returns report-only schedules and rejects unsupported profile propagation', async () => {
    const initial = await manager.getSchedule(user, library.id)
    expect(initial).to.include({ libraryId: library.id, enabled: false, reportOnly: true })

    const saved = await manager.saveSchedule(user, library.id, {
      enabled: false,
      parts: ['metadata'],
      budget: 50,
      reportOnly: true
    })
    expect(saved).to.include({ libraryId: library.id, enabled: false, reportOnly: true, budget: 50 })

    let unsupportedError
    try {
      await manager.saveSchedule(user, library.id, {
        enabled: false,
        parts: ['metadata'],
        budget: 50,
        reportOnly: true,
        includeLinkedProfiles: true
      })
    } catch (error) {
      unsupportedError = error
    }
    expect(unsupportedError).to.be.instanceOf(RefreshError)
    expect(unsupportedError.status).to.equal(400)
  })

  it('keeps refresh disabled unless operator storage, backup, and quota gates are all satisfied', () => {
    delete process.env.AUDIOBOOKDB_REFRESH_BACKUP_APPROVED
    expect(manager.getCapabilities()).to.include({ enabled: false, mode: 'disabled' })
    expect(manager.getCapabilities().reportOnlyByDefault).to.equal(true)

    process.env.AUDIOBOOKDB_REFRESH_BACKUP_APPROVED = 'true'
    expect(manager.getCapabilities()).to.include({ enabled: true, mode: 'durable' })
  })
})
