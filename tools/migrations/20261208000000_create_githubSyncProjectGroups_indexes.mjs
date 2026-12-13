import Helpers from './lib/helpers.mjs'

const groupIndexes = [
  { key: { rootProjectId: 1 }, name: 'rootProjectId_1', unique: true },
]
const projectIndexes = [
  {
    key: { githubSyncRootProjectId: 1 },
    name: 'githubSyncRootProjectId_1',
    sparse: true,
  },
]
const branchIndexes = [
  {
    key: { projectId: 1 },
    name: 'github_branch_project_id_unique',
    unique: true,
    partialFilterExpression: { groupId: { $type: 'objectId' } },
  },
  {
    key: { groupId: 1, defaultBranchName: 1 },
    name: 'groupId_1_defaultBranchName_1',
    unique: true,
    partialFilterExpression: { groupId: { $type: 'objectId' } },
  },
]

export default {
  tags: ['server-ce', 'server-pro'],
  async migrate({ db }) {
    await Helpers.addIndexesToCollection(db.projects, projectIndexes)
    await Helpers.addIndexesToCollection(
      db.githubSyncProjectGroups,
      groupIndexes
    )
    await Helpers.addIndexesToCollection(
      db.githubSyncProjectStates,
      branchIndexes
    )
  },
  async rollback({ db }) {
    await Helpers.dropIndexesFromCollection(db.projects, projectIndexes)
    await Helpers.dropIndexesFromCollection(
      db.githubSyncProjectStates,
      branchIndexes
    )
    await Helpers.dropIndexesFromCollection(
      db.githubSyncProjectGroups,
      groupIndexes
    )
  },
}
