import mongoose from '../../../../app/src/infrastructure/Mongoose.mjs'

const { Schema } = mongoose

// The root project is both the visible project and the storage for its first
// imported branch. Other branches use separate, internal Project records.
export const GitHubSyncProjectGroupsSchema = new Schema(
  {
    rootProjectId: {
      type: Schema.Types.ObjectId,
      ref: 'Project',
      required: true,
      unique: true,
    },
    repositoryId: { type: String, required: true },
    repoFullName: { type: String, required: true },
    // The linking owner authorizes read-only branch discovery/import for members.
    // Sync never uses this credential delegation.
    importUserId: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { collection: 'githubSyncProjectGroups', minimize: false }
)

export const GitHubSyncProjectGroups = mongoose.model(
  'GitHubSyncProjectGroups',
  GitHubSyncProjectGroupsSchema
)
