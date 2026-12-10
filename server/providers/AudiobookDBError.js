class AudiobookDBError extends Error {
  constructor(code, retryAfter, resumeAt) {
    const messages = {
      audiobookdb_key_required: 'AudiobookDB requires an account API key. Verify your email, open your AudiobookDB profile editor (API Key), generate a key, then set AUDIOBOOKDB_API_KEY on the server.',
      audiobookdb_auth: 'AudiobookDB rejected the server API key. Check the key in AudiobookDB account settings (API Key) and update AUDIOBOOKDB_API_KEY on the server.',
      audiobookdb_rate_limited: 'AudiobookDB request or account quota limit reached.',
      audiobookdb_unavailable: 'AudiobookDB is unavailable. Please try again later.'
    }
    const validRetryAfter = Number.isFinite(retryAfter) && retryAfter >= 0
    super(messages[code] + (code === 'audiobookdb_rate_limited' ? (validRetryAfter ? ` Try again in ${retryAfter} seconds.` : ' Please try again later or check your AudiobookDB account quota.') : ''))
    this.name = 'AudiobookDBError'
    this.code = code
    this.status = code === 'audiobookdb_auth' ? 502 : code === 'audiobookdb_rate_limited' ? 429 : 503
    if (validRetryAfter) this.retryAfter = retryAfter
    if (code === 'audiobookdb_rate_limited' && Number.isFinite(resumeAt) && resumeAt > 0) this.resumeAt = resumeAt
  }

  static fromResponse(response) {
    if (response?.status === 401 || response?.status === 403) return new AudiobookDBError('audiobookdb_auth')
    if (response?.status !== 429) return new AudiobookDBError('audiobookdb_unavailable')
    const header = response.headers?.['retry-after']
    let retryAfter
    if (typeof header === 'string' && header.trim()) {
      const value = header.trim()
      if (/^\d+(\.\d+)?$/.test(value)) retryAfter = Math.ceil(Number(value))
      else if (!/^[+-]?[\d.]+$/.test(value)) {
        const date = Date.parse(value)
        if (Number.isFinite(date)) retryAfter = Math.max(0, Math.ceil((date - Date.now()) / 1000))
      }
    }
    return new AudiobookDBError('audiobookdb_rate_limited', retryAfter, AudiobookDBError._resumeAt(response, retryAfter))
  }

  /**
   * Epoch-milliseconds point at which a paused batch may resume after a 429.
   * A parsed Retry-After wins. The current API sends no Retry-After for daily
   * quota exhaustion, so that case is read from the JSON:API error detail or
   * the rate-limit headers (X-RateLimit-Budget 0 on a daily period) and
   * resumes at the next UTC midnight. Anything else falls back to the reset
   * header when it is a valid future time, otherwise 60 seconds.
   *
   * @param {Object|undefined} response - upstream 429 response
   * @param {number|undefined} retryAfter - parsed Retry-After seconds
   * @returns {number} epoch ms
   */
  static _resumeAt(response, retryAfter) {
    const now = Date.now()
    if (Number.isFinite(retryAfter) && retryAfter >= 0) return now + retryAfter * 1000
    if (AudiobookDBError._isDailyExhausted(response)) {
      const nextMidnight = new Date(now)
      nextMidnight.setUTCHours(0, 0, 0, 0)
      nextMidnight.setUTCDate(nextMidnight.getUTCDate() + 1)
      return nextMidnight.getTime()
    }
    const reset = Number(response.headers?.['ratelimit-reset'])
    if (Number.isFinite(reset) && reset > 0) {
      const resetMs = reset * 1000
      if (resetMs > now) return resetMs
    }
    return now + 60 * 1000
  }

  /**
   * @param {Object|undefined} response - upstream 429 response
   * @returns {boolean}
   */
  static _isDailyExhausted(response) {
    const details = (Array.isArray(response?.data?.errors) ? response.data.errors : [])
      .map((entry) => (typeof entry?.detail === 'string' ? entry.detail : ''))
    if (details.some((detail) => detail.includes('daily budget exceeded'))) return true
    const budget = Number(response.headers?.['x-ratelimit-budget'])
    const period = response.headers?.['x-ratelimit-period']
    return budget === 0 && typeof period === 'string' && period.trim().toLowerCase() === 'daily'
  }

  sendResponse(res) {
    if (this.retryAfter !== undefined) res.set('Retry-After', String(this.retryAfter))
    return res.status(this.status).json({ error: this.message, code: this.code, ...(this.retryAfter !== undefined ? { retryAfter: this.retryAfter } : {}) })
  }
}

module.exports = AudiobookDBError
