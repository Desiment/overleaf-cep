import { randomUUID } from 'node:crypto'
import Settings from '@overleaf/settings'
import api from './GitHubApiClient.mjs'
import HistoryManager from './HistoryManager.mjs'
import SyncStateManager from './SyncStateManager.mjs'
import { loadFilePolicy, getGitBlobMap, readGitFile, readSnapshotFile, preserveLocalFiles, buildFilePolicy } from './SyncFilePolicy.mjs'
import { mergeForReceive } from './ReceiveOnlyMerge.mjs'
import { sameFiles } from './SnapshotFiles.mjs'
import { prepareSubmodules, assertNoSubmoduleCollision } from './SubmoduleManager.mjs'
import { assertPublishable, syncError } from './BranchSyncStatus.mjs'
import { NotFoundError } from './GitSyncErrors.mjs'

export async function reconciliationRenames(token, repo, from, to) {
  const { getRenames } = await import('./ProjectSnapshotApplier.mjs')
  try { return await getRenames(token, repo, from, to) }
  catch (error) {
    // Unrelated histories have no GitHub compare result. Same-path documents
    // retain identity; the snapshot applier refuses ambiguous discussed renames.
    if (!(error instanceof NotFoundError)) throw error
    return []
  }
}

export async function reconcileHistory({ token, userId, state, currentVersion, head, canPush, message, continuing = false }) {
  const { applySnapshot } = await import('./ProjectSnapshotApplier.mjs')
  const { projectId, repoFullName } = state
  // lastSyncVersion may include unpublished receive-only edits. Always fetch
  // the actual Git baseline; if unavailable, fail rather than invent one.
  let policy
  try {
    policy = await loadFilePolicy({
      token, projectId, repoFullName, baseCommit: state.lastSyncCommit,
      currentVersion, lastSyncVersion: state.lastSyncVersion,
      unimportedPaths: state.unimportedPaths, submodulePaths: state.submodulePaths,
    })
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error
    throw syncError('The previous GitHub baseline is unavailable. Unpublished edits cannot be identified safely; project files are unchanged.', 'GITHUB_BASELINE_UNAVAILABLE')
  }
  let base = policy.base
  let readBase = path => readGitFile(token, repoFullName, state.lastSyncCommit, path)
  if (continuing) {
    // Manual resolution accounts for all edits present when the proposal was
    // made. Replay only edits made AFTER that snapshot, not the rejected choice.
    const snapshot = await HistoryManager.getProjectSnapshot(projectId, state.conflictVersion)
    const conflictPolicy = await buildFilePolicy({
      snapshot, baseline: snapshot, base: policy.base,
      unimportedPaths: policy.unimportedPaths, submodulePaths: state.submodulePaths,
      readLocal: path => readSnapshotFile(projectId, state.conflictVersion, path, snapshot[path]),
      readBase,
    })
    base = conflictPolicy.hashes
    readBase = path => snapshot[path]
      ? readSnapshotFile(projectId, state.conflictVersion, path, snapshot[path])
      : readGitFile(token, repoFullName, state.lastSyncCommit, path)
    // Files included in the proposal are tracked for continuation, even when
    // a later .gitignore edit hides them. Do not replay hiding as a deletion.
    for (const path of Object.keys(base)) {
      if (Object.hasOwn(policy.preserved, path)) {
        policy.hashes[path] = policy.preserved[path]
        delete policy.preserved[path]
      }
    }
  }
  const remote = await getGitBlobMap(token, repoFullName, head)
  const dependencies = await prepareSubmodules(token, repoFullName, head)
  assertNoSubmoduleCollision(policy.snapshot, state.submodulePaths || [], dependencies.roots)
  preserveLocalFiles(remote, policy.preserved)
  const renames = await reconciliationRenames(token, repoFullName, state.lastSyncCommit, head)
  const plan = await mergeForReceive({
    base, local: policy.hashes, remote, renames,
    readBase, readLocal: path => readSnapshotFile(projectId, currentVersion, path, policy.snapshot[path]),
    readRemote: path => readGitFile(token, repoFullName, head, path),
    tempRoot: Settings.path.dumpFolder, collectConflicts: canPush,
  })
  let commit = head
  if (canPush && !sameFiles(plan.hashes, remote)) {
    await assertPublishable(token, state, head)
    const entries = []
    for (const path of Object.keys(remote)) {
      if (!(path in plan.hashes)) entries.push({ path, sha: null })
    }
    for (const [path, hash] of Object.entries(plan.hashes)) {
      if (hash === remote[path]) continue
      const content = plan.contents.get(path) ?? await readSnapshotFile(projectId, currentVersion, path, policy.snapshot[path])
      entries.push({ path, sha: await api.uploadBlob(token, repoFullName, content.toString('base64')) })
    }
    const tree = await api.createTree(token, repoFullName, entries, await api.getCommitTree(token, repoFullName, head))
    commit = await api.createCommit(token, repoFullName, { tree, parents: [head], message })
    if (plan.conflicts.length) {
      const branch = `overleaf-${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`
      await api.createBranch(token, repoFullName, branch, commit)
      await SyncStateManager.updateProjectState(projectId, {
        mergeStatus: 'conflict', reconciliation: true, conflictPaths: plan.conflicts,
        unmergedBranchName: branch, unmergedBranchHead: commit, conflictVersion: currentVersion,
        unimportedPaths: policy.unimportedPaths,
      })
      return branch
    }
    await assertPublishable(token, state, head)
    await api.updateBranch(token, repoFullName, state.defaultBranchName, commit)
  }
  const lastSyncVersion = await applySnapshot({
    token, userId, projectId, repoFullName, commit: head,
    hashes: preserveLocalFiles(plan.hashes, policy.preserved), contents: plan.contents,
    renames, submodules: dependencies,
  })
  await SyncStateManager.updateProjectState(projectId, {
    mergeStatus: 'clean', lastSyncCommit: commit, lastSyncVersion,
    unimportedPaths: policy.unimportedPaths, reconciliation: false, conflictPaths: [],
    unmergedBranchName: null, unmergedBranchHead: null, conflictVersion: null,
  })
  return null
}

export async function assertConflictMerged(token, state, head) {
  const result = await api.listNewCommitsWithStatus(token, state.repoFullName, head, state.unmergedBranchHead)
  if (result.diverged) {
    throw syncError('Resolve the temporary branch and merge it into the target on GitHub before continuing Sync.', 'GITHUB_CONFLICT_NOT_MERGED')
  }
}
