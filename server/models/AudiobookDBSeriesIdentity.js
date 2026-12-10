const { DataTypes, Model } = require('sequelize')

class AudiobookDBSeriesIdentity extends Model {
  constructor(values, options) {
    super(values, options)
    /** @type {string} */
    this.seriesId
    /** @type {string} */
    this.audiobookDBSeriesId
  }

  /**
   * AudiobookDB series identifiers use a 12-character nanoid alphabet.
   *
   * @param {string} id
   * @returns {boolean}
   */
  static isValidSeriesId(id) {
    return typeof id === 'string' && /^[346789ABCDEFGHJKLMNPQRTUVWXYabcdefghijkmnpqrtwxyz]{12}$/.test(id)
  }

  static init(sequelize) {
    super.init(
      {
        seriesId: {
          type: DataTypes.UUID,
          primaryKey: true,
          references: { model: 'series', key: 'id' },
          onDelete: 'CASCADE'
        },
        audiobookDBSeriesId: { type: DataTypes.STRING, allowNull: false }
      },
      { sequelize, modelName: 'audiobookDBSeriesIdentity', timestamps: false }
    )
  }
}

module.exports = AudiobookDBSeriesIdentity
