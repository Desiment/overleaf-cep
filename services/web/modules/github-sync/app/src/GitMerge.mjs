import pLimit from 'p-limit'
import { randomUUID } from 'node:crypto'
import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import SyncStateManager from './SyncStateManager.mjs'
import api from './GitHubApiClient.mjs'
import HistoryManager from './HistoryManager.mjs'
import { GitConflictError, GitNotLinkedError } from './GitSyncErrors.mjs'
import TokenManager from './TokenManager.mjs'
import LockManager from '../../../../app/src/infrastructure/LockManager.mjs'
import DocumentUpdaterHandler from '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs'
import { sameFiles } from './SnapshotFiles.mjs'
import { mergeForReceive } from './ReceiveOnlyMerge.mjs'
import { loadFilePolicy, preserveLocalFiles, getGitBlobMap, readSnapshotFile, readGitFile } from './SyncFilePolicy.mjs'
import { withSubmoduleOperation, prepareSubmodules, assertNoSubmoduleCollision } from './SubmoduleManager.mjs'
import { inspectBranch, assertPublishable, syncError } from './BranchSyncStatus.mjs'
import { reconcileHistory, assertConflictMerged } from './RewrittenHistory.mjs'
import { saveDependencyMetadata } from './SubmoduleExport.mjs'

const SyncLockManager = LockManager.withTimeout(300) // 5 min

export async function acceptRewrittenHistory(userId, projectId, message, expectedHead) {
  if (!/^[a-f0-9]{40}$/.test(expectedHead || '')) {
    throw syncError('Confirm a specific GitHub commit before accepting rewritten history.', 'GITHUB_CONFIRMATION_REQUIRED', 400)
  }
  return doGitMerge(userId, projectId, message, false, expectedHead)
}

export async function doGitMerge(userId, projectId, message, claimConflictIsResolved, acceptedHead) {
  return await SyncLockManager.promises.runWithLock(
    'gitSync',
    projectId,
    async () => {
      try {
        await DocumentUpdaterHandler.promises.pauseProjectWrites(projectId)
        const { default: EditorRealTimeController } = await import(
          '../../../../app/src/Features/Editor/EditorRealTimeController.mjs'
        )
        await EditorRealTimeController.emitToRoom(projectId, 'githubSync:pause')
        return await withSubmoduleOperation({ projectId }, () => doGitMergeWithoutLock(
          userId,
          projectId,
          message,
          claimConflictIsResolved,
          acceptedHead
        ))
      } finally {
        await DocumentUpdaterHandler.promises.resumeProjectWrites(projectId)
      }
    }
  )
}

export async function switchProjectBranch() {
  throw createSyncStateError('Legacy in-place branch switching is disabled. Import the repository to use independent branches; navigation must not perform Sync.', 409)
}

function createSyncStateError(message, status) {
  const error = new Error(message)
  error.status = status
  return error
}

async function doGitMergeWithoutLock(userId, projectId, message, claimConflictIsResolved, acceptedHead) {
  const projectSyncState = await SyncStateManager.getProjectState(projectId)
  if (!projectSyncState) throw new GitNotLinkedError(projectId)
  const {
    repoFullName,
    defaultBranchName,
    unmergedBranchName
  } = projectSyncState

  const token = await TokenManager.getUserToken(userId)
  const status = await inspectBranch(token, projectSyncState)
  const mergeStatus = status.mergeStatus
  if (status.deleted) throw syncError('The branch was deleted on GitHub. Its Overleaf files and history are retained.', 'GITHUB_BRANCH_DELETED')
  if (acceptedHead && (mergeStatus !== 'diverged' || acceptedHead !== status.head)) {
    throw syncError('The GitHub branch changed. Review and confirm its current history.', 'GITHUB_CONFIRMATION_STALE')
  }
  if (mergeStatus === 'diverged' && !acceptedHead) {
    throw syncError('Rewritten GitHub history requires separate confirmation before Sync.', 'GITHUB_HISTORY_REWRITTEN')
  }

  // do nothing if conflict is not yet resolved and 'Sync' button is pushed
  // do nothing if conflict is already resolved and 'I have manually merged' button is pushed
  if (
    !claimConflictIsResolved && mergeStatus === 'conflict' ||
    claimConflictIsResolved && mergeStatus !== 'conflict'
  ) return { mergeStatus, repoFullName, unmergedBranchName }

  await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)

  const currentVersion = await HistoryManager.latestVersion(projectId)
  const defaultBranchHead = status.head
  const canPush = !status.protected && await api.getPushPermission(token, repoFullName)
  const dependencies = await prepareSubmodules(token, repoFullName, defaultBranchHead)
  if (dependencies.roots.length) {
    const snapshot = await HistoryManager.getProjectSnapshot(projectId, currentVersion)
    assertNoSubmoduleCollision(snapshot, projectSyncState.submodulePaths || [], dependencies.roots)
  }
  let newUnmergedBranchName

  switch (mergeStatus) {

    case 'clean':
      newUnmergedBranchName = await resolveCleanSyncState(
        token,
        userId,
        projectSyncState,
        currentVersion,
        defaultBranchHead,
        message,
        canPush,
      )
      break

    case 'conflict':
      await assertConflictMerged(token, projectSyncState, defaultBranchHead)
      newUnmergedBranchName = await reconcileHistory({
        token, userId, state: projectSyncState, currentVersion,
        head: defaultBranchHead, canPush, message, continuing: true,
      })
      break

    case 'diverged':
      newUnmergedBranchName = await reconcileHistory({
        token, userId, state: projectSyncState, currentVersion,
        head: defaultBranchHead, canPush, message,
      })
      break

    default:
      throw new Error('Bad mergeStatus')
  }

  const newMergeStatus = newUnmergedBranchName ? 'conflict' : 'clean'
  if (newMergeStatus === 'clean') {
    await SyncStateManager.updateProjectState(projectId, { lastSyncAt: new Date() })
  }
  return {
    mergeStatus: newMergeStatus, repoFullName, defaultBranchName,
    hasIndependentBranches: Boolean(projectSyncState.groupId),
    canPush, unmergedBranchName: newUnmergedBranchName,
  }
}

// ----------- clean flow
async function resolveCleanSyncState(
  token,
  userId,
  projectSyncState,
  currentVersion,
  defaultBranchHead,
  message,
  canPush,
) {
  const { projectId, repoFullName, defaultBranchName } = projectSyncState
  const policy = await loadFilePolicy({
    token, projectId, repoFullName, currentVersion,
    baseCommit: projectSyncState.lastSyncCommit,
    lastSyncVersion: projectSyncState.lastSyncVersion,
    unimportedPaths: projectSyncState.unimportedPaths,
    submodulePaths: projectSyncState.submodulePaths,
  })
  const { snapshot: localSnapshot, hashes: local, base } = policy
  const remote = defaultBranchHead === projectSyncState.lastSyncCommit
    ? base : await getGitBlobMap(token, repoFullName, defaultBranchHead)
  preserveLocalFiles(remote, policy.preserved)
  // Persist before advancing any baseline, including receive-only and no-op.
  await SyncStateManager.updateProjectState(projectId, { unimportedPaths: policy.unimportedPaths })

  // Content, not history versions: comments, status changes, reverted edits,
  // and identical changes on both sides must not produce an empty commit.
  if (sameFiles(local, remote)) {
    // An explicit no-op Sync can record provenance for existing imports too,
    // without changing files or relying on materialized leaf files for pins.
    if (projectSyncState.submodulePaths?.length) {
      await saveDependencyMetadata(projectId, await prepareSubmodules(token, repoFullName, defaultBranchHead))
    }
    await SyncStateManager.updateProjectState(projectId, {
      lastSyncVersion: currentVersion, lastSyncCommit: defaultBranchHead,
    })
    return null
  }
  if (sameFiles(local, base)) {
    const lastSyncVersion = await applyGitSnapshotToProject({
      token, userId, projectId, repoFullName,
      lastSyncCommit: defaultBranchHead,
      fromCommit: projectSyncState.lastSyncCommit,
    })
    await SyncStateManager.updateProjectState(projectId, {
      lastSyncVersion, lastSyncCommit: defaultBranchHead,
    })
    return null
  }

  if (!canPush) {
    if (defaultBranchHead === projectSyncState.lastSyncCommit) return null
    const { getRenames, applySnapshot } = await import('./ProjectSnapshotApplier.mjs')
    const renames = await getRenames(token, repoFullName, projectSyncState.lastSyncCommit, defaultBranchHead)
    const { hashes, contents } = await mergeForReceive({
      base, local, remote, renames,
      readBase: path => readGitFile(token, repoFullName, projectSyncState.lastSyncCommit, path),
      readRemote: path => readGitFile(token, repoFullName, defaultBranchHead, path),
      readLocal: path => readSnapshotFile(projectId, currentVersion, path, localSnapshot[path]),
      tempRoot: Settings.path.dumpFolder,
    })
    const lastSyncVersion = await applySnapshot({
      token, userId, projectId, repoFullName, commit: defaultBranchHead,
      hashes: preserveLocalFiles(hashes, policy.preserved), contents, renames,
      submodules: await prepareSubmodules(token, repoFullName, defaultBranchHead),
    })
    // The marker is the received Git snapshot, NOT a claim that the merged
    // local contents were published. Future Sync compares contents to this SHA.
    await SyncStateManager.updateProjectState(projectId, {
      lastSyncVersion, lastSyncCommit: defaultBranchHead,
    })
    return null
  }

  const olBranchHead =
    await exportChangesToGit({
      token,
      projectId,
      repoFullName,
      lastSyncVersion: projectSyncState.lastSyncVersion,
      currentVersion,
      message,
      baseCommit: projectSyncState.lastSyncCommit,
      policy,
    })

  if (!olBranchHead) {
    if ( defaultBranchHead === projectSyncState.lastSyncCommit) {
      await SyncStateManager.updateProjectState(projectId, { lastSyncVersion: currentVersion })
      return null
    }

    const lastSyncCommit = defaultBranchHead
    const lastSyncVersion = await applyGitSnapshotToProject({
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
    })
    await SyncStateManager.updateProjectState(projectId, { lastSyncVersion, lastSyncCommit })
    return null
  }

  if (defaultBranchHead === projectSyncState.lastSyncCommit) {
    // Trying to FF
    try {
      await assertPublishable(token, projectSyncState, defaultBranchHead)
      await api.updateBranch(token, repoFullName, defaultBranchName, olBranchHead)

      const lastSyncCommit = olBranchHead
      // Publishing the paused snapshot does not edit any Overleaf document.
      const lastSyncVersion = currentVersion
      await SyncStateManager.updateProjectState(projectId, { lastSyncVersion, lastSyncCommit })
      return null

    } catch (err) {
      if (!(err instanceof GitConflictError)) { throw err }
    }
  }

  // FF failed, fallback to merge
  const { mergeCommit, tempBranchName, conflict } = await mergeWithTempBranch(
    token,
    repoFullName,
    defaultBranchName,
    olBranchHead,
    {
      remoteHead: defaultBranchHead,
      beforePublish: async commit => {
        await preflightMergedSubmodules(token, repoFullName, commit, projectId, currentVersion, projectSyncState)
        await assertPublishable(token, projectSyncState, defaultBranchHead)
      },
    }
  )

  if (conflict) {
    await SyncStateManager.updateProjectState(projectId, {
      mergeStatus: 'conflict',
      unmergedBranchName: tempBranchName,
      unmergedBranchHead: olBranchHead,
      conflictVersion: currentVersion,
    })
    return tempBranchName
  } else {
    const lastSyncCommit = mergeCommit
    const lastSyncVersion = await applyGitSnapshotToProject({
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
      fromCommit: olBranchHead,
    })
    await SyncStateManager.updateProjectState(projectId, { lastSyncVersion, lastSyncCommit })
    return null
  }
}

// ----------- Helpers
export async function applyGitSnapshotToProject({ token, userId, projectId, repoFullName, lastSyncCommit, fromCommit }) {
  const { getRenames, applySnapshot } = await import('./ProjectSnapshotApplier.mjs')
  const state = await SyncStateManager.getProjectState(projectId)
  if (!fromCommit) {
    fromCommit = state?.unmergedBranchHead || state?.lastSyncCommit
  }
  const currentVersion = await HistoryManager.latestVersion(projectId)
  const policy = await loadFilePolicy({
    token, projectId, repoFullName, currentVersion, baseCommit: fromCommit,
    lastSyncVersion: state.lastSyncVersion, unimportedPaths: state.unimportedPaths,
    submodulePaths: state.submodulePaths,
  })
  const hashes = await getGitBlobMap(token, repoFullName, lastSyncCommit)
  const submodules = await prepareSubmodules(token, repoFullName, lastSyncCommit)
  assertNoSubmoduleCollision(policy.snapshot, state.submodulePaths || [], submodules.roots)
  const renames = await getRenames(token, repoFullName, fromCommit, lastSyncCommit)
  return applySnapshot({
    token, userId, projectId, repoFullName, commit: lastSyncCommit,
    hashes: preserveLocalFiles(hashes, policy.preserved), renames,
    submodules,
  })
}

async function createCommitFromEntries({
  token,
  repoFullName,
  parentCommit,
  entries,
  message,
}) {
  const baseTree = await api.getCommitTree(token, repoFullName, parentCommit)
  const newTree = await api.createTree(token, repoFullName, entries, baseTree)
  return api.createCommit(token, repoFullName, {
    tree: newTree,
    parents: [parentCommit],
    message,
  })
}

async function mergeWithTempBranch(
  token,
  repoFullName,
  branchName,
  updateCommit,
  preflight
) {
  const tempBranchName = generateBranchName()

  await api.createBranch(
    token,
    repoFullName,
    tempBranchName,
    updateCommit
  )

  try {
    // Merge the pinned remote head into our temporary branch first. Validate
    // the resulting dependency graph before advancing the user's branch.
    // A concurrent remote update is rejected by the non-force ref update.
    const mergeCommit = (await api.mergeBranch(token, repoFullName, tempBranchName, preflight.remoteHead)) || updateCommit
    await preflight.beforePublish(mergeCommit)
    await api.updateBranch(token, repoFullName, branchName, mergeCommit)

    try {
      await api.deleteBranch(token, repoFullName, tempBranchName)
    } catch (err) {
      logger.warn({ err, repoFullName, tempBranchName }, 'Delete temp branch failed')
    }

    return { conflict: false, mergeCommit }

  } catch (err) {
    if (err instanceof GitConflictError) {
      return { conflict: true, tempBranchName }
    }
    throw err
  }
}

async function preflightMergedSubmodules(token, repoFullName, commit, projectId, version, state) {
  const plan = await prepareSubmodules(token, repoFullName, commit)
  if (plan.roots.length) {
    const snapshot = await HistoryManager.getProjectSnapshot(projectId, version)
    assertNoSubmoduleCollision(snapshot, state.submodulePaths || [], plan.roots)
  }
}

async function exportChangesToGit({
  token,
  projectId,
  repoFullName,
  lastSyncVersion,
  currentVersion,
  message,
  baseCommit,
  policy,
}) {
  if (!policy) {
    const state = await SyncStateManager.getProjectState(projectId)
    policy = await loadFilePolicy({
      token, projectId, repoFullName, baseCommit, currentVersion, lastSyncVersion,
      unimportedPaths: state.unimportedPaths,
      submodulePaths: state.submodulePaths,
    })
    await SyncStateManager.updateProjectState(projectId, { unimportedPaths: policy.unimportedPaths })
  }
  const { snapshot, hashes: local, base } = policy
  const deletePaths = new Set(Object.keys(base).filter(path => !(path in local)))
  const upsertPaths = new Set(Object.keys(local).filter(path => local[path] !== base[path]))

  if (deletePaths.size === 0 && upsertPaths.size === 0) return null

  const limit = pLimit(api.maxConcurrency)
  const upsertEntries = await Promise.all(
    [...upsertPaths].map(path =>
      limit(async () => {
        const content = await readSnapshotFile(projectId, currentVersion, path, snapshot[path])
        const buffer = content.toString('base64')
        const sha = await api.uploadBlob(token, repoFullName, buffer)
        return { path, sha }
      })
    )
  )

  const deleteEntries = [...deletePaths].map(path => ({ path, sha: null }))
  const entries = [...deleteEntries, ...upsertEntries]

  const newCommit = await createCommitFromEntries({
    token,
    repoFullName,
    parentCommit: baseCommit,
    entries,
    message,
  })

  return newCommit
}

function generateBranchName() {
  const d = new Date()
  const pad = n => `${n}`.padStart(2, '0')
  return `overleaf-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}-${randomUUID().slice(0, 8)}`
}
