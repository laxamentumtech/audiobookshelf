import EditAuthorModal from '@/components/modals/authors/EditModal.vue'
import AudiobookdbAttribution from '@/components/widgets/AudiobookdbAttribution.vue'
import UiBtn from '@/components/ui/Btn.vue'
import UiDropdown from '@/components/ui/Dropdown.vue'
import UiTextInput from '@/components/ui/TextInput.vue'
import UiTextInputWithLabel from '@/components/ui/TextInputWithLabel.vue'

const personId = 'VAGbtKRzFLcx'
const author = { id: 'local-author', name: 'Sample Author', asin: 'B00B5HZGUG', description: '' }

function mountEditor(post, selectedAuthor = author) {
  cy.mount(EditAuthorModal, {
    mocks: {
      $axios: { $post: post },
      $store: {
        state: { globals: { showEditAuthorModal: true, selectedAuthor }, libraries: { currentLibraryId: 'library' } },
        getters: { 'libraries/getLibraryProvider': () => 'audible.uk', 'user/getUserCanDelete': false }
      },
      $toast: { error: cy.spy().as('error'), success: cy.spy(), info: cy.spy() }
    },
    stubs: {
      'modals-modal': { template: '<div><slot /></div>' },
      'covers-author-image': true,
      'widgets-audiobookdb-attribution': AudiobookdbAttribution,
      'ui-btn': UiBtn,
      'ui-dropdown': UiDropdown,
      'ui-text-input': UiTextInput,
      'ui-text-input-with-label': UiTextInputWithLabel,
      'ui-textarea-with-label': { template: '<textarea :value="value" />', props: ['value'] }
    }
  })
}

function selectAudiobookDB() {
  cy.get('button[aria-label="Provider: Audnexus"]').click()
  cy.contains('[role="menuitem"]', 'AudiobookDB').click()
}

describe('Author Quick Match', () => {
  it('uses a selected AudiobookDB person instead of the existing Audnexus ASIN', () => {
    const description = 'Biography from the selected catalog profile.'
    const post = cy.stub().resolves({ updated: true, author: { ...author, description, audiobookDBPersonId: personId } }).as('match')
    mountEditor(post)
    selectAudiobookDB()
    cy.get('input[placeholder="AudiobookDB person ID (optional)"]').type(personId)
    cy.contains('button', 'Quick Match').click()
    cy.get('@match').should('have.been.calledOnceWith', '/api/authors/local-author/match', { provider: 'audiobookdb', personId })
    cy.get('textarea').should('have.value', description)
    cy.get('input[placeholder="ASIN"]').should('have.value', author.asin)
  })

  it('shows the ASIN filled by AudiobookDB for an author without one', () => {
    const asin = 'B00G0WYW92'
    const post = cy.stub().resolves({ updated: true, author: { ...author, asin, audiobookDBPersonId: personId } }).as('match')
    mountEditor(post, { ...author, asin: null })
    selectAudiobookDB()
    cy.contains('button', 'Quick Match').click()
    cy.get('input[placeholder="ASIN"]').should('have.value', asin)
  })

  it('shows a provider error without replacing the author description', () => {
    const message = 'More than one author matched. Enter an AudiobookDB person ID.'
    const post = cy.stub().rejects(Object.assign(new Error('Conflict'), { response: { status: 409, data: { error: message } } })).as('match')
    mountEditor(post)
    selectAudiobookDB()
    cy.contains('button', 'Quick Match').click()
    cy.get('@match').should('have.been.calledOnceWith', '/api/authors/local-author/match', { provider: 'audiobookdb', q: author.name })
    cy.get('@error').should('have.been.calledOnceWith', message)
    cy.get('textarea').should('have.value', author.description)
  })
})
