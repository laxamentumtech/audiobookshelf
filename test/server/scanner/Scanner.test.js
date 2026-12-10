const os = require('os')
const Path = require('path')
const fs = require('fs')
const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Scanner = require('../../../server/scanner/Scanner')
const BookFinder = require('../../../server/finders/BookFinder')
const Logger = require('../../../server/Logger')

describe('Scanner quick match explicit flag', () => {
  let searchStub
  let libraryItem
  let previousServerSettings

  beforeEach(async () => {
    previousServerSettings = Database.serverSettings
    global.ServerSettings = {
      metadataFileFormat: 'json',
      storeMetadataWithItem: false,
      scannerPreferMatchedMetadata: false
    }
    Database.serverSettings = { scannerPreferMatchedMetadata: false }
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : str)
    global.MetadataPath = Path.join(os.tmpdir(), `abs-quickmatch-${Date.now()}`)
    await Database.buildModels()

    searchStub = sinon.stub(BookFinder, 'search')
    searchStub.resolves([])
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')

    const library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    const libraryFolder = await Database.libraryFolderModel.create({ path: '/test', libraryId: library.id })
    const book = await Database.bookModel.create({ title: 'Quick Match Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    const item = await Database.libraryItemModel.create({
      path: '/test/quick-match-book',
      isFile: false,
      libraryFiles: [],
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    libraryItem = await Database.libraryItemModel.getExpandedById(item.id)
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
    await Database.sequelize.close()
    Database.serverSettings = previousServerSettings
    if (global.MetadataPath) {
      await fs.promises.rm(global.MetadataPath, { recursive: true, force: true }).catch(() => {})
      delete global.MetadataPath
    }
  })

  // Runs the real update path: Scanner.quickMatchLibraryItem with a stubbed
  // BookFinder, asserting the stored result (payload semantics), not the
  // source.
  const quickMatch = () => Scanner.quickMatchLibraryItem(null, libraryItem, { provider: 'audiobookdb' })

  it('applies a deliberate explicit: false from the provider match', async () => {
    // The stored item is marked explicit; the provider's explicit: false
    // must override it to false (a payload guard that treated false as
    // absent would leave it true).
    await libraryItem.media.update({ explicit: true })

    searchStub.resolves([{ title: 'Quick Match Book', explicit: false }])
    const result = await Scanner.quickMatchLibraryItem(null, libraryItem, { provider: 'audiobookdb', overrideDetails: true })

    expect(result.updated).to.equal(true)
    const stored = await Database.bookModel.findByPk(libraryItem.media.id)
    expect(stored.explicit).to.equal(false)
  })

  for (const flag of ['explicit', 'abridged']) {
    it(`preserves stored ${flag} true without overwrite authorization`, async () => {
      await libraryItem.media.update({ [flag]: true })
      searchStub.resolves([{ title: 'Quick Match Book', [flag]: false }])
      const result = await quickMatch()
      const stored = await Database.bookModel.findByPk(libraryItem.media.id)
      expect(stored[flag]).to.equal(true)
      expect(result.updated).to.equal(false)
    })

    it(`fills unset ${flag} with deliberate false`, async () => {
      await libraryItem.media.update({ [flag]: null })
      searchStub.resolves([{ title: 'Quick Match Book', [flag]: false }])
      await quickMatch()
      const stored = await Database.bookModel.findByPk(libraryItem.media.id)
      expect(stored[flag]).to.equal(false)
    })

    it(`preserves scan-coerced ${flag} false fill behavior`, async () => {
      await libraryItem.media.update({ [flag]: false })
      searchStub.resolves([{ title: 'Quick Match Book', [flag]: true }])
      await quickMatch()
      const stored = await Database.bookModel.findByPk(libraryItem.media.id)
      expect(stored[flag]).to.equal(true)
    })
  }

  for (const { label, options, expectedTitle } of [
    { label: 'uses an edited quick-match title instead of a stale stored ASIN', options: { title: 'Replacement title' }, expectedTitle: 'Replacement title' },
    { label: 'preserves stored-ASIN identity when the title is unchanged', options: { title: 'Quick Match Book' }, expectedTitle: 'Stored identifier work' },
    { label: 'preserves deliberate explicit ASIN with an edited title', options: { title: 'Replacement title', asin: 'B00NEWASIN' }, expectedTitle: 'Deliberate identifier work' }
  ]) {
    it(label, async () => {
      searchStub.restore()
      await libraryItem.media.update({ asin: 'B00B5HZGUG' })
      const fixtures = {
        B00B5HZGUG: { id: 'stored-work', title: 'Stored identifier work', asin: 'B00B5HZGUG' },
        B00NEWASIN: { id: 'deliberate-work', title: 'Deliberate identifier work', asin: 'B00NEWASIN' }
      }
      sinon.stub(BookFinder.audiobookdb, 'search').callsFake(async (_title, _author, asin) => [fixtures[asin] || { id: 'replacement-work', title: 'Replacement title' }])
      await Scanner.quickMatchLibraryItem(null, libraryItem, { provider: 'audiobookdb', overrideDetails: true, ...options })
      const stored = await Database.bookModel.findByPk(libraryItem.media.id)
      expect(stored.title).to.equal(expectedTitle)
    })
  }

  it('fills a missing publication date without replacing a stored date unless overwrite is enabled', async () => {
    searchStub.resolves([{ title: 'Quick Match Book', publishedYear: '2013', publishedDate: '2013-03-22' }])
    await quickMatch()
    const stored = await Database.bookModel.findByPk(libraryItem.media.id)
    expect(stored.publishedDate).to.equal('2013-03-22')

    libraryItem = await Database.libraryItemModel.getExpandedById(libraryItem.id)
    searchStub.resolves([{ title: 'Quick Match Book', publishedYear: '2014', publishedDate: '2014-09-09' }])
    await quickMatch()
    await stored.reload()
    expect(stored.publishedDate).to.equal('2013-03-22')

    await Scanner.quickMatchLibraryItem(null, libraryItem, { provider: 'audiobookdb', overrideDetails: true })
    await stored.reload()
    expect(stored.publishedDate).to.equal('2014-09-09')
  })

  for (const dates of [
    { publishedYear: '2014', publishedDate: null },
    { publishedYear: null, publishedDate: '2014-09-09' }
  ]) {
    const storedField = dates.publishedYear ? 'year' : 'date'
    it(`does not pair the stored ${storedField} with a conflicting match in fill-only mode`, async () => {
      await libraryItem.media.update(dates)
      searchStub.resolves([{ title: 'Quick Match Book', publishedYear: '2013', publishedDate: '2013-03-22' }])
      await quickMatch()
      const stored = await Database.bookModel.findByPk(libraryItem.media.id)
      expect(stored).to.include(dates)
    })
  }

  it('applies explicit: true when the stored value is unset', async () => {
    searchStub.resolves([{ title: 'Quick Match Book', explicit: true }])
    const result = await quickMatch()

    expect(result.updated).to.equal(true)
    const stored = await Database.bookModel.findByPk(libraryItem.media.id)
    expect(!!stored.explicit).to.equal(true)
  })

  it('preserves the stored explicit value when the match omits it', async () => {
    // Absent/unknown (no explicit key) is not a signal: the existing value
    // is kept, no update is applied.
    await libraryItem.media.update({ explicit: true })

    searchStub.resolves([{ title: 'Quick Match Book' }])
    const result = await quickMatch()

    const stored = await Database.bookModel.findByPk(libraryItem.media.id)
    expect(!!stored.explicit).to.equal(true)
    expect(result.updated).to.equal(false)
  })

  it('preserves the stored explicit value when the match has an explicit null', async () => {
    // A null explicit (provider reported unknown) is not a signal: the
    // existing value is kept.
    await libraryItem.media.update({ explicit: false })

    searchStub.resolves([{ title: 'Quick Match Book', explicit: null }])
    const result = await quickMatch()

    const stored = await Database.bookModel.findByPk(libraryItem.media.id)
    expect(stored.explicit).to.equal(false)
    expect(result.updated).to.equal(false)
  })

  for (const { label, title = 'Andorra', subtitle = 'The Leah Chronicles', options = {}, fallback = false, selected } of [
    { label: 'applies a same-work candidate with the stored separate subtitle', selected: true },
    { label: 'applies a same-work candidate with an embedded title and redundant separate subtitle', title: 'Andorra: The Leah Chronicles', selected: true },
    { label: 'rejects a subtitle-bearing candidate for a bare stored title', subtitle: null, selected: false },
    { label: 'does not attach the stored subtitle to a user title override', title: 'Different stored title', options: { title: 'Andorra' }, selected: false },
    { label: 'retains the stored subtitle when relaxing only the author', title: 'andorra', fallback: 'andorra - the leah chronicles', selected: true },
    { label: 'does not attach the stored subtitle to a main-title fallback', title: 'andorra', fallback: 'andorra', selected: false }
  ]) {
    it(label, async () => {
      searchStub.restore()
      await libraryItem.media.update({ title, subtitle, description: 'Original description' })
      await libraryItem.media.updateAuthorsFromRequest(['Kate Reading'], libraryItem.libraryId)
      libraryItem = await Database.libraryItemModel.getExpandedById(libraryItem.id)
      sinon.stub(BookFinder.audiobookdb, 'search').callsFake(async (queryTitle, author) => {
        if (fallback && (author || queryTitle !== fallback)) return []
        return [{ id: 'andorra-work', title: 'Andorra', subtitle: 'The Leah Chronicles', description: 'Matched description' }]
      })

      const result = await Scanner.quickMatchLibraryItem(null, libraryItem, { provider: 'audiobookdb', overrideDetails: true, ...options })

      const stored = await Database.bookModel.findByPk(libraryItem.media.id)
      expect(stored.description).to.equal(selected ? 'Matched description' : 'Original description')
      if (selected) {
        expect(result.updated).to.equal(true)
        expect(stored.subtitle).to.equal('The Leah Chronicles')
      } else {
        expect(result.warning).to.equal('No audiobookdb match found')
        expect(result).not.to.have.property('updated')
      }
    })
  }

  it('does not apply an unrelated same-prefix book from the relaxed quick-match fallback', async () => {
    searchStub.restore()
    // Set the item's author through the real association: authorName is a
    // getter-only property on Book, so passing it to update() would throw.
    await libraryItem.media.update({ title: 'Andorra' })
    await libraryItem.media.updateAuthorsFromRequest(['Kate Reading'], libraryItem.libraryId)
    libraryItem = await Database.libraryItemModel.getExpandedById(libraryItem.id)

    const audiobookdbStub = sinon.stub(BookFinder.audiobookdb, 'search').callsFake(async (title, author) => {
      if (author) return []
      return [{ id: 'andorra-work-1', title: 'Andorra Sector', author: 'A. N. Other' }]
    })
    const result = await quickMatch()

    // The real BookFinder search runs: the strict query with the item's
    // author finds nothing, then the fallback reaches the no-author
    // main-title query, which returns only the 'Andorra Sector' decoy.
    // The strict title identity gate rejects it, so automatic matching
    // abstains instead of consuming the decoy.
    expect(result.warning).to.equal('No audiobookdb match found')
    expect(audiobookdbStub.getCalls().map((call) => call.args.slice(0, 2))).to.deep.equal([
      ['Andorra', 'Kate Reading'],
      ['andorra', '']
    ])
    const stored = await Database.bookModel.findByPk(libraryItem.media.id)
    expect(stored.title).to.equal('Andorra')
    // The early no-match return carries no updated flag.
    expect(result).not.to.have.property('updated')
  })

  it('does not apply a stored-ASIN fallback when exact resolution does not identify the release', async () => {
    // Runs the real Scanner.quickMatchLibraryItem and BookFinder.search with
    // only the provider's transport stubbed: the item's stored ASIN is an
    // explicit identifier, so a miss on the exact endpoint must yield no
    // match and never fall back to a title search.
    searchStub.restore()
    await libraryItem.media.update({ asin: 'B00XYZ1234' })
    libraryItem = await Database.libraryItemModel.getExpandedById(libraryItem.id)

    const requestStub = sinon.stub(BookFinder.audiobookdb, '_request')
    requestStub.resolves(null)

    const result = await quickMatch()

    expect(result.warning).to.equal('No audiobookdb match found')
    expect(result).not.to.have.property('updated')
    // Only the exact-ASIN endpoint was consulted; a title search never ran.
    const paths = requestStub.getCalls().map((c) => c.args[0])
    expect(paths).to.deep.equal(['/audiobooks/external/audible/B00XYZ1234'])
    expect(paths).to.not.include('/search')
    const stored = await Database.bookModel.findByPk(libraryItem.media.id)
    expect(stored.asin).to.equal('B00XYZ1234')
  })
})

describe('Scanner quick match series sequence', () => {
  let searchStub
  let libraryItem
  let previousServerSettings

  beforeEach(async () => {
    previousServerSettings = Database.serverSettings
    global.ServerSettings = {
      metadataFileFormat: 'json',
      storeMetadataWithItem: false,
      scannerPreferMatchedMetadata: false
    }
    Database.serverSettings = { scannerPreferMatchedMetadata: false }
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : str)
    global.MetadataPath = Path.join(os.tmpdir(), `abs-quickmatch-${Date.now()}`)
    await Database.buildModels()

    searchStub = sinon.stub(BookFinder, 'search')
    searchStub.resolves([])
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')

    const library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    const libraryFolder = await Database.libraryFolderModel.create({ path: '/test', libraryId: library.id })
    const book = await Database.bookModel.create({ title: 'Quick Match Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    const item = await Database.libraryItemModel.create({
      path: '/test/quick-match-book',
      isFile: false,
      libraryFiles: [],
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    libraryItem = await Database.libraryItemModel.getExpandedById(item.id)
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
    await Database.sequelize.close()
    Database.serverSettings = previousServerSettings
    if (global.MetadataPath) {
      await fs.promises.rm(global.MetadataPath, { recursive: true, force: true }).catch(() => {})
      delete global.MetadataPath
    }
  })

  // Runs the real update path with overrideDetails so the series
  // association block executes even when the book already has series.
  const quickMatch = (match) => {
    searchStub.resolves(Array.isArray(match) ? match : [match])
    return Scanner.quickMatchLibraryItem(null, libraryItem, { provider: 'audiobookdb', overrideDetails: true })
  }

  // Runs the real fill-only path: existing details are not overridden, so
  // only an empty series description may change.
  const quickMatchFillOnly = (match) => {
    searchStub.resolves(Array.isArray(match) ? match : [match])
    return Scanner.quickMatchLibraryItem(null, libraryItem, { provider: 'audiobookdb' })
  }

  const getStoredSeries = (seriesName) => Database.seriesModel.getByNameAndLibrary(seriesName, libraryItem.libraryId)

  const getStoredSequence = async (seriesName) => {
    const series = await getStoredSeries(seriesName)
    const bookSeries = await Database.bookSeriesModel.findOne({
      where: { seriesId: series.id, bookId: libraryItem.media.id }
    })
    return bookSeries ? bookSeries.sequence : undefined
  }

  const addStoredSeries = async (name, sequence, description = null) => {
    const series = await Database.seriesModel.create({
      name,
      nameIgnorePrefix: name,
      description,
      libraryId: libraryItem.libraryId
    })
    await Database.bookSeriesModel.create({
      seriesId: series.id,
      bookId: libraryItem.media.id,
      sequence
    })
    libraryItem = await Database.libraryItemModel.getExpandedById(libraryItem.id)
    return series
  }

  it('normalizes a provider-omitted sequence on an existing series without crashing (stored "0" -> null)', async () => {
    // The live batch crash: stored sequence '0' with an upstream position
    // that the provider mapper omits (sequence undefined). The old code
    // assigned undefined to the STRING column, which Sequelize renders as
    // `UPDATE bookSeries SET  WHERE id = ...` (SQLITE_ERROR near "WHERE").
    // Native canonical form for an absent sequence is null.
    await addStoredSeries('Coffin Hotel', '0')

    const result = await quickMatch({
      title: 'Quick Match Book',
      series: [{ series: 'Coffin Hotel' }]
    })

    expect(result.updated).to.equal(true)
    expect(await getStoredSequence('Coffin Hotel')).to.equal(null)
  })

  it('leaves a stored null sequence unchanged when the provider omits it', async () => {
    await addStoredSeries('Coffin Hotel', null)

    const result = await quickMatch({
      title: 'Quick Match Book',
      series: [{ series: 'Coffin Hotel' }]
    })

    expect(result.updated).to.equal(false)
    expect(await getStoredSequence('Coffin Hotel')).to.equal(null)
  })

  it('preserves the stored sequence when the provider supplies the same value', async () => {
    await addStoredSeries('Coffin Hotel', '2')

    const result = await quickMatch({
      title: 'Quick Match Book',
      series: [{ series: 'Coffin Hotel', sequence: '2' }]
    })

    expect(result.updated).to.equal(false)
    expect(await getStoredSequence('Coffin Hotel')).to.equal('2')
  })

  it('treats a numeric supplied sequence equal to the stored string as unchanged', async () => {
    // Adapters such as Audible/CustomProviderAdapter can yield numeric
    // sequences; the stored value is a string, so 1 must not rewrite '1'.
    await addStoredSeries('Coffin Hotel', '1')

    const result = await quickMatch({
      title: 'Quick Match Book',
      series: [{ series: 'Coffin Hotel', sequence: 1 }]
    })

    expect(result.updated).to.equal(false)
    expect(await getStoredSequence('Coffin Hotel')).to.equal('1')
  })

  it('applies a real sequence change from null to a supplied value', async () => {
    await addStoredSeries('Coffin Hotel', null)

    const result = await quickMatch({
      title: 'Quick Match Book',
      series: [{ series: 'Coffin Hotel', sequence: '3' }]
    })

    expect(result.updated).to.equal(true)
    expect(await getStoredSequence('Coffin Hotel')).to.equal('3')
  })

  it('preserves fractional sequences as strings', async () => {
    // Audible publishes fractional positions (e.g. "1.5"); the value must
    // stay a string through normalization and storage.
    await addStoredSeries('Coffin Hotel', '1.5')

    const result = await quickMatch({
      title: 'Quick Match Book',
      series: [{ series: 'Coffin Hotel', sequence: '2.5' }]
    })

    expect(result.updated).to.equal(true)
    const stored = await getStoredSequence('Coffin Hotel')
    expect(stored).to.equal('2.5')
    expect(typeof stored).to.equal('string')
  })

  it('creates a new series membership with a null sequence when the provider omits it', async () => {
    const result = await quickMatch({
      title: 'Quick Match Book',
      series: [{ series: 'New Series' }]
    })

    expect(result.updated).to.equal(true)
    expect(await getStoredSequence('New Series')).to.equal(null)
  })

  it('fills a whitespace-only description on an already-associated series without changing membership or sequence', async () => {
    await addStoredSeries('Coffin Hotel', '2', '\t\n')

    const result = await quickMatchFillOnly({
      title: 'Quick Match Book',
      series: [
        {
          series: 'Coffin Hotel',
          sequence: '9',
          audiobookDBSeriesId: 'CffinHte4444',
          description: 'A hotel for the dead.'
        }
      ]
    })

    expect(result.updated).to.equal(true)
    const series = await getStoredSeries('Coffin Hotel')
    expect(series.description).to.equal('A hotel for the dead.')
    expect(await getStoredSequence('Coffin Hotel')).to.equal('2')
    const identity = await Database.audiobookDBSeriesIdentityModel.findByPk(series.id)
    expect(identity.audiobookDBSeriesId).to.equal('CffinHte4444')
  })

  it('preserves a manual description and the stored sequence', async () => {
    await addStoredSeries('Coffin Hotel', '2', 'My own summary.')

    const result = await quickMatchFillOnly({
      title: 'Quick Match Book',
      series: [
        {
          series: 'Coffin Hotel',
          sequence: '9',
          audiobookDBSeriesId: 'CffinHte4444',
          description: 'Provider summary.'
        }
      ]
    })

    expect(result.updated).to.equal(false)
    const series = await getStoredSeries('Coffin Hotel')
    expect(series.description).to.equal('My own summary.')
    expect(await getStoredSequence('Coffin Hotel')).to.equal('2')
  })

  it('does not adopt an identity without a description or fill from an unidentified series', async () => {
    const series = await addStoredSeries('Coffin Hotel', '2')
    const match = { title: 'Quick Match Book' }
    const candidate = { series: 'Coffin Hotel', sequence: '2' }

    expect((await quickMatchFillOnly({ ...match, series: [{ ...candidate, audiobookDBSeriesId: 'CffinHte4444' }] })).updated).to.equal(false)
    expect((await quickMatchFillOnly({ ...match, series: [{ ...candidate, description: 'Unidentified description.' }] })).updated).to.equal(false)
    expect((await series.reload()).description).to.equal(null)
    expect(await Database.audiobookDBSeriesIdentityModel.findByPk(series.id)).to.equal(null)
  })

  it('does not fill series descriptions from another provider', async () => {
    await addStoredSeries('Coffin Hotel', '2')
    searchStub.resolves([
      {
        title: 'Quick Match Book',
        series: [
          {
            series: 'Coffin Hotel',
            sequence: '2',
            audiobookDBSeriesId: 'CffinHte4444',
            description: 'Wrong provider.'
          }
        ]
      }
    ])

    const result = await Scanner.quickMatchLibraryItem(null, libraryItem, { provider: 'google', overrideDetails: true })

    expect(result.updated).to.equal(false)
    const series = await getStoredSeries('Coffin Hotel')
    expect(series.description).to.equal(null)
    const identity = await Database.audiobookDBSeriesIdentityModel.findByPk(series.id)
    expect(identity).to.equal(null)
  })

  it('does not fill an empty description from a conflicting series identity', async () => {
    const stored = await addStoredSeries('Coffin Hotel', '2')
    await Database.audiobookDBSeriesIdentityModel.create({
      seriesId: stored.id,
      audiobookDBSeriesId: 'CffinHte4444'
    })

    const result = await quickMatchFillOnly({
      title: 'Quick Match Book',
      series: [
        {
          series: 'Coffin Hotel',
          sequence: '2',
          audiobookDBSeriesId: 'CffinHte7444',
          description: 'Another hotel.'
        }
      ]
    })

    expect(result.updated).to.equal(false)
    const series = await getStoredSeries('Coffin Hotel')
    expect(series.description).to.equal(null)
    const identity = await Database.audiobookDBSeriesIdentityModel.findByPk(series.id)
    expect(identity.audiobookDBSeriesId).to.equal('CffinHte4444')
  })
})
describe('Scanner.quickMatchBookBuildUpdatePayload', () => {
  /** @type {import('../../../server/models/Library')} */
  let library
  /** @type {import('../../../server/models/LibraryItem')} */
  let libraryItem
  /** @type {import('../../../server/models/Book')} */
  let book

  const apiRouterCtx = {
    checkRemoveAuthorsWithNoBooks: sinon.stub().resolves(),
    checkRemoveEmptySeries: sinon.stub().resolves()
  }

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
    book = await Database.bookModel.create({ title: 'Test Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    libraryItem = await Database.libraryItemModel.create({
      libraryFiles: [],
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    libraryItem.media = book
    // Stale in-memory associations: DB may already have links from a concurrent quick match
    book.authors = []
    book.series = []
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  it('does not throw when bookSeries link already exists from a concurrent quick match', async () => {
    const series = await Database.seriesModel.create({ name: 'Crescent City', libraryId: library.id })
    await Database.bookSeriesModel.create({ bookId: book.id, seriesId: series.id, sequence: '3' })

    const result = await Scanner.quickMatchBookBuildUpdatePayload(
      apiRouterCtx,
      libraryItem,
      {
        series: [{ series: 'Crescent City', sequence: '3' }]
      },
      {}
    )

    expect(result.hasSeriesUpdates).to.be.true
    expect(libraryItem.media.series).to.have.lengthOf(1)
    expect(libraryItem.media.series[0].id).to.equal(series.id)
    expect(libraryItem.media.series[0].bookSeries).to.exist
    expect(libraryItem.media.series[0].bookSeries.sequence).to.equal('3')

    const links = await Database.bookSeriesModel.findAll({ where: { bookId: book.id, seriesId: series.id } })
    expect(links).to.have.lengthOf(1)
  })

  it('reuses an existing series when create hits the name unique constraint', async () => {
    const series = await Database.seriesModel.create({ name: 'Crescent City', libraryId: library.id })
    sinon.stub(Database.seriesModel, 'getByNameAndLibrary').resolves(null)

    const result = await Scanner.quickMatchBookBuildUpdatePayload(
      apiRouterCtx,
      libraryItem,
      {
        series: [{ series: 'Crescent City', sequence: '3' }]
      },
      {}
    )

    expect(result.hasSeriesUpdates).to.be.true
    expect(libraryItem.media.series).to.have.lengthOf(1)
    expect(libraryItem.media.series[0].id).to.equal(series.id)

    const seriesRows = await Database.seriesModel.findAll({ where: { libraryId: library.id, name: 'Crescent City' } })
    expect(seriesRows).to.have.lengthOf(1)
    const links = await Database.bookSeriesModel.findAll({ where: { bookId: book.id, seriesId: series.id } })
    expect(links).to.have.lengthOf(1)
  })

  it('does not throw when bookAuthor link already exists from a concurrent quick match', async () => {
    const author = await Database.authorModel.create({ name: 'Sarah Maas', libraryId: library.id })
    await Database.bookAuthorModel.create({ bookId: book.id, authorId: author.id })

    const result = await Scanner.quickMatchBookBuildUpdatePayload(
      apiRouterCtx,
      libraryItem,
      {
        author: ['Sarah Maas']
      },
      {}
    )

    expect(result.hasAuthorUpdates).to.be.true
    expect(libraryItem.media.authors).to.have.lengthOf(1)
    expect(libraryItem.media.authors[0].id).to.equal(author.id)

    const links = await Database.bookAuthorModel.findAll({ where: { bookId: book.id, authorId: author.id } })
    expect(links).to.have.lengthOf(1)
  })
})
