const { DataTypes, Model } = require('sequelize')

/**
 * Immutable description of a durable AudiobookDB quick match job.
 *
 * The item ids and scope never change after enqueue so a restart can replay
 * the exact same work. Frequently updated progress lives on
 * AudiobookDBMatchCheckpoint instead.
 */
class AudiobookDBMatchJob extends Model {
  constructor(values, options) {
    super(values, options)

    /** @type {string} */
    this.id
    /** @type {string} */
    this.userId
    /** @type {'library'|'selection'} */
    this.kind
    /** @type {string} */
    this.title
    /** @type {string[]} */
    this.libraryIds
    /** @type {string[]} */
    this.itemIds
    /** @type {Object} */
    this.options
    /** @type {Date} */
    this.createdAt
    /** @type {Date} */
    this.updatedAt
  }

  /**
   * Initialize model
   * @param {import('../Database').sequelize} sequelize
   */
  static init(sequelize) {
    super.init(
      {
        id: {
          type: DataTypes.UUID,
          primaryKey: true
        },
        userId: DataTypes.UUID,
        kind: DataTypes.STRING,
        title: DataTypes.TEXT,
        libraryIds: DataTypes.JSON,
        itemIds: DataTypes.JSON,
        options: DataTypes.JSON
      },
      {
        sequelize,
        modelName: 'audiobookDBMatchJob'
      }
    )
  }
}

/**
 * Mutable progress checkpoint for an AudiobookDB quick match job. One row per
 * job, written after every terminal item and whenever a quota pause changes.
 */
class AudiobookDBMatchCheckpoint extends Model {
  constructor(values, options) {
    super(values, options)

    /** @type {string} */
    this.jobId
    /** @type {number} - index of the next item to process */
    this.cursor
    /** @type {number} */
    this.processed
    /** @type {number} */
    this.total
    /** @type {number} */
    this.updated
    /** @type {number} */
    this.unmatched
    /** @type {number} */
    this.skipped
    /** @type {number|null} - epoch ms until the job may resume */
    this.resumeAt
    /** @type {Date} */
    this.createdAt
    /** @type {Date} */
    this.updatedAt
  }

  /**
   * Initialize model
   * @param {import('../Database').sequelize} sequelize
   */
  static init(sequelize) {
    super.init(
      {
        jobId: {
          type: DataTypes.UUID,
          primaryKey: true
        },
        cursor: {
          type: DataTypes.INTEGER,
          defaultValue: 0
        },
        processed: {
          type: DataTypes.INTEGER,
          defaultValue: 0
        },
        total: {
          type: DataTypes.INTEGER,
          defaultValue: 0
        },
        updated: {
          type: DataTypes.INTEGER,
          defaultValue: 0
        },
        unmatched: {
          type: DataTypes.INTEGER,
          defaultValue: 0
        },
        skipped: {
          type: DataTypes.INTEGER,
          defaultValue: 0
        },
        resumeAt: {
          type: DataTypes.BIGINT,
          allowNull: true
        }
      },
      {
        sequelize,
        modelName: 'audiobookDBMatchCheckpoint'
      }
    )
  }
}

/**
 * @param {import('../Database').sequelize} sequelize
 */
function init(sequelize) {
  AudiobookDBMatchJob.init(sequelize)
  AudiobookDBMatchCheckpoint.init(sequelize)
}

module.exports = { AudiobookDBMatchJob, AudiobookDBMatchCheckpoint, init }
