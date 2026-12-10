const { DataTypes, Model } = require('sequelize')

class AudiobookDBAuthorIdentity extends Model {
  constructor(values, options) {
    super(values, options)
    /** @type {string} */
    this.authorId
    /** @type {string} */
    this.personId
  }

  static init(sequelize) {
    super.init(
      {
        authorId: {
          type: DataTypes.UUID,
          primaryKey: true,
          references: { model: 'authors', key: 'id' },
          onDelete: 'CASCADE'
        },
        personId: { type: DataTypes.STRING, allowNull: false }
      },
      { sequelize, modelName: 'audiobookDBAuthorIdentity', timestamps: false }
    )
  }
}

module.exports = AudiobookDBAuthorIdentity
