import SeriesPage from '@/pages/library/_library/series/_id.vue'

function mountSeries(description) {
  return cy.mount(SeriesPage, {
    data() {
      return {
        seriesId: 'local-series',
        series: { id: 'local-series', name: 'Skybound', description, progress: { libraryItemIdsFinished: ['book-1'] } }
      }
    },
    mocks: { $store: { state: { streamLibraryItem: null } } },
    stubs: {
      'app-book-shelf-toolbar': {
        props: ['selectedSeries'],
        template: '<header>{{ selectedSeries.name }} · {{ selectedSeries.progress.libraryItemIdsFinished.length }} finished</header>'
      },
      'app-lazy-bookshelf': {
        template: '<main>Series books</main>',
        methods: { initSizeData() {} }
      }
    }
  })
}

describe('Series description', () => {
  it('shows a description when its series updates without clearing the progress or bookshelf', () => {
    let page
    mountSeries(null).then(({ component }) => {
      page = component
    })
    cy.contains('h2', 'Description').should('not.exist')
    cy.then(() => {
      page.seriesUpdated({ id: 'other-series', name: 'Other Series', description: 'Do not show this.' })
    })
    cy.contains('h2', 'Description').should('not.exist')
    cy.then(() => {
      page.seriesUpdated({ id: 'local-series', name: 'Skybound', description: 'Follow the crew beyond the known stars.' })
    })
    cy.contains('header', 'Skybound · 1 finished').should('be.visible')
    cy.get('section[aria-labelledby="series-description-label"]').should('be.visible').and('contain', 'Follow the crew beyond the known stars.')
    cy.contains('main', 'Series books').should('be.visible')
  })
})
