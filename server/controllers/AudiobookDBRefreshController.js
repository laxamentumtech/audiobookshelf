const express = require('express')
const Database = require('../Database')
const RefreshManager = require('../managers/AudiobookDBRefreshManager')
const { RefreshError } = RefreshManager
const Logger = require('../Logger')

class AudiobookDBRefreshController {
  constructor() {
    this.router = express.Router()
    this.init()
  }

  init() {
    this.router.use((req, res, next) => {
      res.set('Cache-Control', 'no-store, private')
      if (!req.user?.isActive || !req.user.isAdminOrUp) return res.sendStatus(403)
      next()
    })

    this.router.get('/capabilities', this.wrap(this.getCapabilities))
    this.router.post('/jobs', this.wrap(this.createJob))
    this.router.get('/jobs', this.wrap(this.listJobs))
    this.router.get('/jobs/:id/results', this.wrap(this.getJobResults))
    this.router.get('/jobs/:id', this.wrap(this.getJob))
    this.router.delete('/jobs/:id', this.wrap(this.cancelJob))
    this.router.post('/jobs/:id/retry', this.wrap(this.retryJob))
    this.router.get('/proposals', this.wrap(this.listProposals))
    this.router.get('/proposals/:id', this.wrap(this.getProposal))
    this.router.post('/decisions', this.wrap(this.submitDecisions))
    this.router.get('/schedules/:libraryId', this.wrap(this.getSchedule))
    this.router.put('/schedules/:libraryId', this.wrap(this.saveSchedule))
  }

  wrap(handler) {
    return (req, res) => Promise.resolve(handler.call(this, req, res)).catch((error) => this.sendError(error, res))
  }

  sendError(error, res) {
    if (res.headersSent) return
    const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500
    if (status >= 500 && !(error instanceof RefreshError)) Logger.error('[AudiobookDBRefreshController] Refresh request failed', error)
    const payload = { error: error?.message || 'AudiobookDB refresh request failed.' }
    if (error?.details && typeof error.details === 'object') Object.assign(payload, error.details)
    res.status(status).json(payload)
  }

  async requireLibraryAccess(user, libraryId, update = false) {
    const library = await Database.libraryModel.findByPk(libraryId)
    if (!library) throw new RefreshError(404, 'Library not found.')
    if (!user.checkCanAccessLibrary(libraryId)) throw new RefreshError(403, 'You do not have access to this library.')
    if (library.mediaType !== 'book') throw new RefreshError(400, 'AudiobookDB refresh supports book libraries only.')
    if (update && !user.canUpdate) throw new RefreshError(403, 'Update permission is required.')
    return library
  }

  getCapabilities(req, res) {
    res.json(RefreshManager.getCapabilities())
  }

  async createJob(req, res) {
    if (!req.user.canUpdate) throw new RefreshError(403, 'Update permission is required to create a refresh job.')
    const scope = req.body?.scope
    if (scope?.kind === 'library') await this.requireLibraryAccess(req.user, scope.libraryId, true)
    else if (scope?.kind === 'item') {
      const item = await Database.libraryItemModel.getExpandedById(scope.itemId)
      if (!item) throw new RefreshError(404, 'Library item not found.')
      if (!req.user.checkCanAccessLibraryItem(item)) throw new RefreshError(403, 'You do not have access to this item.')
    } else if (scope?.kind === 'selection' && Array.isArray(scope.itemIds)) {
      if (scope.itemIds.length > 500) throw new RefreshError(400, 'Selections are limited to 500 items.')
      for (const itemId of [...new Set(scope.itemIds)]) {
        const item = await Database.libraryItemModel.getExpandedById(itemId)
        if (!item) throw new RefreshError(404, 'A selected library item was not found.')
        if (!req.user.checkCanAccessLibraryItem(item)) throw new RefreshError(403, 'You do not have access to every selected item.')
      }
    }
    const result = await RefreshManager.createCheck(req.user, req.body, req.get('Idempotency-Key'))
    res.status(202).json(result)
  }

  async listJobs(req, res) {
    res.json(await RefreshManager.listJobs(req.user, req.query))
  }

  async getJob(req, res) {
    res.json(await RefreshManager.getJob(req.user, req.params.id))
  }

  async getJobResults(req, res) {
    res.json(await RefreshManager.getJobResults(req.user, req.params.id, req.query))
  }

  async cancelJob(req, res) {
    if (!req.user.canUpdate) throw new RefreshError(403, 'Update permission is required to cancel a refresh job.')
    await RefreshManager.cancelJob(req.user, req.params.id)
    res.sendStatus(204)
  }

  async retryJob(req, res) {
    if (!req.user.canUpdate) throw new RefreshError(403, 'Update permission is required to retry a refresh job.')
    await RefreshManager.retryJob(req.user, req.params.id)
    res.sendStatus(204)
  }

  async listProposals(req, res) {
    if (req.query.libraryId) await this.requireLibraryAccess(req.user, req.query.libraryId)
    res.json(await RefreshManager.listProposals(req.user, req.query))
  }

  async getProposal(req, res) {
    res.json(await RefreshManager.getProposal(req.user, req.params.id))
  }

  async submitDecisions(req, res) {
    if (!req.user.canUpdate) throw new RefreshError(403, 'Update permission is required to submit review decisions.')
    const decisions = req.body?.decisions
    const result = await RefreshManager.submitDecisions(req.user, decisions, req.get('Idempotency-Key'))
    res.status(202).json(result)
  }

  async getSchedule(req, res) {
    await this.requireLibraryAccess(req.user, req.params.libraryId)
    res.json(await RefreshManager.getSchedule(req.user, req.params.libraryId))
  }

  async saveSchedule(req, res) {
    await this.requireLibraryAccess(req.user, req.params.libraryId, true)
    res.json(await RefreshManager.saveSchedule(req.user, req.params.libraryId, req.body || {}))
  }
}

module.exports = new AudiobookDBRefreshController()
