import { GitHubSyncProjectGroups } from '../models/githubSyncProjectGroups.mjs'
import { GitHubSyncProjectStates } from '../models/githubSyncProjectStates.mjs'
import LockManager from '../../../../app/src/infrastructure/LockManager.mjs'
import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import { importProjectAtCommit } from './GitHubProjectImporter.mjs'
import SyncStateManager from './SyncStateManager.mjs'
import TokenManager from './TokenManager.mjs'
import api from './GitHubApiClient.mjs'
import AuthorizationManager from '../../../../app/src/Features/Authorization/AuthorizationManager.mjs'

const BranchLockManager = LockManager.withTimeout(600)

function stateError(message, status) {
  return Object.assign(new Error(message), { status })
}

async function createGroup(
  projectId,
  repository,
  branchName,
  syncState,
  importUserId
) {
  if (!repository.id || !repository.full_name || !branchName) {
    throw new Error('A repository identity and branch name are required')
  }
  const group = await GitHubSyncProjectGroups.create({
    rootProjectId: projectId,
    repositoryId: String(repository.id),
    repoFullName: repository.full_name,
    importUserId,
  })
  await SyncStateManager.createProjectState(projectId, {
    groupId: group._id,
    defaultBranchName: branchName,
    mergeStatus: 'clean',
    lastSyncCommit: syncState.lastSyncCommit,
    lastSyncVersion: syncState.lastSyncVersion,
    ...(syncState.submodulePaths?.length ? { submodulePaths: syncState.submodulePaths } : {}),
  })
  return group
}

async function getGroupForProject(projectId) {
  const state = await SyncStateManager.getProjectState(projectId)
  if (!state?.groupId) {
    throw stateError(
      'This project does not have independent GitHub branches',
      409
    )
  }
  const group = await GitHubSyncProjectGroups.findById(state.groupId).lean()
  if (!group) throw stateError('GitHub project group not found', 404)
  return group
}

async function assertCanRead(userId, projectId) {
  if (
    !userId ||
    !(await AuthorizationManager.promises.canUserReadProject(userId, projectId))
  ) {
    throw stateError('You do not have access to this project', 403)
  }
}

async function getImportToken(group, root) {
  if (
    !group.importUserId ||
    String(group.importUserId) !== String(root.owner_ref)
  ) {
    throw stateError(
      'The current owner has not authorized GitHub branch imports',
      409
    )
  }
  return TokenManager.getUserToken(group.importUserId.toString())
}

async function getOrImportBranch(userId, projectId, branchName) {
  if (typeof branchName !== 'string' || branchName.length === 0) {
    throw stateError('A branch name is required', 400)
  }
  const group = await getGroupForProject(projectId)
  await assertCanRead(userId, group.rootProjectId)
  return BranchLockManager.promises.runWithLock(
    'githubBranchImport',
    group._id.toString(),
    async () => {
      // Access/ownership may change while this request waits behind an import.
      await assertCanRead(userId, group.rootProjectId)
      const existing = await GitHubSyncProjectStates.findOne({
        groupId: group._id,
        defaultBranchName: branchName,
      }).lean()
      // Reopening never fetches files, calls GitHub or changes the sync marker.
      if (existing) return existing.projectId

      const root = await ProjectGetter.promises.getProject(
        group.rootProjectId,
        {
          owner_ref: 1,
          name: 1,
        }
      )
      if (!root) throw stateError('Project not found', 404)
      const token = await getImportToken(group, root)
      const repository = await api.getRepositoryById(token, group.repositoryId)
      if (String(repository.id) !== group.repositoryId) {
        throw new Error('GitHub repository identity does not match the project')
      }
      await GitHubSyncProjectGroups.updateOne(
        { _id: group._id },
        { $set: { repoFullName: repository.full_name } }
      )
      const commit = await api.getBranchHead(
        token,
        repository.full_name,
        branchName
      )
      const imported = await importProjectAtCommit({
        token,
        ownerId: root.owner_ref,
        projectName: root.name,
        repoFullName: repository.full_name,
        commit,
        rootProjectId: group.rootProjectId,
      })
      await SyncStateManager.createProjectState(imported.projectId, {
        groupId: group._id,
        defaultBranchName: branchName,
        mergeStatus: 'clean',
        lastSyncCommit: commit,
        lastSyncVersion: imported.lastSyncVersion,
        ...(imported.submodulePaths?.length ? { submodulePaths: imported.submodulePaths } : {}),
      })
      await assertCanRead(userId, group.rootProjectId)
      return imported.projectId
    }
  )
}

async function listBranches(projectId) {
  const group = await getGroupForProject(projectId)
  return GitHubSyncProjectStates.find(
    { groupId: group._id },
    { _id: 0, projectId: 1, defaultBranchName: 1 }
  ).lean()
}

async function getBranchesForUser(userId, projectId) {
  await assertCanRead(userId, projectId)
  const state = await SyncStateManager.getProjectState(projectId)
  if (!state) return { linked: false }
  if (!state.groupId) {
    const project = await ProjectGetter.promises.getProject(projectId, { owner_ref: 1 })
    return { linked: false, canUnlink: String(project.owner_ref) === String(userId) }
  }
  const group = await getGroupForProject(projectId)
  const local = await listBranches(projectId)
  const names = new Set(local.map(branch => branch.defaultBranchName))
  let remoteUnavailable = false
  const root = await ProjectGetter.promises.getProject(group.rootProjectId, { owner_ref: 1 })
  try {
    const token = await getImportToken(group, root)
    const repository = await api.getRepositoryById(token, group.repositoryId)
    if (String(repository.id) !== group.repositoryId)
      throw new Error('Repository identity mismatch')
    const remoteNames = await api.listRepoBranches(token, repository.full_name)
    for (const name of remoteNames) names.add(name)
    await GitHubSyncProjectGroups.updateOne(
      { _id: group._id },
      { $set: { repoFullName: repository.full_name } }
    )
  } catch {
    // Local branches remain navigable when the read grant or GitHub is unavailable.
    remoteUnavailable = true
  }
  await assertCanRead(userId, group.rootProjectId)
  return {
    linked: true,
    canUnlink: String(root.owner_ref) === String(userId),
    canSync: await AuthorizationManager.promises.canUserWriteProjectContent(userId, group.rootProjectId),
    currentBranch: state.defaultBranchName,
    branches: [...names].sort(),
    remoteUnavailable,
  }
}

export default {
  createGroup,
  getOrImportBranch,
  listBranches,
  getBranchesForUser,
}
