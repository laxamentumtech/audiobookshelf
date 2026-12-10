import Toolbar from '@/components/app/BookShelfToolbar.vue'
import UiBtn from '@/components/ui/Btn.vue'

function mountToolbar({ provider = 'audible.uk', authors, post }) {
  const info = cy.spy().as('summary')
  const error = cy.spy().as('failure')
  cy.mount({
    extends: Toolbar,
    beforeCreate() {
      this.$root.socket = { on() {}, off() {} }
    }
  }, {
    propsData: { page: 'authors' },
    mocks: {
      $route: { name: 'authors', query: {} },
      $store: {
        state: { libraries: { currentLibraryId: 'library' }, user: { settings: {} } },
        getters: {
          'libraries/getLibraryProvider': () => provider,
          'libraries/getCurrentLibraryMediaType': 'book',
          'user/getUserCanUpdate': true
        }
      },
      $axios: { $get: () => Promise.resolve({ authors }), $post: post },
      $toast: { info, error },
      $eventBus: { $on() {}, $off() {}, $emit() {} },
      $formatNumber: (value) => String(value),
      $getString(key, values) {
        return this.$strings[key].replace(/\{(\d+)\}/g, (_, i) => values[i])
      }
    },
    stubs: { 'nuxt-link': true, 'controls-sort-select': true, 'ui-btn': UiBtn }
  })
}

const providerSelect = 'select[aria-label="Provider"]'

function providerError(status, error) {
  return Object.assign(new Error(error), { response: { status, data: { error } } })
}

describe('Match All Authors', () => {
  it('uses AudiobookDB when chosen, continues after namesake matches and stops on quota', () => {
    const authors = [
      { id: '1', name: 'Matched Writer', asin: 'B00G0WYW92' },
      { id: '2', name: 'Shared Name' },
      { id: '3', name: 'Absent Writer' },
      { id: '4', name: 'Rate-limited Writer' },
      { id: '5', name: 'Not Attempted' }
    ]
    const post = cy.stub().as('match')
    post.onCall(0).resolves({ updated: true })
    post.onCall(1).rejects(providerError(409, 'More than one author matched.'))
    post.onCall(2).rejects(providerError(404, 'Author not found'))
    post.onCall(3).rejects(providerError(429, 'AudiobookDB request or account quota limit reached.'))
    mountToolbar({ authors, post })
    cy.on('window:confirm', (message) => {
      expect(message).to.include('AudiobookDB')
      expect(message).to.include('replace existing biographies')
      return true
    })
    cy.get(providerSelect).should('have.value', 'audnexus').select('audiobookdb')
    cy.contains('button', 'Match All Authors').click()
    cy.get('@summary').should('have.been.calledOnceWith', 'AudiobookDB authors: 1 updated, 0 unchanged, 1 not found, 1 ambiguous, 1 not attempted.')
    cy.get('@failure').should('have.been.calledOnceWith', 'AudiobookDB stopped at Rate-limited Writer: AudiobookDB request or account quota limit reached.')
    cy.get('@match').should((stub) => {
      expect(stub.callCount).to.equal(4)
      for (const [index, author] of authors.slice(0, 4).entries()) {
        expect(stub.getCall(index).args).to.deep.equal([`/api/authors/${author.id}/match`, { provider: 'audiobookdb', q: author.name }])
      }
    })
    cy.get(providerSelect).should('be.enabled')
  })

  it('keeps the native Audnexus ASIN and region request', () => {
    const author = { id: '1', name: 'Matched Writer', asin: 'B00G0WYW92' }
    const post = cy.stub().resolves({ updated: false }).as('match')
    mountToolbar({ authors: [author], post })
    cy.contains('button', 'Match All Authors').click()
    cy.get('@match').should('have.been.calledOnceWith', '/api/authors/1/match', { asin: author.asin, region: 'uk' })
  })
})
