import pLimit from 'p-limit'
import logger from '@overleaf/logger'
import OError from '@overleaf/o-error'
import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import UserGetter from '../../../../app/src/Features/User/UserGetter.mjs'
import DocumentUpdaterHandler from '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs'
import api from './GitHubApiClient.mjs'
import SyncStateManager from './SyncStateManager.mjs'
import HistoryManager from './HistoryManager.mjs'
import TokenManager from './TokenManager.mjs'
import BranchProjectManager from './BranchProjectManager.mjs'
import { importProjectAtCommit } from './GitHubProjectImporter.mjs'
import { InvalidTokenError, NotFoundError, GitNotLinkedError, githubFailureReason } from './GitSyncErrors.mjs'
import { sameFiles } from './SnapshotFiles.mjs'
import { loadFilePolicy } from './SyncFilePolicy.mjs'
import { createGitIgnore } from './GitIgnore.mjs'
import { GitHubSyncProjectStates } from '../models/githubSyncProjectStates.mjs'
import { inspectBranch } from './BranchSyncStatus.mjs'
import { getExportDependencies, prepareDependencyExport } from './SubmoduleExport.mjs'
import { inSubmodule, submoduleError } from './SubmoduleTree.mjs'

async function getGitConnState(userId) {
  try {
    const token = await TokenManager.getUserToken(userId)
    await api.getUser(token)
    return true
  } catch (err) {
    if (err instanceof InvalidTokenError) {
      logger.info({ reason: githubFailureReason(err), userId }, 'GitHub account is not connected')
      return false
    }
    throw OError.tag(err, 'failed to validate token', { userId })
  }
}

async function getProjectState(userId, projectId) {
  let pss = null
  const state = await SyncStateManager.getProjectState(projectId)
  if (state) {
    const {
      mergeStatus, repoFullName, defaultBranchName, unmergedBranchName,
      lastSyncCommit, lastSyncAt,
    } = state
    pss = {
      mergeStatus, repoFullName, defaultBranchName, unmergedBranchName,
      lastSyncCommit, lastSyncAt, hasIndependentBranches: Boolean(state.groupId),
      reconciliation: state.reconciliation, conflictPaths: state.conflictPaths,
    }
    pss.hasMultipleBranches = Boolean(state.groupId) &&
      (await GitHubSyncProjectStates.countDocuments({ groupId: state.groupId })) > 1
  }
  if (!pss) {
    pss = { mergeStatus: 'need-export' }
    try {
      const { owner_ref } = await ProjectGetter.promises.getProject(projectId, { owner_ref: 1 })
      pss.isOwner = owner_ref.toString() === userId
      if (!pss.isOwner) {
        pss.ownerEmail = await UserGetter.promises.getUserEmail(owner_ref)
      }
    } catch (err) {
      pss.ownerEmail = 'nobody@nowhere'
      logger.error({ err }, "failed get user email")
    }
    return pss
  }
  try {
    const { owner_ref } = await ProjectGetter.promises.getProject(projectId, { owner_ref: 1 })
    pss.isOwner = owner_ref.toString() === userId
  } catch (err) {
    pss.isOwner = false
    logger.error({ err, userId, projectId }, 'failed to get project owner')
  }
  const token = await TokenManager.getUserToken(userId)
  // Verify read access. Lack of push access still permits receive-only Sync.
  const repository = await api.getRepository(token, pss.repoFullName)
  const status = await inspectBranch(token, state)
  Object.assign(pss, status)
  pss.canPush = repository.permissions?.push === true && !status.protected && !status.deleted
  pss.canUnlink = pss.isOwner
  return pss
}


async function listUserRepos(userId) {
  const token = await TokenManager.getUserToken(userId)
  return await api.listUserRepos(token)
}

async function listRepoBranches(userId, repoFullName) {
  const token = await TokenManager.getUserToken(userId)
  return await api.listRepoBranches(token, repoFullName)
}

async function getUserAndOrgs(userId) {
  const token = await TokenManager.getUserToken(userId)
  return await api.getUserAndOrgs(token)
}

async function getMergeOverview(userId, projectId) {
  const projectSyncState = await SyncStateManager.getProjectState(projectId)
  if (!projectSyncState) throw new GitNotLinkedError(projectId)
  const { repoFullName, lastSyncCommit, lastSyncVersion } = projectSyncState

  const token = await TokenManager.getUserToken(userId)
  const status = await inspectBranch(token, projectSyncState)
  if (status.deleted) return { ...status, isProjectUpdated: null }
  if (status.mergeStatus === 'conflict') return null
  const currentVersion = await HistoryManager.latestVersion(projectId.toString())
  let policy
  try {
    policy = await loadFilePolicy({
      token, projectId, repoFullName, baseCommit: lastSyncCommit,
      currentVersion, lastSyncVersion, unimportedPaths: projectSyncState.unimportedPaths,
      submodulePaths: projectSyncState.submodulePaths,
    })
  } catch (error) {
    if (!status.diverged || !(error instanceof NotFoundError)) throw error
    // Keep the live rewrite status visible even if its old baseline is gone.
    // Missing diagnostics must not be presented as "no local changes".
    return { ...status, isProjectUpdated: null }
  }
  const { hashes, base } = policy
  const isProjectUpdated = !sameFiles(hashes, base)
  return { ...status, isProjectUpdated }
}

async function importRepo(userId, projectName, repoFullName, defaultBranchName) {
  const token = await TokenManager.getUserToken(userId)
  const repository = await api.getRepository(token, repoFullName)
  const commit = await api.getBranchHead(token, repository.full_name, defaultBranchName)
  const { projectId, lastSyncVersion, submodulePaths } = await importProjectAtCommit({
    token,
    ownerId: userId,
    projectName,
    repoFullName: repository.full_name,
    commit,
  })
  await BranchProjectManager.createGroup(projectId, repository, defaultBranchName, {
    lastSyncCommit: commit,
    lastSyncVersion,
    ...(submodulePaths ? { submodulePaths } : {}),
  }, userId)
  return projectId
}

async function exportProject(userId, projectId, repoOptions) {
  const project = await ProjectGetter.promises.getProject(projectId, { owner_ref: 1, rootFolder: 1, readOnlyDependencyPaths: 1, readOnlyDependencies: 1 })
  if (!project || String(project.owner_ref) !== String(userId)) {
    throw Object.assign(new Error('Only the project owner can link a repository'), { status: 403 })
  }
  const dependencies = getExportDependencies(project)
  const roots = dependencies.map(dependency => dependency.path)
  const isLinked = await SyncStateManager.getProjectState(projectId)
  if (isLinked) {
    throw new OError('Project is already linked to Git server', { projectId })
  }

  const token = await TokenManager.getUserToken(userId)

  await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)

  let currentVersion = await HistoryManager.latestVersion(projectId)
  let currentPaths = await HistoryManager.getPathsAtVersion(projectId, currentVersion)
  const readFile = async path => Buffer.from(
    await HistoryManager.getProjectFileBuffer(projectId, currentVersion, path), 'base64'
  )
  let dependencyExport
  if (dependencies.length) {
    if (!currentPaths.paths.includes('.gitmodules')) throw submoduleError('Restore .gitmodules before publishing this copy.', 409)
    dependencyExport = await prepareDependencyExport(dependencies, readFile, token)
    if (dependencyExport.changed) {
      // Canonical URLs must be present locally too, or the next Sync would see
      // a modified .gitmodules. Use normal editor operations, retaining history.
      const { Readable } = await import('node:stream')
      const { default: UpdateMerger } = await import('../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs')
      await UpdateMerger.promises.mergeUpdate(userId, projectId, '/.gitmodules', Readable.from([dependencyExport.gitmodules]), 'github')
      await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)
      currentVersion = await HistoryManager.latestVersion(projectId)
      currentPaths = await HistoryManager.getPathsAtVersion(projectId, currentVersion)
    }
  }
  const parentPaths = currentPaths.paths.filter(path => !inSubmodule(path, roots))
  const ignores = await createGitIgnore(parentPaths, readFile)
  const repository = await api.createRepo(token, repoOptions)
  const { full_name: repoFullName, default_branch: defaultBranchName } = repository

  const limit = pLimit(api.maxConcurrency)
  const blobData = await Promise.all(
    parentPaths.filter(path => (dependencies.length && path === '.gitmodules') || !ignores(path)).map((path) =>
      limit(async () => {
        const buffer = await HistoryManager.getProjectFileBuffer(projectId, currentVersion, path)
        const sha = await api.uploadBlob(token, repoFullName, buffer)
        return { path, sha }
      })
    )
  )

  const tree = await api.createTree(token, repoFullName, [...blobData, ...(dependencyExport?.gitlinks || [])])
  const initialCommit = await api.createCommit(token, repoFullName, {
    tree,
    message: 'Initial Overleaf import',
  })

  const force = true
  await api.updateBranch(token, repoFullName, defaultBranchName, initialCommit, force)

  return BranchProjectManager.createGroup(projectId, repository, defaultBranchName, {
    lastSyncCommit: initialCommit,
    lastSyncVersion: currentVersion,
    ...(roots.length ? { submodulePaths: roots } : {}),
  }, userId)
}

export default {
  exportProject,
  getProjectState,
  importRepo,
  getGitConnState,
  listUserRepos,
  listRepoBranches,
  getUserAndOrgs,
  getMergeOverview,
}
