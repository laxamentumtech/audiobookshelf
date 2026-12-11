const { DataTypes, Model } = require('sequelize')

class RefreshResourcePart extends Model {
  static init(sequelize) {
    super.init(
      {
        id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
        credentialScope: { type: DataTypes.STRING, allowNull: false },
        projection: { type: DataTypes.STRING, allowNull: false },
        visibilityScope: { type: DataTypes.STRING, allowNull: false },
        normalizerVersion: { type: DataTypes.STRING, allowNull: false },
        sourceType: { type: DataTypes.STRING, allowNull: false },
        sourceId: { type: DataTypes.STRING, allowNull: false },
        part: { type: DataTypes.STRING, allowNull: false },
        observedRevision: DataTypes.STRING,
        observedAvailability: DataTypes.STRING,
        observationGeneration: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        hydratedRevision: DataTypes.STRING,
        hydratedAvailability: DataTypes.STRING,
        parentBookId: DataTypes.STRING,
        parentRevision: DataTypes.STRING,
        snapshot: DataTypes.JSON,
        etag: DataTypes.STRING,
        complete: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false }
      },
      {
        sequelize,
        modelName: 'refreshResourcePart',
        tableName: 'refreshResourceParts',
        indexes: [
          {
            name: 'refresh_resource_part_scope_lookup',
            unique: true,
            fields: ['credentialScope', 'projection', 'visibilityScope', 'normalizerVersion', 'sourceType', 'sourceId', 'part']
          }
        ]
      }
    )
  }
}

class RefreshBinding extends Model {
  static init(sequelize) {
    super.init(
      {
        id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
        provider: { type: DataTypes.STRING, allowNull: false, defaultValue: 'audiobookdb' },
        targetType: { type: DataTypes.STRING, allowNull: false },
        targetId: { type: DataTypes.STRING, allowNull: false },
        libraryId: DataTypes.STRING,
        sourceType: DataTypes.STRING,
        sourceId: DataTypes.STRING,
        parentBookId: DataTypes.STRING,
        generation: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
        comparedRevisions: { type: DataTypes.JSON, allowNull: false, defaultValue: {} },
        localFingerprints: { type: DataTypes.JSON, allowNull: false, defaultValue: {} },
        providerFingerprints: { type: DataTypes.JSON, allowNull: false, defaultValue: {} },
        lastAppliedFingerprints: { type: DataTypes.JSON, allowNull: false, defaultValue: {} },
        dismissalFingerprints: { type: DataTypes.JSON, allowNull: false, defaultValue: {} },
        normalizerVersion: DataTypes.STRING,
        dirty: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true }
      },
      {
        sequelize,
        modelName: 'refreshBinding',
        tableName: 'refreshBindings',
        indexes: [
          { name: 'refresh_binding_target_unique', unique: true, fields: ['provider', 'targetType', 'targetId'] },
          { name: 'refresh_binding_source_lookup', fields: ['provider', 'sourceType', 'sourceId'] },
          { name: 'refresh_binding_parent_lookup', fields: ['provider', 'parentBookId'] },
          { name: 'refresh_binding_library_lookup', fields: ['libraryId', 'targetType'] }
        ]
      }
    )
  }
}

class RefreshJob extends Model {
  static init(sequelize) {
    super.init(
      {
        id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
        requesterId: { type: DataTypes.STRING, allowNull: false },
        operation: { type: DataTypes.STRING, allowNull: false, defaultValue: 'check' },
        status: { type: DataTypes.STRING, allowNull: false, defaultValue: 'queued' },
        scope: { type: DataTypes.JSON, allowNull: false },
        parts: { type: DataTypes.JSON, allowNull: false, defaultValue: [] },
        includeLinkedProfiles: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        trigger: { type: DataTypes.STRING, allowNull: false, defaultValue: 'interactive' },
        phase: { type: DataTypes.STRING, allowNull: false, defaultValue: 'queued' },
        counts: { type: DataTypes.JSON, allowNull: false, defaultValue: {} },
        resumeAt: DataTypes.BIGINT,
        cancelRequestedAt: DataTypes.DATE,
        completedAt: DataTypes.DATE
      },
      {
        sequelize,
        modelName: 'refreshJob',
        tableName: 'refreshJobs',
        indexes: [{ name: 'refresh_job_requester_status', fields: ['requesterId', 'status', 'createdAt'] }]
      }
    )
  }
}

class RefreshWork extends Model {
  static init(sequelize) {
    super.init(
      {
        id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
        jobId: { type: DataTypes.UUID, allowNull: false },
        targetType: { type: DataTypes.STRING, allowNull: false },
        targetId: { type: DataTypes.STRING, allowNull: false },
        libraryId: DataTypes.STRING,
        releaseId: DataTypes.STRING,
        bindingId: DataTypes.UUID,
        expectedGeneration: DataTypes.INTEGER,
        phase: { type: DataTypes.STRING, allowNull: false, defaultValue: 'queued' },
        attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        status: { type: DataTypes.STRING, allowNull: false, defaultValue: 'queued' },
        result: DataTypes.JSON,
        decision: DataTypes.JSON
      },
      {
        sequelize,
        modelName: 'refreshWork',
        tableName: 'refreshWorks',
        indexes: [
          { name: 'refresh_work_job_target_unique', unique: true, fields: ['jobId', 'targetType', 'targetId'] },
          { name: 'refresh_work_job_status', fields: ['jobId', 'status'] },
          { name: 'refresh_work_release_lookup', fields: ['releaseId', 'status'] }
        ]
      }
    )
  }
}

class RefreshProposal extends Model {
  static init(sequelize) {
    super.init(
      {
        id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
        bindingId: { type: DataTypes.UUID, allowNull: false },
        version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
        jobId: DataTypes.UUID,
        requesterId: DataTypes.STRING,
        libraryId: DataTypes.STRING,
        targetType: { type: DataTypes.STRING, allowNull: false },
        targetId: { type: DataTypes.STRING, allowNull: false },
        releaseId: DataTypes.STRING,
        fields: { type: DataTypes.JSON, allowNull: false, defaultValue: [] },
        provenance: DataTypes.STRING,
        sourceScope: DataTypes.STRING,
        state: { type: DataTypes.STRING, allowNull: false, defaultValue: 'pending' },
        stale: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        conflict: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        checkedAt: DataTypes.DATE,
        expiresAt: DataTypes.DATE
      },
      {
        sequelize,
        modelName: 'refreshProposal',
        tableName: 'refreshProposals',
        indexes: [
          { name: 'refresh_proposal_binding_unique', unique: true, fields: ['bindingId'] },
          { name: 'refresh_proposal_library_state', fields: ['libraryId', 'state', 'createdAt'] },
          { name: 'refresh_proposal_job_lookup', fields: ['jobId'] }
        ]
      }
    )
  }
}

class RefreshIdempotency extends Model {
  static init(sequelize) {
    super.init(
      {
        id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
        requesterId: { type: DataTypes.STRING, allowNull: false },
        idempotencyKey: { type: DataTypes.STRING, allowNull: false },
        fingerprint: { type: DataTypes.STRING, allowNull: false },
        jobId: { type: DataTypes.UUID, allowNull: false },
        response: { type: DataTypes.JSON, allowNull: false }
      },
      {
        sequelize,
        modelName: 'refreshIdempotency',
        tableName: 'refreshIdempotencies',
        indexes: [{ name: 'refresh_idempotency_requester_key', unique: true, fields: ['requesterId', 'idempotencyKey'] }]
      }
    )
  }
}

class RefreshSchedule extends Model {
  static init(sequelize) {
    super.init(
      {
        libraryId: { type: DataTypes.STRING, primaryKey: true },
        enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        cron: DataTypes.STRING,
        ownerId: DataTypes.STRING,
        parts: { type: DataTypes.JSON, allowNull: false, defaultValue: ['metadata'] },
        includeLinkedProfiles: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        budget: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 50 },
        reportOnly: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        lastRunAt: DataTypes.DATE,
        nextRunAt: DataTypes.DATE,
        cursorItemId: DataTypes.STRING,
        missedSlots: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        coalescedSlots: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 }
      },
      {
        sequelize,
        modelName: 'refreshSchedule',
        tableName: 'refreshSchedules'
      }
    )
  }
}

class RefreshScheduleSlot extends Model {
  static init(sequelize) {
    super.init(
      {
        id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
        libraryId: { type: DataTypes.STRING, allowNull: false },
        dueSlotUtc: { type: DataTypes.DATE, allowNull: false },
        jobId: { type: DataTypes.UUID, allowNull: false }
      },
      {
        sequelize,
        modelName: 'refreshScheduleSlot',
        tableName: 'refreshScheduleSlots',
        indexes: [{ name: 'refresh_schedule_slot_unique', unique: true, fields: ['libraryId', 'dueSlotUtc'] }]
      }
    )
  }
}

class RefreshProviderState extends Model {
  static init(sequelize) {
    super.init(
      {
        credentialScope: { type: DataTypes.STRING, primaryKey: true },
        quotaRemaining: DataTypes.INTEGER,
        quotaObservedAt: DataTypes.DATE,
        quotaResetAt: DataTypes.DATE,
        cooldownUntil: DataTypes.DATE,
        feedCursor: DataTypes.STRING,
        feedScope: DataTypes.STRING
      },
      {
        sequelize,
        modelName: 'refreshProviderState',
        tableName: 'refreshProviderStates'
      }
    )
  }
}

const models = {
  RefreshResourcePart,
  RefreshBinding,
  RefreshJob,
  RefreshWork,
  RefreshProposal,
  RefreshIdempotency,
  RefreshSchedule,
  RefreshScheduleSlot,
  RefreshProviderState
}

function init(sequelize) {
  Object.values(models).forEach((model) => model.init(sequelize))
}

module.exports = { ...models, init }
