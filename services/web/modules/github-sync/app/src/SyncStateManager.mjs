import { GitHubSyncProjectStates } from '../models/githubSyncProjectStates.mjs'
import { GitHubSyncProjectGroups } from '../models/githubSyncProjectGroups.mjs'
import Mongo from '../../../../app/src/Features/Helpers/Mongo.mjs'
const { normalizeQuery } = Mongo

async function getProjectState(projectId) {
  const state = await GitHubSyncProjectStates.findOne(
    normalizeQuery({ projectId })
  ).lean()
  if (!state?.groupId) return state

  const group = await GitHubSyncProjectGroups.findById(state.groupId).lean()
  if (!group) throw new Error('GitHub project group is missing')
  return {
    ...state,
    repoFullName: group.repoFullName,
    repositoryId: group.repositoryId,
    rootProjectId: group.rootProjectId,
  }
}

function createProjectState(projectId, data) {
  return GitHubSyncProjectStates.create({
    ...data,
    projectId,
  })
}

async function updateProjectState(projectId, data) {
  if ('projectId' in data || 'groupId' in data) {
    throw new Error('Cannot change the identity of a GitHub branch project')
  }
  if ('defaultBranchName' in data || 'repoFullName' in data) {
    const state = await getProjectState(projectId)
    if (state?.groupId) {
      throw new Error('Cannot retarget a GitHub branch project')
    }
  }
  return GitHubSyncProjectStates.updateOne(normalizeQuery({ projectId }), {
    $set: data,
  })
}

async function removeProjectState(projectId) {
  const state = await getProjectState(projectId)
  if (state?.submodulePaths?.length) {
    throw Object.assign(new Error('Remove submodules in GitHub and Sync before unlinking this project.'), { status: 409 })
  }
  if (state?.groupId) {
    const branchCount = await GitHubSyncProjectStates.countDocuments({
      groupId: state.groupId,
    })
    if (branchCount > 1) {
      const error = new Error(
        'Disconnecting a multi-branch project is not supported yet'
      )
      error.status = 409
      throw error
    }
    await GitHubSyncProjectGroups.deleteOne({ _id: state.groupId })
  }
  return GitHubSyncProjectStates.deleteMany(normalizeQuery({ projectId }))
}

// Retention cleanup is not unlink. It must work for dependencies and groups,
// and must never reject a project whose retained content is being destroyed.
async function expireProjectState(projectId) {
  const state = await GitHubSyncProjectStates.findOne(normalizeQuery({ projectId })).lean()
  await GitHubSyncProjectStates.deleteMany(normalizeQuery({ projectId }))
  if (state?.groupId && !(await GitHubSyncProjectStates.countDocuments({ groupId: state.groupId }))) {
    await GitHubSyncProjectGroups.deleteOne({ _id: state.groupId })
  }
}

export default {
  getProjectState,
  createProjectState,
  updateProjectState,
  removeProjectState,
  expireProjectState,
}
