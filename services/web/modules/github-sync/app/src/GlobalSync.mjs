import AuthorizationManager from '../../../../app/src/Features/Authorization/AuthorizationManager.mjs'
import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import { GitHubSyncProjectGroups } from '../models/githubSyncProjectGroups.mjs'
import BranchProjectManager from './BranchProjectManager.mjs'
import SyncStateManager from './SyncStateManager.mjs'
import TokenManager from './TokenManager.mjs'
import api from './GitHubApiClient.mjs'
import { doGitMerge } from './GitMerge.mjs'
import { syncError } from './BranchSyncStatus.mjs'

// Every request checks access itself; neither a client-supplied plan nor an
// earlier successful request grants permission for a later branch operation.
export async function getContext(userId, projectId) {
  if (!userId || !(await AuthorizationManager.promises.canUserWriteProjectContent(userId, projectId))) {
    throw syncError('You cannot synchronize this project.', 'GITHUB_SYNC_FORBIDDEN', 403)
  }
  const state = await SyncStateManager.getProjectState(projectId)
  if (!state?.groupId) throw syncError('Independent GitHub branches are required.', 'GITHUB_GROUP_REQUIRED')
  const group = await GitHubSyncProjectGroups.findById(state.groupId).lean()
  if (!group) throw syncError('GitHub project group not found.', 'GITHUB_GROUP_REQUIRED')
  const root = await ProjectGetter.promises.getProject(group.rootProjectId, { owner_ref: 1 })
  const token = await TokenManager.getUserToken(userId)
  const repository = await api.getRepositoryById(token, group.repositoryId)
  if (String(repository.id) !== String(group.repositoryId)) throw new Error('GitHub repository identity mismatch')
  await GitHubSyncProjectGroups.updateOne({ _id: group._id }, { $set: { repoFullName: repository.full_name } })
  return { group, token, repository, isOwner: String(root.owner_ref) === String(userId) }
}

// The explicit Global Sync action first captures the remote branch list. The
// client then processes one branch per request, avoiding a single HTTP request
// spanning every import/Sync. This endpoint never imports, syncs or deletes.
export async function plan(userId, projectId) {
  const { group, token, repository, isOwner } = await getContext(userId, projectId)
  const remote = await api.listRepoBranches(token, repository.full_name)
  const local = await BranchProjectManager.listBranches(projectId)
  const existing = new Map(local.map(state => [state.defaultBranchName, String(state.projectId)]))
  const names = new Set(remote)
  return {
    rootProjectId: String(group.rootProjectId),
    canDelete: isOwner,
    branches: [
      ...[...names].map(branchName => ({ branchName, projectId: existing.get(branchName), status: 'pending' })),
      ...local.filter(state => !names.has(state.defaultBranchName)).map(state => ({
        branchName: state.defaultBranchName, projectId: String(state.projectId), status: 'deleted',
      })),
    ],
  }
}

export async function syncBranch(userId, projectId, branchName, message = 'Updates from Overleaf') {
  if (typeof branchName !== 'string' || !branchName || typeof message !== 'string') {
    throw syncError('A branch name and string commit message are required.', 'GITHUB_INVALID_BRANCH', 400)
  }
  const { token, repository } = await getContext(userId, projectId)
  // Verify the initiating user's read access before delegating a first import
  // to the owner. Publication always uses the initiating user's token below.
  await api.getBranchHead(token, repository.full_name, branchName)
  const imported = !(await BranchProjectManager.listBranches(projectId)).some(state => state.defaultBranchName === branchName)
  const targetId = String(await BranchProjectManager.getOrImportBranch(userId, projectId, branchName))
  if (!(await AuthorizationManager.promises.canUserWriteProjectContent(userId, targetId))) {
    throw syncError('You cannot synchronize this branch.', 'GITHUB_SYNC_FORBIDDEN', 403)
  }
  const before = await SyncStateManager.getProjectState(targetId)
  try {
    // Global Sync is NEVER confirmation of a rewritten history or a claim that
    // a conflict was resolved. Those remain explicit single-branch actions.
    const result = await doGitMerge(userId, targetId, message, false)
    const after = await SyncStateManager.getProjectState(targetId)
    return {
      branchName, projectId: targetId,
      status: result.mergeStatus === 'conflict' ? 'conflict'
        : !imported && after.lastSyncCommit === before.lastSyncCommit ? 'unchanged' : 'synced',
      receiveOnly: result.canPush === false,
    }
  } catch (error) {
    if (error.code === 'GITHUB_HISTORY_REWRITTEN' || error.code === 'GITHUB_BRANCH_DELETED') {
      return { branchName, projectId: targetId, status: error.code === 'GITHUB_HISTORY_REWRITTEN' ? 'history-required' : 'deleted' }
    }
    throw error
  }
}

export async function deleteBranch(userId, projectId, targetId, branchName, options) {
  const { group, token, repository, isOwner } = await getContext(userId, projectId)
  if (!isOwner) throw syncError('Only the owner can delete a branch representation.', 'GITHUB_OWNER_REQUIRED', 403)
  const target = await SyncStateManager.getProjectState(targetId)
  if (!target || String(target.groupId) !== String(group._id) || target.defaultBranchName !== branchName) {
    throw syncError('The selected branch is no longer in this group.', 'GITHUB_BRANCH_CHANGED')
  }
  // A fresh successful listing distinguishes a deleted branch from a missing
  // token/repository. Never interpret a failed GitHub request as deletion.
  const names = await api.listRepoBranches(token, repository.full_name)
  if (names.includes(branchName)) throw syncError('This branch still exists on GitHub.', 'GITHUB_BRANCH_EXISTS')
  const { deleteRemovedBranch } = await import('./GroupLifecycle.mjs')
  return deleteRemovedBranch(targetId, group._id, userId, options)
}
