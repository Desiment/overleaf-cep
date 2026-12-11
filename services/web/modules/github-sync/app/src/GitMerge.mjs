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
import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import DocumentUpdaterHandler from '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs'
import { entryHash as getEntryHash, sameFiles } from './SnapshotFiles.mjs'
import { mergeForReceive } from './ReceiveOnlyMerge.mjs'
import { loadFilePolicy, preserveLocalFiles, getGitBlobMap, readSnapshotFile, readGitFile } from './SyncFilePolicy.mjs'
import { withSubmoduleOperation, prepareSubmodules, assertNoSubmoduleCollision } from './SubmoduleManager.mjs'

const SyncLockManager = LockManager.withTimeout(300) // 5 min

export async function doGitMerge(userId, projectId, message, claimConflictIsResolved) {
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
          claimConflictIsResolved
        ))
      } finally {
        await DocumentUpdaterHandler.promises.resumeProjectWrites(projectId)
      }
    }
  )
}

export async function switchProjectBranch(userId, projectId, branchName) {
  return await SyncLockManager.promises.runWithLock(
    'gitSync',
    projectId,
    () => switchProjectBranchWithoutLock(userId, projectId, branchName)
  )
}

async function switchProjectBranchWithoutLock(userId, projectId, branchName) {
  if (typeof branchName !== 'string' || branchName.length === 0) {
    throw createSyncStateError('A branch name is required', 400)
  }

  const projectSyncState = await SyncStateManager.getProjectState(projectId)
  if (!projectSyncState) throw createSyncStateError('GitHub is not linked to this project', 404)

  // The legacy switch replaces files in place. Never use it on a branch-local
  // project; navigation to the separate project is implemented in stage 2.
  if (projectSyncState.groupId) {
    throw createSyncStateError('Navigation between independent GitHub branches is not available yet', 409)
  }

  const { owner_ref: ownerRef } = await ProjectGetter.promises.getProject(
    projectId,
    { owner_ref: 1 },
  )
  if (ownerRef.toString() !== userId) {
    throw createSyncStateError('Only the project owner can change the GitHub branch', 403)
  }

  if (projectSyncState.mergeStatus !== 'clean') {
    throw createSyncStateError('The project must have a clean GitHub sync before changing branches', 409)
  }

  if (!projectSyncState.defaultBranchName || !projectSyncState.lastSyncCommit) {
    throw createSyncStateError('The project has an incomplete GitHub sync state', 409)
  }

  await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)
  const currentVersion = await HistoryManager.latestVersion(projectId)
  if (currentVersion !== projectSyncState.lastSyncVersion) {
    throw createSyncStateError('Sync the project to GitHub before changing branches', 409)
  }

  const token = await TokenManager.getUserToken(userId)
  const currentBranchHead = await api.getBranchHead(
    token,
    projectSyncState.repoFullName,
    projectSyncState.defaultBranchName,
  )
  if (currentBranchHead !== projectSyncState.lastSyncCommit) {
    throw createSyncStateError('Sync the latest GitHub changes before changing branches', 409)
  }

  const newBranchHead = await api.getBranchHead(
    token,
    projectSyncState.repoFullName,
    branchName,
  )
  const lastSyncVersion = await applyGitSnapshotToProject({
    token,
    userId,
    projectId,
    repoFullName: projectSyncState.repoFullName,
    lastSyncCommit: newBranchHead,
  })

  await SyncStateManager.updateProjectState(projectId, {
    defaultBranchName: branchName,
    lastSyncCommit: newBranchHead,
    lastSyncVersion,
    mergeStatus: 'clean',
    unmergedBranchName: null,
    unmergedBranchHead: null,
    conflictVersion: null,
  })

  return {
    defaultBranchName: branchName,
    lastSyncCommit: newBranchHead,
    lastSyncVersion,
  }
}

function createSyncStateError(message, status) {
  const error = new Error(message)
  error.status = status
  return error
}

async function doGitMergeWithoutLock(userId, projectId, message, claimConflictIsResolved) {
  const projectSyncState = await SyncStateManager.getProjectState(projectId)
  if (!projectSyncState) throw new GitNotLinkedError(projectId)
  const {
    repoFullName,
    defaultBranchName,
    mergeStatus,
    unmergedBranchName
  } = projectSyncState

  // The UI already refuses rewritten-history recovery. Do not let a direct
  // request bypass file policy via the legacy synthetic-history publisher.
  if (mergeStatus === 'diverged') {
    throw createSyncStateError('Rewritten GitHub history requires manual reconciliation before Sync.', 409)
  }

  // do nothing if conflict is not yet resolved and 'Sync' button is pushed
  // do nothing if conflict is already resolved and 'I have manually merged' button is pushed
  if (
    !claimConflictIsResolved && mergeStatus === 'conflict' ||
    claimConflictIsResolved && mergeStatus !== 'conflict'
  ) return { mergeStatus, repoFullName, unmergedBranchName }

  const token = await TokenManager.getUserToken(userId)

  await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)

  const currentVersion = await HistoryManager.latestVersion(projectId)
  const defaultBranchHead = await api.getBranchHead(token, repoFullName, defaultBranchName)
  const canPush = await api.getPushPermission(token, repoFullName)
  const dependencies = await prepareSubmodules(token, repoFullName, defaultBranchHead)
  if (dependencies.roots.length) {
    const snapshot = await HistoryManager.getProjectSnapshot(projectId, currentVersion)
    assertNoSubmoduleCollision(snapshot, projectSyncState.submodulePaths || [], dependencies.roots)
  }
  if (!canPush && mergeStatus !== 'clean') {
    throw createSyncStateError('Publication access is required to resume conflict resolution.', 403)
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
      newUnmergedBranchName = await resolveConflictSyncState(
        token,
        userId,
        projectSyncState,
        currentVersion,
        defaultBranchHead
      )
      break

    case 'diverged':
      newUnmergedBranchName = await resolveDetachedSyncState(
        token,
        userId,
        projectSyncState,
        currentVersion,
        defaultBranchHead,
        message,
      )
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
      beforePublish: commit => preflightMergedSubmodules(token, repoFullName, commit, projectId, currentVersion, projectSyncState),
    }
  )

  if (conflict) {
    await SyncStateManager.updateProjectState(projectId, {
      mergeStatus: 'conflict',
      lastSyncCommit: defaultBranchHead,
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

// ----------- conflict flow
async function resolveConflictSyncState(
  token,
  userId,
  projectSyncState,
  currentVersion,
  defaultBranchHead
) {
  const { projectId, repoFullName, defaultBranchName, conflictVersion } = projectSyncState

  // No OL changes after manual conflict resolving: pull GH changes only
  if (currentVersion === conflictVersion) {
    const lastSyncCommit = defaultBranchHead
    const lastSyncVersion = await applyGitSnapshotToProject({
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
    })

    await SyncStateManager.updateProjectState(projectId, {
      mergeStatus: 'clean',
      lastSyncVersion,
      lastSyncCommit,
      conflictVersion: null,
      unmergedBranchName: null,
      unmergedBranchHead: null
    })
    return null
  }

  // OL was changed after manual conflict resolution: need to merge
  const prevOlBranchHead = projectSyncState.unmergedBranchHead

  const newOlBranchHead = await exportChangesToGit({
    token,
    projectId,
    repoFullName,
    lastSyncVersion: conflictVersion,
    currentVersion,
    message: '[Updates in Overleaf during conflict resolution]',
    baseCommit: prevOlBranchHead,
  })

  // Are there really were changes? (e.g.: file created, then removedi: no changes)
  if (!newOlBranchHead) {
    // nothing to push to GH
    const lastSyncCommit = defaultBranchHead
    const lastSyncVersion = await applyGitSnapshotToProject({
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
    })

    await SyncStateManager.updateProjectState(projectId, {
      mergeStatus: 'clean',
      lastSyncVersion,
      lastSyncCommit,
      conflictVersion: null,
      unmergedBranchName: null,
      unmergedBranchHead: null
    })
    return null
  }

  // merge
  const { mergeCommit, tempBranchName, conflict } = await mergeWithTempBranch(
    token,
    repoFullName,
    defaultBranchName,
    newOlBranchHead,
    {
      remoteHead: defaultBranchHead,
      beforePublish: commit => preflightMergedSubmodules(token, repoFullName, commit, projectId, currentVersion, projectSyncState),
    }
  )

  if (conflict) {
    // conflict must be resolved manually
    await SyncStateManager.updateProjectState(projectId, {
      mergeStatus: 'conflict',
      lastSyncCommit: defaultBranchHead,
      unmergedBranchName: tempBranchName,
      unmergedBranchHead: newOlBranchHead,
      conflictVersion: currentVersion,
    })
    return tempBranchName
  } else {
    // merge succeeded
    const lastSyncCommit = mergeCommit
    const lastSyncVersion = await applyGitSnapshotToProject({
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
    })
    await SyncStateManager.updateProjectState(projectId, {
      mergeStatus: 'clean',
      lastSyncVersion,
      lastSyncCommit,
      conflictVersion: null,
      unmergedBranchName: null,
      unmergedBranchHead: null
    })
    return null
  }
}

// ----------- detached flow
// GH repo was force pushed, lastSybc commit possibly anavailable
async function resolveDetachedSyncState(
  token,
  userId,
  projectSyncState,
  currentVersion,
  defaultBranchHead,
  message,
) {
  const { projectId, repoFullName, defaultBranchName } = projectSyncState

  // No changes in OL: re-anchor
  if (currentVersion === projectSyncState.lastSyncVersion) {
    const lastSyncCommit = defaultBranchHead
    const lastSyncVersion = await applyGitSnapshotToProject({
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
    })
    await SyncStateManager.updateProjectState(projectId, { mergeStatus: 'clean', lastSyncVersion, lastSyncCommit })
    return null
  }

  // Need to compare lastSync OL version (base), current OL version (local) and GH version (remote)
  const baseSnapshot = await HistoryManager.getProjectSnapshot(projectId, projectSyncState.lastSyncVersion)
  const localSnapshot = await HistoryManager.getProjectSnapshot(projectId, currentVersion)
  const remoteBlobMap = await getGitBlobMap(token, repoFullName, defaultBranchHead)

  const {
    cleanLocalEntries,
    conflictRemoteEntries,
    conflictLocalEntries,
    conflictBaseEntries,
    hasConflicts,
    hasChanges
  } = await buildDetachedSyncPlan({
    token,
    repoFullName,
    projectId,
    currentVersion,
    baseSnapshot,
    localSnapshot,
    remoteBlobMap,
  })

  // were any changes introduced in GH?
  if (!hasChanges) {
    await SyncStateManager.updateProjectState(projectId, {
       mergeStatus: 'clean',
       lastSyncVersion: currentVersion,
       lastSyncCommit: defaultBranchHead
    })
    return null
  }

  if (!hasConflicts) {
    let lastSyncCommit = defaultBranchHead
    if (cleanLocalEntries.length !== 0) {
      lastSyncCommit = await createCommitFromEntries({
        token,
        repoFullName,
        parentCommit: defaultBranchHead,
        entries: cleanLocalEntries,
        message,
      })
      await api.updateBranch(token, repoFullName, defaultBranchName, lastSyncCommit)
    }
    const lastSyncVersion = await applyGitSnapshotToProject({
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
    })
    await SyncStateManager.updateProjectState(projectId, { mergeStatus: 'clean', lastSyncVersion, lastSyncCommit })
    return null
  }

  // Resolve potential conflict.
  // Build synthetic merge topology:
  //
  //              GH
  //             /
  // H --- B ---
  //             \
  //              OL
  //
  // merge(GH <- OL)
  //
  // B: conflicted files are restored to lastSyncVersion (merge base)
  // GH: in conflicted files remote changes after lastSyncVersion are replayed
  // OL: all changes done in Overleaf after lastSyncVersion are applied

  // Blobs referenced in conflictBaseEntries in theory could be lost, but for GitHub,
  // GitLab and Gitea, blobs from historical commits are normally retained for a
  // very long time so the practical probability of failure is likely close to zero.
  // TODO: anyway, if error is thrown by api.createTree, upload all blobs
  // referenced in conflictBaseEntries and try again

  // H --- B
  const baseCommit = await createCommitFromEntries({
    token,
    repoFullName,
    parentCommit: defaultBranchHead,
    entries: conflictBaseEntries,
    message: '[Overleaf GitSync conflict resolution: restore last sync]',
  })

  // H --- B --- GH
  const remoteChangesCommit = await createCommitFromEntries({
    token,
    repoFullName,
    parentCommit: baseCommit,
    entries: conflictRemoteEntries,
    message: '[Overleaf GitSync conflict resolution: replay repo changes]',
  })

  // H --- B --- OL
  const olChangesCommit = await createCommitFromEntries({
    token,
    repoFullName,
    parentCommit: baseCommit,
    entries: [...cleanLocalEntries, ...conflictLocalEntries],
    message,
  })

  // default branch: --- H --- B --- GH
  await api.updateBranch(
    token,
    repoFullName,
    defaultBranchName,
    remoteChangesCommit
  )

  // temp branch: --- H --- B --- OL
  // merge: default <- temp (GH <- OL)
  const { mergeCommit, tempBranchName, conflict } = await mergeWithTempBranch(
    token,
    repoFullName,
    defaultBranchName,
    olChangesCommit
  )

  // auto-merge succeeded, conflicts in editable files were resolved?
  if (!conflict) {
    const lastSyncCommit = mergeCommit
    const lastSyncVersion = await applyGitSnapshotToProject({
      token,
      userId,
      projectId,
      repoFullName,
      lastSyncCommit,
    })
    await SyncStateManager.updateProjectState(projectId, { mergeStatus: 'clean', lastSyncVersion, lastSyncCommit })
    return null
  }

  // merge failed: must manually resolve conflicts
  await SyncStateManager.updateProjectState(projectId, {
    mergeStatus: 'conflict',
    lastSyncCommit: remoteChangesCommit,
    unmergedBranchName: tempBranchName,
    unmergedBranchHead: olChangesCommit,
    conflictVersion: currentVersion,
  })
  return tempBranchName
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

async function buildDetachedSyncPlan({
  token,
  repoFullName,
  projectId,
  currentVersion,
  baseSnapshot,
  localSnapshot,
  remoteBlobMap
}) {
  const cleanLocalEntries = []
  const conflictRemoteEntries = []
  const conflictLocalEntries = []
  const conflictBaseEntries = []

  let hasConflicts = false
  let hasChanges = false

  const allPaths = new Set([
    ...Object.keys(baseSnapshot || {}),
    ...Object.keys(localSnapshot || {}),
    ...Object.keys(remoteBlobMap || {}),
  ])

  for (const path of allPaths) {
    const baseHash = getEntryHash(baseSnapshot[path])
    const localHash = getEntryHash(localSnapshot[path])
    const remoteHash = remoteBlobMap[path] || null

    // currentVesion of the file is not known to git server, uploading blob
    if (localHash && localHash !== baseHash && localHash !== remoteHash) {
      let buffer
      if (localSnapshot[path].data?.content) {
        buffer = Buffer.from(localSnapshot[path].data.content, 'utf8').toString('base64')
      } else {
        buffer = await HistoryManager.getProjectFileBuffer(projectId, currentVersion, path)
      }
      const sha = await api.uploadBlob(token, repoFullName, buffer)
      // assert sha !== localHash
    }

    // OL == GH, do nothing
    if (localHash === remoteHash) continue

    if (baseHash === remoteHash) {
      // changed in OL
      hasChanges = true
      cleanLocalEntries.push({ path, sha: localHash })
      continue
    }

    if (baseHash === localHash) {
      // changed in GH
      hasChanges = true
      continue
    }
    // conflict: changed both in GH and OL
    hasChanges = true
    hasConflicts = true

    conflictRemoteEntries.push({ path, sha: remoteHash })
    conflictLocalEntries.push({ path, sha: localHash})
    conflictBaseEntries.push({ path, sha: baseHash })
  }
  return {
    cleanLocalEntries,
    conflictRemoteEntries,
    conflictLocalEntries,
    conflictBaseEntries,
    hasConflicts,
    hasChanges,
  }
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
    const mergeCommit = preflight
      ? (await api.mergeBranch(token, repoFullName, tempBranchName, preflight.remoteHead)) || updateCommit
      : await api.mergeBranch(token, repoFullName, branchName, tempBranchName)
    if (preflight) {
      await preflight.beforePublish(mergeCommit)
      await api.updateBranch(token, repoFullName, branchName, mergeCommit)
    }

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
