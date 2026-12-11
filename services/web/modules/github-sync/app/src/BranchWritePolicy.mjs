import api from './GitHubApiClient.mjs'
import SyncStateManager from './SyncStateManager.mjs'
import TokenManager from './TokenManager.mjs'
import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import { NotFoundError } from './GitSyncErrors.mjs'
import { syncError } from './BranchSyncStatus.mjs'

export async function getWritePolicy(projectId) {
  if (process.env.GITHUB_SYNC_ENABLED?.toLowerCase() !== 'true') return { linked: false, protected: false }
  const state = await SyncStateManager.getProjectState(projectId)
  if (!state) return { linked: false, protected: false }
  const project = await ProjectGetter.promises.getProject(projectId, { owner_ref: 1 })
  const token = await TokenManager.getUserToken(String(project.owner_ref))
  // Use owner read access, not an editor's GitHub identity. Do not cache a
  // permission across writes: removing protection must allow the next write.
  await api.getRepository(token, state.repoFullName)
  try {
    const branch = await api.getBranch(token, state.repoFullName, state.defaultBranchName)
    return { linked: true, protected: branch.protected === true }
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error
    // Keep an imported, deleted branch as a usable local project. Sync cannot
    // recreate it; deletion is not the same thing as branch protection.
    return { linked: true, protected: false, deleted: true }
  }
}

export async function assertBranchWritable(projectId) {
  if ((await getWritePolicy(projectId)).protected) {
    throw syncError('This GitHub branch is protected. Files and discussions are read-only; reading, compilation and receive-only Sync remain available.', 'GITHUB_BRANCH_PROTECTED', 403)
  }
}
