const { DataTypes, Model } = require('sequelize')

/**
 * Link a library item to a durable external release ID.
 *
 * Duplicate library items can represent the same release, so
 * `(provider, externalId)` is a lookup index, not a uniqueness constraint.
 * One row per library item/provider.
 */
class ProviderLibraryItemIdentity extends Model {
  constructor(values, options) {
    super(values, options)
    /** @type {string} */
    this.libraryItemId
    /** @type {string} */
    this.provider
    /** @type {string} */
    this.externalId
  }

  static init(sequelize) {
    super.init(
      {
        libraryItemId: {
          type: DataTypes.UUID,
          primaryKey: true,
          references: { model: 'libraryItems', key: 'id' },
          onDelete: 'CASCADE'
        },
        provider: {
          type: DataTypes.STRING,
          primaryKey: true
        },
        externalId: { type: DataTypes.STRING, allowNull: false }
      },
      {
        sequelize,
        modelName: 'providerLibraryItemIdentity',
        tableName: 'providerLibraryItemIdentities',
        timestamps: false,
        indexes: [{ name: 'provider_library_item_external_lookup', fields: ['provider', 'externalId'] }],
        hooks: {
          afterDestroy: async (identity, options) => {
            if (identity.provider === 'audiobookdb') {
              await this.invalidateRefreshBinding(identity.libraryItemId, null, options.transaction)
            }
          }
        }
      }
    )
  }

  static async invalidateRefreshBinding(libraryItemId, externalId, transaction) {
    const bindingModel = this.sequelize.models.refreshBinding
    if (!bindingModel) return
    const binding = await bindingModel.findOne({
      where: { provider: 'audiobookdb', targetType: 'item', targetId: libraryItemId },
      transaction
    })
    if (!binding) return

    await binding.update(
      {
        sourceType: externalId ? 'release' : null,
        sourceId: externalId,
        generation: binding.generation + 1,
        dirty: true
      },
      { transaction }
    )
    const proposalModel = this.sequelize.models.refreshProposal
    if (proposalModel) {
      await proposalModel.update(
        { stale: true, state: 'stale' },
        { where: { bindingId: binding.id }, transaction }
      )
    }
  }

  /**
   * @param {string} libraryItemId
   * @param {string} provider
   * @param {Object} [options]
   * @returns {Promise<string|null>}
   */
  static async getExternalId(libraryItemId, provider, options = {}) {
    const identity = await this.findOne({ where: { libraryItemId, provider }, ...options })
    return identity?.externalId || null
  }

  /**
   * Insert or update the identity. Returns true when the stored value changed.
   *
   * @param {string} libraryItemId
   * @param {string} provider
   * @param {string} externalId
   * @param {Object} [options]
   * @returns {Promise<boolean>}
   */
  static async upsertIdentity(libraryItemId, provider, externalId, options = {}) {
    const existing = await this.findOne({ where: { libraryItemId, provider }, transaction: options.transaction })
    if (existing) {
      if (existing.externalId === externalId) return false
      existing.externalId = externalId
      await existing.save(options)
      if (provider === 'audiobookdb') {
        await this.invalidateRefreshBinding(libraryItemId, externalId, options.transaction)
      }
      return true
    }
    await this.create({ libraryItemId, provider, externalId }, options)
    if (provider === 'audiobookdb') {
      await this.invalidateRefreshBinding(libraryItemId, externalId, options.transaction)
    }
    return true
  }
}

module.exports = ProviderLibraryItemIdentity
