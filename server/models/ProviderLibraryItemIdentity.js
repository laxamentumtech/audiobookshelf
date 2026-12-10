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
        indexes: [{ name: 'provider_library_item_external_lookup', fields: ['provider', 'externalId'] }]
      }
    )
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
      return true
    }
    await this.create({ libraryItemId, provider, externalId }, options)
    return true
  }
}

module.exports = ProviderLibraryItemIdentity
