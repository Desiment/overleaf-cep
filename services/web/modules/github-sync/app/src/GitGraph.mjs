import pLimit from 'p-limit'
import api from './GitHubApiClient.mjs'
import SyncStateManager from './SyncStateManager.mjs'
import TokenManager from './TokenManager.mjs'

const MAX_BRANCHES = 10
const COMMITS_PER_BRANCH = 100

async function getContext(userId, projectId) {
  const state = await SyncStateManager.getProjectState(projectId)
  if (!state)
    throw Object.assign(new Error('GitHub is not linked'), { status: 404 })
  // Graph history is read with the viewer's credentials, never the import grant.
  const token = await TokenManager.getUserToken(userId)
  const repository = state.repositoryId
    ? await api.getRepositoryById(token, state.repositoryId)
    : await api.getRepository(token, state.repoFullName)
  return { state, token, repoFullName: repository.full_name }
}

function toCommit(commit, repoFullName) {
  return {
    oid: commit.sha,
    parents: commit.parents.map(parent => parent.sha),
    message: commit.commit.message,
    kind: 'commit',
    author: {
      name: commit.commit.author?.name || '',
      email: commit.commit.author?.email,
    },
    authoredAt: commit.commit.author?.date,
    committedAt: commit.commit.committer?.date,
    url: `https://github.com/${repoFullName}/commit/${commit.sha}`,
  }
}

// Data ordering only. Lane layout and all drawing belong to the library.
function childBeforeParent(commits) {
  const byId = new Map(commits.map(commit => [commit.oid, commit]))
  const children = new Map(commits.map(commit => [commit.oid, 0]))
  for (const commit of commits) {
    for (const parent of commit.parents) {
      if (byId.has(parent)) children.set(parent, children.get(parent) + 1)
    }
  }
  const ready = commits.filter(commit => children.get(commit.oid) === 0)
  const result = []
  while (ready.length) {
    ready.sort(
      (a, b) =>
        (b.committedAt || '').localeCompare(a.committedAt || '') ||
        a.oid.localeCompare(b.oid)
    )
    const commit = ready.shift()
    result.push(commit)
    for (const parent of commit.parents) {
      if (!byId.has(parent)) continue
      children.set(parent, children.get(parent) - 1)
      if (children.get(parent) === 0) ready.push(byId.get(parent))
    }
  }
  return result
}

export async function getGraph(userId, projectId) {
  const { state, token, repoFullName } = await getContext(userId, projectId)
  const currentBranch = state.defaultBranchName
  const [discovered, head] = await Promise.all([
    api.getGraphBranchHeads(token, repoFullName, MAX_BRANCHES),
    api.getBranchHead(token, repoFullName, currentBranch),
  ])
  const candidates = [
    { name: currentBranch, sha: head },
    ...discovered.branches.filter(branch => branch.name !== currentBranch),
  ]
  const branches = candidates.slice(0, MAX_BRANCHES)
  const limit = pLimit(3)
  const pages = await Promise.all(
    branches.map(branch =>
      limit(() =>
        api.getGraphCommits(token, repoFullName, branch.sha, COMMITS_PER_BRANCH)
      )
    )
  )
  const commits = new Map()
  for (const page of pages) {
    for (const commit of page.commits)
      commits.set(commit.sha, toCommit(commit, repoFullName))
  }
  return {
    repoFullName,
    currentBranch,
    lastSyncCommit: state.lastSyncCommit,
    branchesTruncated: discovered.hasMore || candidates.length > MAX_BRANCHES,
    historyTruncated: pages.some(page => page.hasMore),
    maxBranches: MAX_BRANCHES,
    commitsPerBranch: COMMITS_PER_BRANCH,
    page: {
      repositoryName: repoFullName,
      commits: childBeforeParent([...commits.values()]),
      refs: branches.map(branch => ({
        name: `refs/heads/${branch.name}`,
        target: branch.sha,
        kind: branch.name === currentBranch ? 'current' : 'head',
      })),
      head,
      hasMore: false, // A bounded snapshot, not an advertised pagination cursor.
    },
  }
}

export async function getCommitDetails(userId, projectId, sha) {
  const { token, repoFullName } = await getContext(userId, projectId)
  const { commit, hasMoreFiles } = await api.getGraphCommitDetails(
    token,
    repoFullName,
    sha
  )
  const kinds = {
    added: 'add',
    removed: 'delete',
    modified: 'modify',
    renamed: 'rename',
    copied: 'copy',
  }
  return {
    commit: toCommit(commit, repoFullName),
    refs: [],
    body: commit.commit.message,
    changes: (commit.files || []).map(file => ({
      path: file.filename,
      previousPath: file.previous_filename,
      kind: kinds[file.status] || 'unknown',
      additions: file.additions,
      deletions: file.deletions,
    })),
    hasMoreFiles,
  }
}
