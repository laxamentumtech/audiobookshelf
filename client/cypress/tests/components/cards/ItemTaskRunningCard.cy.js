import ItemTaskRunningCard from '@/components/cards/ItemTaskRunningCard.vue'
import '@/plugins/i18n'

describe('AudiobookDB matching task', () => {
  it('shows when matching resumes and lets an admin cancel while paused', () => {
    const description = 'Paused until 00:00 UTC on November 26'
    const task = {
      id: 'paused-match',
      action: 'audiobookdb-match',
      title: 'Matching selected books with AudiobookDB',
      description,
      data: {
        pausedUntil: Date.parse('2026-11-26T00:00:00Z'),
        scanResults: { updated: 2, unmatched: 1, skipped: 1 }
      }
    }
    const cancel = cy.stub().resolves().as('cancel')
    cy.mount(ItemTaskRunningCard, {
      propsData: { task },
      mocks: {
        $store: { getters: { 'user/getIsAdminOrUp': true } },
        $axios: { $delete: cancel }
      },
      stubs: {
        'ui-btn': { template: '<button @click="$emit(\'click\', $event)"><slot /></button>' }
      }
    })
    cy.contains(description).should('be.visible')
    cy.contains('Skipped: 1').should('be.visible')
    cy.contains('button', 'Cancel').click()
    cy.get('@cancel').should('have.been.calledOnceWith', '/api/tasks/audiobookdb-match/paused-match')
    cy.contains('Canceling...').should('be.visible')
  })
})
