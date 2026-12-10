const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const { v4: uuidv4 } = require('uuid')

const Database = require('../../../server/Database')
const Scanner = require('../../../server/scanner/Scanner')
const LibraryScanner = require('../../../server/scanner/LibraryScanner')
const TaskManager = require('../../../server/managers/TaskManager')
const SocketAuthority = require('../../../server/SocketAuthority')
const AudiobookDBError = require('../../../server/providers/AudiobookDBError')
const { AudiobookDBMatchManager } = require('../../../server/managers/AudiobookDBMatchManager')

describe('AudiobookDBMatchManager durable batches', () => {
  let manager
  let library
  let libraryFolder
  let user
  let previousTasks
  let previousScanning
  let previousCancelFlags
  let taskStarted

  const waitFor = async (condition, timeout = 2000) => {
    const startedAt = Date.now()
    while (Date.now() - startedAt < timeout) {
      if (await condition()) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error('Timed out waiting for condition')
  }

  const createBookItem = async (title) => {
    const book = await Database.bookModel.create({
      title,
      audioFiles: [],
      tags: [],
      narrators: [],
      genres: [],
      chapters: []
    })
    const item = await Database.libraryItemModel.create({
      path: `/test-lib/${title}`,
      isFile: false,
      libraryFiles: [],
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    return Database.libraryItemModel.getExpandedById(item.id)
  }

  const waitForJobRemoval = async (jobId) => {
    await waitFor(async () => {
      const [jobRow, checkpointRow] = await Promise.all([
        Database.audiobookDBMatchJobModel.findByPk(jobId),
        Database.audiobookDBMatchCheckpointModel.findByPk(jobId)
      ])
      return !jobRow && !checkpointRow && !manager._workerPromise && !manager._jobQueue.includes(jobId)
    })
  }

  beforeEach(async () => {
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    libraryFolder = await Database.libraryFolderModel.create({ path: '/test-lib', libraryId: library.id })
    user = await Database.userModel.create({
      username: `admin-${uuidv4()}`,
      type: 'admin',
      isActive: true,
      permissions: {
        accessAllLibraries: true,
        accessAllTags: true,
        accessExplicitContent: true
      }
    })

    previousTasks = [...TaskManager.tasks]
    TaskManager.tasks = []
    previousScanning = [...LibraryScanner.librariesScanning]
    previousCancelFlags = { ...LibraryScanner.cancelLibraryScan }
    LibraryScanner.librariesScanning = []
    LibraryScanner.cancelLibraryScan = {}

    taskStarted = sinon.stub(SocketAuthority, 'emitter')
    sinon.stub(Scanner, 'quickMatchLibraryItem')
    sinon.stub(require('../../../server/Logger'), 'error')
    manager = new AudiobookDBMatchManager()
  })

  afterEach(async () => {
    if (manager) {
      manager._clearWakeTimer()
      manager._releaseScanLock()
      manager._pausedJobId = null
      manager._jobQueue = []
      try {
        await waitFor(() => !manager._workerPromise, 500)
      } catch {
        // A test failure may leave an in-flight stub; restoring below still
        // prevents state from leaking into the next test.
      }
    }
    sinon.restore()
    TaskManager.tasks = previousTasks
    LibraryScanner.librariesScanning = previousScanning
    LibraryScanner.cancelLibraryScan = previousCancelFlags
    if (Database.sequelize) {
      await Database.sequelize.sync({ force: true })
      await Database.sequelize.close()
    }
  })

  it('retries the same pending item after a quota pause and counts only no-match results as unmatched', async () => {
    const firstItem = await createBookItem('First Book')
    const secondItem = await createBookItem('Second Book')
    await manager.init(null)

    const rateLimit = new AudiobookDBError('audiobookdb_rate_limited', 120)
    rateLimit.resumeAt = Date.now() + 750
    const calls = []
    Scanner.quickMatchLibraryItem.callsFake(async (apiRouterCtx, item, options) => {
      calls.push({ item, options })
      if (calls.length === 1) throw rateLimit
      if (item.id === firstItem.id) return { updated: true, libraryItem: {} }
      return { warning: 'No audiobookdb match found' }
    })

    const jobId = await manager.enqueue({
      userId: user.id,
      libraryIds: [library.id],
      itemIds: [firstItem.id, secondItem.id],
      options: { provider: 'audiobookdb', overrideDetails: true, overrideCover: false },
      title: 'Matching "Test Library"',
      kind: 'library'
    })
    expect(jobId).to.be.a('string')

    await waitFor(() => manager._pausedJobId === jobId)
    const pausedCheckpoint = await Database.audiobookDBMatchCheckpointModel.findByPk(jobId)
    expect(pausedCheckpoint.cursor).to.equal(0)
    expect(pausedCheckpoint.processed).to.equal(0)
    expect(Number(pausedCheckpoint.resumeAt)).to.equal(rateLimit.resumeAt)
    expect(LibraryScanner.librariesScanning).not.to.include(library.id)
    expect(LibraryScanner.cancelLibraryScan).not.to.have.property(library.id)
    const pausedTask = TaskManager.tasks.find((task) => task.id === jobId)
    expect(pausedTask.action).to.equal('audiobookdb-match')
    expect(pausedTask.data.audiobookdbMatchJob).to.equal(true)
    expect(pausedTask.data.pausedUntil).to.equal(rateLimit.resumeAt)
    expect(pausedTask.description).to.include('Paused until')
    expect(pausedTask.description).to.include('UTC')
    expect(calls.length).to.equal(1)

    await waitForJobRemoval(jobId)

    expect(calls.length).to.equal(3)
    expect(calls[0].item.id).to.equal(firstItem.id)
    expect(calls[1].item.id).to.equal(firstItem.id)
    expect(calls[2].item.id).to.equal(secondItem.id)
    expect(calls[0].options).to.deep.equal({ provider: 'audiobookdb', overrideDetails: true, overrideCover: false })
    expect(LibraryScanner.librariesScanning).not.to.include(library.id)
    expect(LibraryScanner.cancelLibraryScan).not.to.have.property(library.id)

    const finish = taskStarted.getCalls().find((call) => call.args[0] === 'task_finished' && call.args[1].id === jobId)
    expect(finish).not.to.equal(undefined)
    expect(finish.args[1].data.scanResults).to.deep.equal({ updated: 1, unmatched: 1, skipped: 0 })
    expect(finish.args[1].data.processed).to.equal(2)
    expect(finish.args[1].data.total).to.equal(2)
    expect(finish.args[1].data.pausedUntil).to.equal(null)
    expect(finish.args[1].isFinished).to.equal(true)
  })

  it('stops on an invalid API key and reports saved matches without treating the error as a miss', async () => {
    const items = [await createBookItem('First'), await createBookItem('Second'), await createBookItem('Third')]
    await manager.init(null)
    const error = new AudiobookDBError('audiobookdb_auth')
    Scanner.quickMatchLibraryItem.onFirstCall().resolves({ updated: true })
    Scanner.quickMatchLibraryItem.onSecondCall().rejects(error)
    const jobId = await manager.enqueue({
      userId: user.id,
      libraryIds: [library.id],
      itemIds: items.map((item) => item.id),
      options: { provider: 'audiobookdb' },
      title: 'Matching selected books',
      kind: 'selection'
    })
    await waitForJobRemoval(jobId)
    sinon.assert.calledTwice(Scanner.quickMatchLibraryItem)
    const task = taskStarted.getCalls().find((call) => call.args[0] === 'task_finished' && call.args[1].id === jobId).args[1]
    expect(task.isFailed).to.equal(true)
    expect(task.error).to.equal(error.message)
    expect(task.data.scanResults).to.deep.equal({ updated: 1, unmatched: 0, skipped: 0 })
    expect(task.data.processed).to.equal(1)
  })

  it('loads a future resumeAt at startup, resumes without replaying checkpointed items, and creates the task with the job id', async () => {
    const firstItem = await createBookItem('Already Matched Book')
    const secondItem = await createBookItem('Waiting Book')
    const jobId = uuidv4()
    const resumeAt = Date.now() + 1000
    const options = { provider: 'audiobookdb', overrideDetails: true, overrideCover: true }

    await Database.audiobookDBMatchJobModel.create({
      id: jobId,
      userId: user.id,
      kind: 'library',
      title: 'Matching "Test Library"',
      libraryIds: [library.id],
      itemIds: [firstItem.id, secondItem.id],
      options
    })
    await Database.audiobookDBMatchCheckpointModel.create({
      jobId,
      cursor: 1,
      processed: 1,
      total: 2,
      updated: 1,
      unmatched: 0,
      skipped: 0,
      resumeAt
    })

    Scanner.quickMatchLibraryItem.resolves({ updated: true, libraryItem: {} })
    await manager.init(null)

    const resumedTask = TaskManager.tasks.find((task) => task.id === jobId)
    expect(resumedTask).not.to.equal(undefined)
    expect(resumedTask.action).to.equal('audiobookdb-match')
    expect(resumedTask.data.audiobookdbMatchJob).to.equal(true)
    expect(resumedTask.data.pausedUntil).to.equal(resumeAt)
    expect(resumedTask.data.processed).to.equal(1)
    expect(resumedTask.data.total).to.equal(2)
    expect(resumedTask.description).to.include('Paused until')

    await waitFor(() => manager._pausedJobId === jobId)
    expect(Scanner.quickMatchLibraryItem.called).to.equal(false)
    expect(LibraryScanner.librariesScanning).not.to.include(library.id)

    await waitForJobRemoval(jobId)

    expect(Scanner.quickMatchLibraryItem.callCount).to.equal(1)
    expect(Scanner.quickMatchLibraryItem.firstCall.args[1].id).to.equal(secondItem.id)
    expect(Scanner.quickMatchLibraryItem.firstCall.args[1].id).not.to.equal(firstItem.id)

    const finish = taskStarted.getCalls().find((call) => call.args[0] === 'task_finished' && call.args[1].id === jobId)
    expect(finish).not.to.equal(undefined)
    expect(finish.args[1].data.scanResults).to.deep.equal({ updated: 2, unmatched: 0, skipped: 0 })
    expect(finish.args[1].data.processed).to.equal(2)
    expect(finish.args[1].data.pausedUntil).to.equal(null)
  })

  it('stops after the in-flight item, keeps the durable job, and leaves the task running for a restart', async () => {
    const firstItem = await createBookItem('In Flight Book')
    const secondItem = await createBookItem('Not Started Book')
    await manager.init(null)

    let finishItem
    const itemInFlight = new Promise((resolve) => {
      finishItem = resolve
    })
    Scanner.quickMatchLibraryItem.onFirstCall().returns(itemInFlight)

    const jobId = await manager.enqueue({
      userId: user.id,
      libraryIds: [library.id],
      itemIds: [firstItem.id, secondItem.id],
      options: { provider: 'audiobookdb', overrideDetails: true, overrideCover: false },
      title: 'Matching "Test Library"',
      kind: 'library'
    })

    await waitFor(() => manager._workerPromise && Scanner.quickMatchLibraryItem.callCount === 1)
    const stopping = manager.stop()
    expect(manager._stopping).to.equal(true)

    finishItem({ updated: true, libraryItem: {} })
    await stopping

    expect(Scanner.quickMatchLibraryItem.callCount).to.equal(1)
    expect(manager._wakeTimer).to.equal(null)
    expect(LibraryScanner.librariesScanning).not.to.include(library.id)
    expect(await Database.audiobookDBMatchJobModel.findByPk(jobId)).not.to.equal(null)
    const checkpoint = await Database.audiobookDBMatchCheckpointModel.findByPk(jobId)
    expect(checkpoint.cursor).to.equal(1)
    expect(checkpoint.processed).to.equal(1)
    expect(checkpoint.updated).to.equal(1)

    const task = TaskManager.tasks.find((entry) => entry.id === jobId)
    expect(task).not.to.equal(undefined)
    expect(task.isFinished).to.equal(false)
    expect(task.isFailed).to.equal(false)
    expect(task.data.processed).to.equal(1)
    expect(task.data.scanResults.updated).to.equal(1)
  })

  it('cancels a paused durable job, removes its rows, clears the timer, and finishes its task', async () => {
    const firstItem = await createBookItem('Paused Book')
    const secondItem = await createBookItem('Never Reached Book')
    await manager.init(null)

    const rateLimit = new AudiobookDBError('audiobookdb_rate_limited', 600)
    rateLimit.resumeAt = Date.now() + 60000
    Scanner.quickMatchLibraryItem.rejects(rateLimit)

    const jobId = await manager.enqueue({
      userId: user.id,
      libraryIds: [library.id],
      itemIds: [firstItem.id, secondItem.id],
      options: { provider: 'audiobookdb', overrideDetails: true, overrideCover: false },
      title: 'Matching selected books',
      kind: 'selection'
    })

    await waitFor(() => manager._pausedJobId === jobId)
    expect(Scanner.quickMatchLibraryItem.callCount).to.equal(1)

    const canceled = await manager.cancel(jobId)
    expect(canceled).to.equal(true)
    expect(manager._pausedJobId).to.equal(null)
    expect(manager._wakeTimer).to.equal(null)
    expect(await Database.audiobookDBMatchJobModel.findByPk(jobId)).to.equal(null)
    expect(await Database.audiobookDBMatchCheckpointModel.findByPk(jobId)).to.equal(null)
    expect(TaskManager.tasks.some((task) => task.id === jobId)).to.equal(false)
    expect(LibraryScanner.librariesScanning).not.to.include(library.id)
    expect(LibraryScanner.cancelLibraryScan).not.to.have.property(library.id)

    const finish = taskStarted.getCalls().find((call) => call.args[0] === 'task_finished' && call.args[1].id === jobId)
    expect(finish).not.to.equal(undefined)
    expect(finish.args[1].isFinished).to.equal(true)
    expect(finish.args[1].data.pausedUntil).to.equal(null)
    expect(finish.args[1].description).to.equal('Task canceled by user')

    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(Scanner.quickMatchLibraryItem.callCount).to.equal(1)
    expect(await Database.audiobookDBMatchJobModel.findByPk(jobId)).to.equal(null)
  })
})
