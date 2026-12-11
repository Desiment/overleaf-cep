import api from './GitHubApiClient.mjs'
import { NotFoundError } from './GitSyncErrors.mjs'

export function syncError(message, code, status = 409) {
  return Object.assign(new Error(message), { status, code })
}

// Repository access is checked separately: a private repository's 404 must not
// be misreported as a deleted branch. No state or project content is changed.
export async function inspectBranch(token, state) {
  await api.getRepository(token, state.repoFullName)
  let branch
  try {
    branch = await api.getBranch(token, state.repoFullName, state.defaultBranchName)
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error
    return { mergeStatus: 'deleted', deleted: true, diverged: false, commits: [] }
  }
  const head = branch.commit.sha
  let comparison = { commits: [], diverged: false }
  if (state.lastSyncCommit !== head && state.mergeStatus !== 'conflict') {
    try {
      comparison = await api.listNewCommitsWithStatus(token, state.repoFullName, head, state.lastSyncCommit)
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error
      // The repository and branch exist; the old commit/comparison is missing.
      comparison = { commits: [], diverged: true }
    }
  }
  return {
    ...comparison, head, deleted: false, protected: branch.protected === true,
    mergeStatus: state.mergeStatus === 'conflict' ? 'conflict' : comparison.diverged ? 'diverged' : 'clean',
  }
}

export async function assertPublishable(token, state, expectedHead) {
  const branch = await api.getBranch(token, state.repoFullName, state.defaultBranchName)
  if (branch.protected) {
    throw syncError('This GitHub branch is protected. Run receive-only Sync instead.', 'GITHUB_BRANCH_PROTECTED')
  }
  if (branch.commit.sha !== expectedHead) {
    throw syncError('The GitHub branch changed. Check its status before trying again.', 'GITHUB_BRANCH_CHANGED')
  }
}
