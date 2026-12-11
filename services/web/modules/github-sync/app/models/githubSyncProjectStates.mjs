import mongoose from '../../../../app/src/infrastructure/Mongoose.mjs'

const { Schema } = mongoose
const { ObjectId } = Schema

export const GitHubSyncProjectStatesSchema = new Schema(
  {
    projectId: {
      type: ObjectId,
      ref: 'Project',
      required: true,
      unique: true,
    },
    // Legacy connections store the repository name here. Grouped connections
    // resolve it from their shared group instead.
    repoFullName: {
      type: String,
      required() {
        return this.groupId == null
      },
    },
    groupId: { type: ObjectId, ref: 'GitHubSyncProjectGroups' },
    defaultBranchName: {
      type: String,
      default: null,
      required() {
        return this.groupId != null
      },
    },
    mergeStatus: {
      type: String,
      enum: ['clean', 'conflict', 'diverged'],
      default: 'clean',
    },
    lastSyncCommit: {
      type: String,
      default: null,
      required() {
        return this.groupId != null
      },
    },
    lastSyncAt: { type: Date, default: null },
    // Undefined on old connections: infer once from the saved local baseline.
    // Keep this separate from lastSyncVersion, which can contain unpublished work.
    unimportedPaths: { type: [String], default: undefined },
    submodulePaths: { type: [String], default: undefined },
    lastSyncVersion: {
      type: Number,
      default: null,
      required() {
        return this.groupId != null
      },
    },
    unmergedBranchName: { type: String, default: null },
    unmergedBranchHead: { type: String, default: null },
    conflictVersion: { type: Number, default: null },
    reconciliation: { type: Boolean, default: false },
    conflictPaths: { type: [String], default: undefined },
  },
  { collection: 'githubSyncProjectStates', minimize: false }
)

GitHubSyncProjectStatesSchema.index(
  { groupId: 1, defaultBranchName: 1 },
  {
    unique: true,
    partialFilterExpression: { groupId: { $type: 'objectId' } },
  }
)

GitHubSyncProjectStatesSchema.index(
  { projectId: 1 },
  {
    name: 'github_branch_project_id_unique',
    unique: true,
    partialFilterExpression: { groupId: { $type: 'objectId' } },
  }
)

export const GitHubSyncProjectStates = mongoose.model(
  'GitHubSyncProjectStates',
  GitHubSyncProjectStatesSchema
)
