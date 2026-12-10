const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const BookScanner = require('../../../server/scanner/BookScanner')
const LibraryScan = require('../../../server/scanner/LibraryScan')

describe('BookScanner.rescanExistingBookLibraryItem', () => {
  /** @type {import('../../../server/models/Library')} */
  let library
  /** @type {import('../../../server/models/LibraryItem')} */
  let libraryItem
  /** @type {import('../../../server/models/Book')} */
  let book
  /** @type {LibraryScan} */
  let libraryScan

  const librarySettings = { audiobooksOnly: true }

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')

    library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    const libraryFolder = await Database.libraryFolderModel.create({ path: '/test', libraryId: library.id })
    book = await Database.bookModel.create({ title: 'Test Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [], coverPath: '/cover.jpg' })
    libraryItem = await Database.libraryItemModel.create({
      libraryFiles: [],
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    libraryItem.isMissing = true
    libraryItem.isFile = true
    // Stale associations: the rows exist in the database, but this scan's loaded book does not see them
    sinon.stub(libraryItem, 'getMedia').callsFake(async () => {
      book.authors = []
      book.series = []
      book.audioFiles = []
      book.coverPath = '/cover.jpg'
      return book
    })

    libraryScan = new LibraryScan()
    libraryScan.library = library
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  function scanData() {
    return {
      hasAudioFileChanges: false,
      audioLibraryFiles: [],
      imageLibraryFiles: [],
      imageLibraryFilesRemoved: [],
      imageLibraryFilesModified: [],
      ebookLibraryFiles: [],
      ebookLibraryFilesModified: [],
      libraryId: library.id
    }
  }

  it('does not throw when the bookSeries link already exists', async () => {
    const series = await Database.seriesModel.create({ name: 'Crescent City', libraryId: library.id })
    await Database.bookSeriesModel.create({ bookId: book.id, seriesId: series.id, sequence: '3' })
    sinon.stub(BookScanner, 'getBookMetadataFromScanData').resolves({
      title: 'Test Book',
      authors: [],
      series: [{ name: 'Crescent City', sequence: '3' }]
    })

    const result = await BookScanner.rescanExistingBookLibraryItem(libraryItem, scanData(), librarySettings, libraryScan)

    expect(result.wasUpdated).to.be.true
    const links = await Database.bookSeriesModel.findAll({ where: { bookId: book.id, seriesId: series.id } })
    expect(links).to.have.lengthOf(1)
  })

  it('reuses an existing series when create hits the name unique constraint', async () => {
    const series = await Database.seriesModel.create({ name: 'Crescent City', libraryId: library.id })
    sinon.stub(Database, 'getSeriesIdByName').resolves(null)
    sinon.stub(BookScanner, 'getBookMetadataFromScanData').resolves({
      title: 'Test Book',
      authors: [],
      series: [{ name: 'Crescent City', sequence: '3' }]
    })

    await BookScanner.rescanExistingBookLibraryItem(libraryItem, scanData(), librarySettings, libraryScan)

    const seriesRows = await Database.seriesModel.findAll({ where: { libraryId: library.id, name: 'Crescent City' } })
    expect(seriesRows).to.have.lengthOf(1)
    const links = await Database.bookSeriesModel.findAll({ where: { bookId: book.id, seriesId: series.id } })
    expect(links).to.have.lengthOf(1)
  })

  it('does not throw when the bookAuthor link already exists', async () => {
    const author = await Database.authorModel.create({ name: 'Sarah Maas', libraryId: library.id })
    await Database.bookAuthorModel.create({ bookId: book.id, authorId: author.id })
    sinon.stub(BookScanner, 'getBookMetadataFromScanData').resolves({
      title: 'Test Book',
      authors: ['Sarah Maas'],
      series: []
    })

    await BookScanner.rescanExistingBookLibraryItem(libraryItem, scanData(), librarySettings, libraryScan)

    const links = await Database.bookAuthorModel.findAll({ where: { bookId: book.id, authorId: author.id } })
    expect(links).to.have.lengthOf(1)
  })
})
const BookFinder = require('../../../server/finders/BookFinder')
const CoverManager = require('../../../server/managers/CoverManager')
const AudiobookDBError = require('../../../server/providers/AudiobookDBError')
const { LogLevel } = require('../../../server/utils/constants')
describe('BookScanner cover provider failures', () => {
  let findCoversStub
  let downloadStub
  let libraryScan

  beforeEach(() => {
    sinon.stub(Database, 'serverSettings').value({ scannerCoverProvider: 'audiobookdb' })
    findCoversStub = sinon.stub(BookFinder, 'findCovers')
    downloadStub = sinon.stub(CoverManager, 'downloadCoverFromUrlNew')
    libraryScan = { addLog: sinon.spy() }
  })

  afterEach(() => sinon.restore())
  ;['audiobookdb_key_required', 'audiobookdb_auth', 'audiobookdb_rate_limited', 'audiobookdb_unavailable'].forEach((code) => {
    it(`logs ${code} without aborting the scan or attempting a download`, async () => {
      const failure = new AudiobookDBError(code)
      findCoversStub.rejects(failure)
      const cover = await BookScanner.searchForCover('item1', '/books/item1', 'The Martian', 'Andy Weir', libraryScan)
      expect(cover).to.equal(null)
      sinon.assert.notCalled(downloadStub)
      sinon.assert.calledWithExactly(libraryScan.addLog, LogLevel.ERROR, `AudiobookDB cover search failed: ${code} | ${failure.message}`)
    })
  })

  it('still downloads and returns a cover supplied by the cover search', async () => {
    findCoversStub.resolves(['https://example.org/cover.jpg'])
    downloadStub.resolves({ cover: '/metadata/item1/cover.jpg' })
    const cover = await BookScanner.searchForCover('item1', '/books/item1', 'The Martian', 'Andy Weir', libraryScan)
    expect(cover).to.equal('/metadata/item1/cover.jpg')
    sinon.assert.calledWithExactly(downloadStub, 'https://example.org/cover.jpg', 'item1', '/books/item1')
  })

  it('does not hide unrelated scanner errors as provider misses', async () => {
    const failure = new Error('unexpected scanner failure')
    findCoversStub.rejects(failure)
    let caught
    try {
      await BookScanner.searchForCover('item1', '/books/item1', 'The Martian', 'Andy Weir', libraryScan)
    } catch (error) {
      caught = error
    }
    expect(caught).to.equal(failure)
  })
})
