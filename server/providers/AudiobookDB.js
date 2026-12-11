const axios = require('axios').default
const { marked } = require('marked')
const { DomUtils, parseDocument } = require('htmlparser2')
const packageJson = require('../../package.json')
const Logger = require('../Logger')
const AudiobookDBError = require('./AudiobookDBError')
const { isValidASIN, timestampToSeconds, levenshteinSimilarity } = require('../utils/index')

/**
 * Serial slot-based request queue.
 *
 * Requests start at most one at a time and at least `interval` milliseconds
 * apart. A slot is consumed when a request actually runs, never when it is
 * enqueued, and an entry whose deadline has passed settles null at the front
 * of the queue without running and without spending an interval tick. p-throttle's
 * strict mode pre-reserves a future slot for every call at enqueue time and
 * never releases the reservations of calls that expired meanwhile, so a
 * concurrent overload left permanent future reservations behind that starved
 * fresh work queued after them; this queue recovers that bounded case without
 * a shared abort path (p-throttle's `abort()` rejects every queued caller on
 * the singleton, not just the expired one).
 *
 * @param {number} interval - minimum milliseconds between request starts
 * @returns {function(fn: Function, deadline?: number): Promise<*>}
 */
function createSpacedQueue(interval) {
  const queue = []
  let nextSlotTime = 0
  let running = false
  let timer = null

  const schedule = (delay) => {
    clearTimeout(timer)
    timer = setTimeout(pump, Math.max(0, delay))
  }

  function pump() {
    timer = null
    if (running) return
    const now = Date.now()
    while (queue.length) {
      const entry = queue[0]
      if (entry.deadline != null && now >= entry.deadline) {
        // Expired before its slot was acquired: settle null without
        // consuming the slot, so fresh work behind it is not starved.
        queue.shift()
        entry.resolve(null)
        continue
      }
      if (now < nextSlotTime) break
      queue.shift()
      nextSlotTime = now + interval
      running = true
      let result
      try {
        result = entry.fn()
      } catch (error) {
        running = false
        entry.reject(error)
        break
      }
      if (result && typeof result.then === 'function') {
        result.then(
          (value) => finish(entry.resolve, value),
          (error) => finish(entry.reject, error)
        )
      } else {
        running = false
        entry.resolve(result)
      }
      break
    }
    if (queue.length && !running) schedule(nextSlotTime - Date.now())
  }

  function finish(settle, value) {
    running = false
    settle(value)
    if (queue.length) {
      if (Date.now() >= nextSlotTime) pump()
      else schedule(nextSlotTime - Date.now())
    }
  }

  return function (fn, deadline) {
    return new Promise((resolve, reject) => {
      queue.push({ fn, deadline, resolve, reject })
      if (!running) pump()
    })
  }
}

/**
 * Native AudiobookDB provider.
 *
 * One candidate per AudiobookDB release (recording). Book-scoped fields
 * (title, description, authors, genres, tags, series, cover) come from the
 * book; release-scoped fields (narrator, publisher, publication date, language,
 * duration, ASIN, ISBN, cover) come from the release summary ref returned by
 * book detail / external lookup; no per-release detail request is made. An
 * explicitly supplied ASIN resolves only its matchedReleaseId; a miss
 * returns no candidates. ASIN-shaped title text is only an opportunistic
 * probe, and a miss falls through to the normal title (+author) search.
 *
 * API: https://audiobookdb.org/api - an account API key is required via
 * the server-side AUDIOBOOKDB_API_KEY environment variable.
 */
class AudiobookDB {
  #responseTimeout = 10000

  // Bounded, sequential fanout: cap hydrated books per search to conserve quota.
  #maxBooksPerSearch = 5

  // Relations hydrated per search hit: release external items carry each
  // recording's Audible ASIN and other release-scoped identifiers.
  #hydrationInclude = 'releasesExternal,people,series,genres,tags,externalItems,images'

  constructor() {
    this.baseUrl = 'https://audiobookdb.org/api'
    // Keep requests sequential and conservatively spaced (one request at a
    // time, 300ms between request starts).
    this.limiter = createSpacedQueue(300)
    this.cooldownUntil = 0
    this.quotaObservation = null
  }

  get userAgentString() {
    return `audiobookshelf/${packageJson.version} (https://audiobookshelf.org)`
  }

  _recordQuotaHeaders(headers) {
    if (!headers || typeof headers !== 'object') return
    const remaining = Number(headers['x-ratelimit-remaining'] ?? headers['ratelimit-remaining'])
    const budget = Number(headers['x-ratelimit-budget'])
    const rawReset = headers['ratelimit-reset'] ?? headers['x-ratelimit-reset']
    let resetAt = Number(rawReset)
    if (Number.isFinite(resetAt) && resetAt > 0 && resetAt < 1000000000000) resetAt *= 1000
    if (!Number.isFinite(resetAt) || resetAt <= 0) resetAt = null
    if (!Number.isFinite(remaining) && !Number.isFinite(budget) && resetAt === null) return
    this.quotaObservation = {
      ...(Number.isFinite(remaining) ? { remaining } : {}),
      ...(Number.isFinite(budget) ? { budget } : {}),
      ...(typeof headers['x-ratelimit-period'] === 'string' ? { period: headers['x-ratelimit-period'] } : {}),
      resetAt,
      observedAt: Date.now()
    }
  }

  get apiKey() {
    return process.env.AUDIOBOOKDB_API_KEY?.trim() || ''
  }

  /**
   * Make a rate-limited request to the AudiobookDB API.
   *
   * The deadline bounds the whole call, including time spent waiting for a
   * limiter slot: at slot acquisition the remaining time is checked, so a
   * call that reaches its slot past the deadline never issues a request.
   *
   * Limiter contract (slot-based queue below): a slot is acquired by the
   * call about to run, so an expired queue entry settles null at the front
   * of the queue without running and without spending an interval tick —
   * fresh work behind it can proceed normally. Because the slot belongs to
   * the caller from acquisition, a deadline failure (transport error caused
   * by the per-call AbortController, or the deadline timer winning the
   * race) settles null without touching any other queued call. Resolving
   * null without logging an API error keeps a budget exhaustion
   * distinguishable from a server failure.
   *
   * @param {string} path
   * @param {string} method
   * @param {Object|null} body
   * @param {number} deadline - absolute Date.now() millisecond deadline
   * @param {boolean} [expectedMiss404] - a 404 is a normal identifier miss
   *   (debug-logged) rather than a transport/quota/server failure
   * @returns {Promise<Object|null>}
   */
  async _request(path, method = 'GET', body = null, deadline, expectedMiss404 = false) {
    const apiKey = this.apiKey
    if (!apiKey || apiKey === 'anonymous') throw new AudiobookDBError('audiobookdb_key_required')
    if (!deadline || isNaN(deadline)) deadline = Date.now() + this.#responseTimeout
    const config = {
      method,
      url: `${this.baseUrl}${path}`,
      beforeRedirect: (options) => {
        if (new URL(options.href).origin !== new URL(this.baseUrl).origin) throw new Error('Unexpected AudiobookDB redirect origin')
      },
      headers: {
        'User-Agent': this.userAgentString,
        'X-API-Key': apiKey
      }
    }
    if (method === 'POST') {
      config.data = body
      config.headers['Content-Type'] = 'application/json'
    }
    const controller = new AbortController()
    let deadlineFired = false
    const request = this.limiter(() => {
      const cooldownRemaining = this.cooldownUntil - Date.now()
      if (cooldownRemaining > 0) {
        throw new AudiobookDBError('audiobookdb_rate_limited', Math.ceil(cooldownRemaining / 1000), this.cooldownUntil)
      }
      // Slot acquisition re-checks the deadline: an expired call must
      // never issue a request.
      const remaining = deadline - Date.now()
      if (remaining <= 0) return Promise.resolve(null)
      return axios({ ...config, timeout: remaining, signal: controller.signal })
        .then((res) => {
          this._recordQuotaHeaders(res.headers)
          return res.data
        })
        .catch((error) => {
          if (error?.response?.headers) this._recordQuotaHeaders(error.response.headers)
          if (deadlineFired) return null
          // A missing exact identifier or a book removed after search is
          // a normal candidate miss, not a provider outage.
          if (expectedMiss404 && error?.response?.status === 404) {
            Logger.debug(`[AudiobookDB] ${method} ${path} not found (expected identifier miss)`)
            return null
          }
          const providerError = AudiobookDBError.fromResponse(error.response)
          if (providerError.code === 'audiobookdb_rate_limited') {
            this.cooldownUntil = Math.max(this.cooldownUntil, providerError.resumeAt || Date.now() + 60000)
          }
          Logger.error(`[AudiobookDB] request failed: ${providerError.code}`)
          throw providerError
        })
    }, deadline)
    // The limiter slot may not be reached until the deadline passes; the
    // timer guarantees this promise settles by the deadline either way.
    // When it fires it aborts the in-flight axios work (already started, so
    // the slot is the caller's) so it cannot outlive the deadline and cannot
    // be reported as a server failure.
    let timer
    const deadlineTimer = new Promise((resolve) => {
      timer = setTimeout(() => {
        deadlineFired = true
        controller.abort('deadline-expired')
        resolve(null)
      }, Math.max(0, deadline - Date.now()))
    })
    try {
      return await Promise.race([request, deadlineTimer])
    } finally {
      clearTimeout(timer)
      if (!deadlineFired) controller.abort('request-settled')
    }
  }

  async getRefreshReleaseById(releaseId, deadline = Date.now() + this.#responseTimeout) {
    if (!AudiobookDB.isValidReleaseId(releaseId)) return null
    return this._request(`/releases/${encodeURIComponent(releaseId)}`, 'GET', null, deadline, true)
  }

  async getRefreshBookById(bookId, deadline = Date.now() + this.#responseTimeout) {
    if (!AudiobookDB.isValidReleaseId(bookId)) return null
    return this._request(`/books/${encodeURIComponent(bookId)}?include=${this.#hydrationInclude}`, 'GET', null, deadline, true)
  }

  async getRefreshReleaseAndParentBookById(releaseId, deadline = Date.now() + this.#responseTimeout) {
    if (!AudiobookDB.isValidReleaseId(releaseId)) return null
    const release = await this.getRefreshReleaseById(releaseId, deadline)
    if (!release || release.id !== releaseId) return { release, book: null }
    const parentBookId = release?.book?.id || release?.bookId || release?.parentBook?.id
    if (!AudiobookDB.isValidReleaseId(parentBookId)) return { release, book: null }
    const book = await this.getRefreshBookById(parentBookId, deadline)
    return { release, book }
  }

  async getRefreshQuota(deadline = Date.now() + this.#responseTimeout) {
    return this._request('/auth/quota', 'GET', null, deadline, false)
  }

  static isValidPersonId(id) {
    return typeof id === 'string' && /^[346789ABCDEFGHJKLMNPQRTUVWXYabcdefghijkmnpqrtwxyz]{12}$/.test(id)
  }

  static isValidReleaseId(id) {
    return AudiobookDB.isValidPersonId(id)
  }

  #authorProfile(person, image) {
    let imageUrl
    try {
      const base = new URL(image?.url)
      if (base.origin === 'https://cdn.audiobookdb.org' && !base.username && !base.password) {
        base.pathname = `${base.pathname.replace(/\/$/, '')}/large.jpg`
        imageUrl = base.href
      }
    } catch {
      // A missing or invalid portrait does not prevent a biography match.
    }
    const description = typeof person.description === 'string' ? DomUtils.innerText(parseDocument(marked.parse(person.description)).children).trim() : undefined
    let asin
    for (const item of person.external || []) {
      if (item?.category?.title !== 'Audible' || typeof item.itemId !== 'string') continue
      const candidate = item.itemId.trim().toUpperCase()
      if (!isValidASIN(candidate)) continue
      if (asin && asin !== candidate) {
        asin = undefined
        break
      }
      asin = candidate
    }
    return { personId: person.id, description, image: imageUrl, ...(asin ? { asin } : {}) }
  }

  async findAuthorById(id, deadline = Date.now() + this.#responseTimeout) {
    if (!AudiobookDB.isValidPersonId(id)) return null
    const person = await this._request(`/people/${encodeURIComponent(id)}?include=images,roles,external`, 'GET', null, deadline, true)
    if (!person && Date.now() >= deadline) throw new AudiobookDBError('audiobookdb_unavailable')
    if (!AudiobookDB.isValidPersonId(person?.id) || person.isHidden || !person.roles?.some((credit) => credit.role?.name === 'Author')) return null
    return this.#authorProfile(person, person.images?.[0])
  }

  async findAuthorByName(name, includeAsin = false) {
    const take = 50
    const deadline = Date.now() + this.#responseTimeout
    const params = new URLSearchParams({ role: 'Author', q: name, take: String(take) })
    const people = await this._request(`/people?${params}`, 'GET', null, deadline)
    if (!Array.isArray(people)) throw new AudiobookDBError('audiobookdb_unavailable')
    const wanted = name.normalize().toLowerCase()
    const exact = people.filter((person) => AudiobookDB.isValidPersonId(person?.id) && !person.isHidden && person.name?.normalize().toLowerCase() === wanted)
    // A full page cannot establish uniqueness without reading the remaining pages.
    if (exact.length > 1 || people.length >= take) return { ambiguous: true }
    if (!exact.length) return null
    // Only person detail carries external identifiers.
    return includeAsin ? this.findAuthorById(exact[0].id, deadline) : this.#authorProfile(exact[0], exact[0].image)
  }

  /**
   * Convert a duration string (HH:MM:SS / MM:SS) to whole minutes. The API
   * only emits HH:MM:SS; MM:SS is tolerated for robustness.
   *
   * @param {string|undefined} duration
   * @returns {number|undefined}
   */
  parseDurationToMinutes(duration) {
    if (typeof duration !== 'string' || !duration.trim()) return undefined
    const seconds = timestampToSeconds(duration)
    if (seconds == null) return undefined
    return Math.round(seconds / 60)
  }

  /**
   * AudiobookDB image URLs are storage keys that 404 bare; a derivative
   * name must be appended. `detail.jpg` (1200px) is the largest documented
   * derivative (small 192, medium 384, large 768), so it is the fallback
   * when an image carries no usable full-resolution `sourceUrl`.
   *
   * @param {string|undefined} url
   * @returns {string|undefined}
   */
  buildCoverUrl(url) {
    if (!url || typeof url !== 'string') return undefined
    if (/\.(jpg|jpeg|png|webp)(\?.*)?$/i.test(url)) return url
    return `${url}/detail.jpg`
  }

  /**
   * Audiobookshelf stores a downloaded cover verbatim, so the
   * full-resolution `sourceUrl` original is preferred over any CDN
   * derivative; a non-absolute sourceUrl is not fetchable and is ignored.
   *
   * @param {Object|undefined} image - AudiobookDB image object
   * @returns {string|undefined}
   */
  #imageCover(image) {
    if (!image || typeof image !== 'object') return undefined
    const sourceUrl = image.sourceUrl
    if (typeof sourceUrl === 'string' && /^https?:\/\//i.test(sourceUrl)) return sourceUrl
    return this.buildCoverUrl(image.url)
  }

  /**
   * Comma-join names of people with a given role.
   *
   * @param {Array|undefined} people
   * @param {string} role
   * @returns {string|undefined}
   */
  #peopleNames(people, role) {
    const names = (Array.isArray(people) ? people : [])
      .filter((p) => p?.role?.name === role && p?.person?.name)
      .map((p) => p.person.name)
    return names.length ? names.join(', ') : undefined
  }

  /**
   * Map AudiobookDB book series entries to {series, sequence} objects.
   * Sequence, AudiobookDB identity and plain-text description are included
   * only when present; no additional request is made.
   *
   * @param {Array|undefined} series
   * @returns {Array<{series: string, sequence?: string, audiobookDBSeriesId?: string, description?: string}>|undefined}
   */
  #mapSeries(series) {
    if (!Array.isArray(series) || !series.length) return undefined
    const mapped = series
      .filter((s) => s?.series?.title)
      .map((s) => {
        const item = { series: s.series.title }
        const sequence = s.position?.label || s.position?.value || s.ordinal
        if (sequence) item.sequence = String(sequence)
        // Series IDs use the same nanoid alphabet as people.
        if (AudiobookDB.isValidPersonId(s.series.id)) item.audiobookDBSeriesId = s.series.id
        if (typeof s.series.description === 'string') {
          const description = DomUtils.innerText(parseDocument(marked.parse(s.series.description)).children).trim()
          if (description) item.description = description
        }
        return item
      })
    return mapped.length ? mapped : undefined
  }

  /**
   * Find the itemId of an external item by category title (case-insensitive).
   *
   * @param {Array|undefined} external - BookDTO.external / BookReleaseRefDTO.external
   * @param {string} categoryTitle
   * @returns {string|undefined}
   */
  #externalItemId(external, categoryTitle) {
    if (!Array.isArray(external)) return undefined
    return (
      external.find((e) => e?.itemId && e?.category?.title?.toLowerCase() === categoryTitle.toLowerCase())?.itemId ||
      undefined
    )
  }

  /**
   * Book-scoped candidate fields shared by every recording of a book.
   *
   * @param {Object} book - AudiobookDB book object
   * @returns {Object}
   */
  #bookBase(book) {
    return {
      id: book.id,
      title: book.title,
      subtitle: book.subtitle,
      description: book.description ? marked.parse(book.description) : undefined,
      author: this.#peopleNames(book.people, 'Author'),
      // The DTO's isAdult is a nullable boolean: null or absent means
      // unknown, so only a real boolean maps to the ABS explicit flag.
      explicit: typeof book.isAdult === 'boolean' ? book.isAdult : undefined,
      genres: Array.isArray(book.genres) ? book.genres.map((g) => g?.title).filter(Boolean) : undefined,
      tags: Array.isArray(book.tags) ? book.tags.map((t) => t?.title).filter(Boolean) : undefined,
      series: this.#mapSeries(book.series),
      cover: this.#imageCover(book.coverImage) || this.#imageCover(book.image) || this.#imageCover(book.images?.[0])
    }
  }

  /**
   * Return the UTC calendar date of the release, if valid.
   *
   * @param {string|undefined} releaseDate
   * @returns {string|undefined}
   */
  #publishedDate(releaseDate) {
    if (!releaseDate) return undefined
    const date = new Date(releaseDate)
    return date.getUTCFullYear() > 0 ? date.toISOString().slice(0, 10) : undefined
  }

  /**
   * Release-scoped candidate fields, mapped from a BookReleaseRef whose
   * isbn is optional and absent when blank.
   *
   * @param {Object} bookBase
   * @param {Object} release - BookReleaseRef from book detail / external lookup
   * @returns {Object}
   */
  #mapRelease(bookBase, release) {
    const publishedDate = this.#publishedDate(release.releaseDate)
    return {
      ...bookBase,
      releaseId: release.id,
      asin: this.#externalItemId(release.external, 'Audible'),
      isbn: release.isbn,
      narrator: this.#peopleNames(release.people, 'Narrator'),
      publisher: release.publishers?.map((credit) => credit.creditedName || credit.name).join(', '),
      publishedYear: publishedDate?.slice(0, 4),
      publishedDate,
      language: release.language?.name,
      duration: this.parseDurationToMinutes(release.duration),
      cover: this.#imageCover(release.images?.[0]) || bookBase.cover
    }
  }

  /**
   * Build one normalized candidate per release for a book, mapping each
   * release ref directly from the book detail / external lookup response.
   *
   * @param {Object} book - AudiobookDB book object (with optional releases[])
   * @returns {Object[]}
   */
  buildCandidates(book) {
    if (!book || !book.id) return []
    const base = this.#bookBase(book)
    const releases = Array.isArray(book.releases) ? book.releases : []
    const candidates = releases.filter((r) => r?.id).map((ref) => this.#mapRelease(base, ref))
    if (!candidates.length) candidates.push(base)
    return candidates.map((candidate) => {
      for (const key of Object.keys(candidate)) {
        const value = candidate[key]
        if (value === undefined || value === '' || (Array.isArray(value) && !value.length)) delete candidate[key]
      }
      return candidate
    })
  }

  buildRefreshSnapshot(book, release) {
    const releaseId = release?.id
    const parentBookId = release?.book?.id || release?.bookId || release?.parentBook?.id
    if (!AudiobookDB.isValidReleaseId(releaseId) || !AudiobookDB.isValidReleaseId(parentBookId)) return null
    if (book?.id !== parentBookId || release.isHidden || book.isHidden || typeof book.title !== 'string') return null

    const candidate = this.#mapRelease(this.#bookBase(book), release)
    const people = Array.isArray(book.people) ? book.people : []
    const releasePeople = Array.isArray(release.people) ? release.people : []
    const metadata = {
      title: candidate.title,
      subtitle: candidate.subtitle,
      description: candidate.description,
      authorNames: people.filter((credit) => credit?.role?.name === 'Author' && typeof credit?.person?.name === 'string').map((credit) => credit.person.name),
      narratorNames: releasePeople.filter((credit) => credit?.role?.name === 'Narrator' && typeof credit?.person?.name === 'string').map((credit) => credit.person.name),
      publisher: candidate.publisher,
      publishedDate: candidate.publishedDate,
      publishedYear: candidate.publishedYear,
      language: candidate.language,
      asin: candidate.asin,
      isbn: candidate.isbn,
      explicit: candidate.explicit,
      genres: candidate.genres,
      tags: candidate.tags,
      series: candidate.series
    }
    for (const [key, value] of Object.entries(metadata)) {
      if (value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length)) {
        delete metadata[key]
      }
    }

    const chapterDetail = release.chapterDetail
    let chapters
    let chaptersAvailability = 'unknown'
    if (chapterDetail && Object.prototype.hasOwnProperty.call(chapterDetail, 'chapters') && Array.isArray(chapterDetail.chapters)) {
      const entries = chapterDetail.chapters
      const valid = entries.every((chapter) =>
        typeof chapter?.title === 'string' &&
        Number.isFinite(chapter.startOffsetMs) && chapter.startOffsetMs >= 0 &&
        Number.isFinite(chapter.lengthMs) && chapter.lengthMs >= 0
      )
      if (valid) {
        chapters = entries.map((chapter) => ({
          title: chapter.title,
          startOffsetMs: chapter.startOffsetMs,
          startOffsetSec: chapter.startOffsetMs / 1000,
          lengthMs: chapter.lengthMs
        }))
        chaptersAvailability = chapters.length ? 'present' : 'empty'
      }
    }

    const cover = typeof candidate.cover === 'string' && candidate.cover ? candidate.cover : undefined
    return {
      releaseId,
      parentBookId,
      metadata,
      cover,
      chapters,
      availability: {
        metadata: 'present',
        cover: cover ? 'present' : 'unknown',
        chapters: chaptersAvailability
      }
    }
  }

  #requestForMatch(cache, path, method, body, deadline, expectedMiss404 = false) {
    if (!cache) return this._request(path, method, body, deadline, expectedMiss404)
    // Only raw responses are reusable. Each attempt still filters authors
    // and checks recording identity independently.
    const key = body ? `${path}:${body.q.toLowerCase()}` : path
    if (!cache.has(key)) cache.set(key, this._request(path, method, body, deadline, expectedMiss404))
    return cache.get(key)
  }

  /**
   * Resolve an ASIN to its exact recording.
   *
   * Returns [] when the API does not name the matched release: the other
   * releases of the book are not the queried recording and must not be
   * substituted. When it does, the matched recording is built from its
   * release ref, which carries the ISBN; the external lookup is the only
   * request.
   *
   * @param {string} asin
   * @param {number} deadline - absolute Date.now() millisecond deadline
   * @param {Map<string, Promise<*>>} [cache]
   * @returns {Promise<Object[]>}
   */
  async resolveByASIN(asin, deadline, cache) {
    // A 404 on the exact-ASIN endpoint is a normal identifier miss (unknown
    // ASIN), not a transport/quota/server failure: it is logged separately
    // and must not surface as an API error.
    const data = await this.#requestForMatch(cache, `/audiobooks/external/audible/${encodeURIComponent(asin)}`, 'GET', null, deadline, true)
    if (!data || !data.id) return []
    const matchedReleaseId = data.matchedReleaseId
    if (!matchedReleaseId) return []
    const candidate = this.buildCandidates(data).find((c) => c.releaseId === matchedReleaseId)
    if (!candidate) return []
    candidate.asin = asin
    return [candidate]
  }

  /**
   * Get chapters for an ASIN from its matched AudiobookDB release.
   *
   * The exact-ASIN endpoint resolves the matched release; the release detail
   * carries chapterDetail with millisecond offsets. Returns the same shape as
   * the Audnexus chapter response so the client can apply either source.
   *
   * @param {string} asin
   * @param {number} [deadline] - absolute Date.now() millisecond deadline
   * @returns {Promise<{asin: string, runtimeLengthSec: number, runtimeLengthMs: number, chapters: Object[]}|null>}
   */
  async getChaptersByASIN(asin, deadline = Date.now() + this.#responseTimeout) {
    const match = await this._request(`/audiobooks/external/audible/${encodeURIComponent(asin)}`, 'GET', null, deadline, true)
    const releaseId = match?.matchedReleaseId
    if (!releaseId) return null
    const release = await this._request(`/releases/${encodeURIComponent(releaseId)}`, 'GET', null, deadline, true)
    const chapters = release?.chapterDetail?.chapters
    if (!Array.isArray(chapters)) return null
    const mappedChapters = chapters
      .filter((chapter) => typeof chapter.title === 'string' && Number.isFinite(chapter.startOffsetMs) && Number.isFinite(chapter.lengthMs))
      .map((chapter) => ({
        title: chapter.title,
        startOffsetSec: chapter.startOffsetMs / 1000,
        startOffsetMs: chapter.startOffsetMs,
        lengthMs: chapter.lengthMs
      }))
    if (!mappedChapters.length) return null
    return {
      asin: asin.toUpperCase(),
      runtimeLengthSec: release.runtimeLengthSec,
      runtimeLengthMs: release.runtimeLengthMs,
      source: 'audiobookdb',
      chapters: mappedChapters
    }
  }

  /**
   * Search for books.
   *
   * A separately supplied ASIN is an explicit identifier signal: it is
   * resolved exactly and nothing else. An invalid explicit ASIN is rejected
   * immediately, and a valid ASIN that does not resolve (miss, hidden
   * release, request failure) returns no candidates — falling back to a
   * title search would substitute a different recording. A title that is
   * ASIN-shaped (with no ASIN supplied) is only probed opportunistically;
   * a miss falls through to the normal title search.
   *
   * Requested authors are matched against the search hits before the
   * hydration cap is applied, because the API returns up to 10 hits and the
   * author string (comma-joined) cannot be a server filter; a second check
   * on the hydrated people is kept as a guard.
   *
   * The whole chain (limiter slot waiting plus one book-detail request per
   * hit) is bounded by the aggregate deadline: fulfilled candidates are kept
   * when the deadline exhausts, and same-title hits that could not be
   * examined (past the hydration cap or after the deadline) are returned as
   * work-level candidates flagged `unexamined` so a plausible competing work
   * is never silently discarded.
   *
   * @param {string} title
   * @param {string} author
   * @param {string} asin
   * @param {number} timeout
   * @param {{coversOnly?: boolean, requestCache?: Map<string, Promise<*>>}} options
   * @returns {Promise<Object[]>}
   */
  async search(title, author, asin, timeout = this.#responseTimeout, options = {}) {
    title = (title || '').trim()
    author = (author || '').trim()
    const deadline = Date.now() + timeout
    const coversOnly = !!options.coversOnly
    const cache = options.requestCache

    const supplied = (asin || '').trim().toUpperCase()
    if (supplied) {
      // Exact-only identifier lookup: no title search is ever attempted.
      if (!isValidASIN(supplied)) {
        Logger.debug(`[AudiobookDB] search: skipping invalid explicit ASIN "${supplied}"`)
        return []
      }
      if (Date.now() >= deadline) return []
      return this.resolveByASIN(supplied, deadline)
    }

    if (!title) return []

    // An ASIN-shaped title may be an identifier; a probe miss is a miss.
    if (isValidASIN(title.toUpperCase())) {
      if (Date.now() >= deadline) return []
      const resolved = await this.resolveByASIN(title.toUpperCase(), deadline, cache)
      if (resolved.length) return resolved
    }

    if (title.length < 3 && !author) {
      Logger.debug('[AudiobookDB] search: title too short and no author')
      return []
    }

    // No request may start once the deadline is exhausted: the call cannot
    // complete and would only burn quota in the limiter queue.
    if (Date.now() >= deadline) return []

    // Book search indexes both title and author credits. Include the author
    // for short titles so the query satisfies the API's three-character
    // minimum without discarding valid books such as "It".
    const query = title.length < 3 ? `${title} ${author}` : title
    const hits = await this.#requestForMatch(cache, '/search', 'POST', { q: query, type: 'books' }, deadline)
    if (!Array.isArray(hits) || !hits.length) return []

    const authorNames = author.split(',').map((name) => name.trim()).filter(Boolean)
    // Cover-only lookups fetch images, not metadata: a hit whose stored
    // author is wrong (or missing) is exactly what we want to image, so
    // author filtering is disabled in that mode. Normal matching keeps it.
    const filterByAuthor = authorNames.length && !coversOnly
    // Pre-filter hits by their indexed people before capping: the target
    // book can rank below the first #maxBooksPerSearch hits.
    const prefiltered = filterByAuthor ? hits.filter((hit) => this.bookAuthorsContain(hit, authorNames)) : hits
    const books = []
    const hydratedIds = new Set()
    // Hits the bounded hydration could not reach (past the cap, or once the
    // shared deadline expired) whose indexed title is exactly the query
    // title: a same-title work the search returned but this call never
    // examined. They are kept as work-level `unexamined` candidates so a
    // plausible competing work is never silently discarded, and downstream
    // work-id uniqueness cannot read the surviving subset as certainty.
    // Only exact-title competitors qualify: unrelated beyond-cap hits are
    // not ambiguity, and no exhaustive catalog uniqueness is attempted.
    const queryTitleKey = this.titleKey(title)
    const competitors = []
    let examinedCount = 0
    for (const hit of prefiltered) {
      if (!hit?.id) break
      if (examinedCount >= this.#maxBooksPerSearch || Date.now() >= deadline) {
        if (!coversOnly && this.titleKey(hit.title, hit.subtitle) === queryTitleKey) competitors.push(hit)
        continue
      }
      examinedCount += 1
      if (coversOnly) {
        // Cover lookups only need the hit's cover image; skip the /books/
        // fanout entirely. A hit without a usable cover source contributes
        // nothing, and its release refs are dropped so the hit maps to a
        // single work-level candidate.
        const covered = this.#imageCover(hit.coverImage) || this.#imageCover(hit.image) || this.#imageCover(hit.images?.[0])
        if (!covered) continue
        books.push({ ...hit, description: undefined, releases: [] })
        continue
      }
      const book = await this.#requestForMatch(cache, `/books/${hit.id}?include=${this.#hydrationInclude}`, 'GET', null, deadline, true)
      if (!book?.id) {
        if (Date.now() >= deadline && this.titleKey(hit.title, hit.subtitle) === queryTitleKey) competitors.push(hit)
        continue
      }
      const merged = { ...hit, ...book }
      if (filterByAuthor && !this.bookAuthorsContain(merged, authorNames)) continue
      hydratedIds.add(merged.id)
      books.push(merged)
    }
    const candidates = books.flatMap((book) => this.buildCandidates(book))
    // A competitor of a work this call already returned an examined candidate
    // for adds no ambiguity, so only distinct work ids are appended.
    for (const hit of competitors) {
      if (hydratedIds.has(hit.id) || candidates.some((candidate) => candidate.id === hit.id)) continue
      candidates.push({ ...this.buildCandidates(hit)[0], unexamined: true })
    }
    return candidates
  }

  /**
   * Identity key for a title, optionally combined with a separately stored
   * subtitle: normalized exactly as the BookFinder quick-match identity gate
   * normalizes (case, diacritics, parentheticals, apostrophes, punctuation
   * runs), so the combined `Title: Subtitle` and separate
   * `{ title, subtitle }` representations of one work produce the same key.
   * Used only to decide whether an unexamined search hit is a plausible
   * same-title competitor of the query.
   *
   * @param {string|undefined} title
   * @param {string|undefined} [subtitle]
   * @returns {string}
   */
  titleKey(title, subtitle) {
    const joined = [title, subtitle].filter((part) => typeof part === 'string' && part.trim()).join(' - ')
    if (!joined) return ''
    return joined
      .replace(/\([^)]*\)/g, ' ')
      .replace(/'/g, '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim()
  }

  /**
   * Normalize an author name for comparison: strip diacritics, lowercase,
   * and collapse runs of non-alphanumerics to single spaces, so "Devon C.
   * Ford" compares as "devon c ford".
   *
   * @param {string} name
   * @returns {string}
   */
  normalizeAuthorName(name) {
    if (!name || typeof name !== 'string') return ''
    try {
      return name
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
    } catch (error) {
      return name.toLowerCase().trim()
    }
  }

  /**
   * True when every requested author name matches one of the book's author
   * credits under a tolerant token rule: LATIN single-letter initials are
   * ignored ("Devon C. Ford" compares as "devon ford"), and every remaining
   * requested token must appear in the credit (containment in either
   * direction, e.g. abbreviated names, or a Levenshtein similarity of at
   * least 0.95, e.g. diacritic/stress variants). A one-character token in a
   * non-Latin script (e.g. the surname 莫 in 莫 言, or the distinguishing 金
   * vs 朴 in 金 仁淑/朴 仁淑) is a meaningful name, never a Latin initial, so
   * it is kept. The requested name is a subset of the credit, so "Smith"
   * matches "Smith, John" and a reordered "Patrick O'Brien" matches
   * "O'Brien, Patrick", while a one-letter mutation ("Kate Reeding" vs "Kate
   * Reading") does not.
   *
   * @param {Object} book - hydrated BookDTO (or raw search hit)
   * @param {string[]} authorNames - trimmed (lowercased) author names
   * @returns {boolean}
   */
  #authorTokens(name) {
    const normalized = this.normalizeAuthorName(name)
    // A single Latin letter may be an ignorable initial; a single non-Latin
    // letter (CJK, Cyrillic, Greek, ...) is a meaningful name token.
    return normalized.split(' ').filter((token) => token.length > 1 || !/^[a-z]$/.test(token))
  }

  #tokenMatch(a, b) {
    return a.includes(b) || b.includes(a) || levenshteinSimilarity(a, b) >= 0.95
  }

  bookAuthorsContain(book, authorNames) {
    const authors = (Array.isArray(book.people) ? book.people : [])
      .filter((p) => p?.role?.name === 'Author' && p?.person?.name)
      .map((p) => this.#authorTokens(p.person.name))
      .filter((tokens) => tokens.length)
    if (!authors.length) return false
    return authorNames.every((name) => {
      const requestedTokens = this.#authorTokens(name)
      if (!requestedTokens.length) return true
      return authors.some((tokens) => requestedTokens.every((requested) => tokens.some((token) => this.#tokenMatch(token, requested))))
    })
  }
}

module.exports = AudiobookDB
