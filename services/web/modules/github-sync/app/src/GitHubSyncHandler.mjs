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
import { InvalidTokenError, NotFoundError, GitNotLinkedError } from './GitSyncErrors.mjs'
import { sameFiles } from './SnapshotFiles.mjs'
import { loadFilePolicy } from './SyncFilePolicy.mjs'
import { createGitIgnore } from './GitIgnore.mjs'
import { GitHubSyncProjectStates } from '../models/githubSyncProjectStates.mjs'

async function getGitConnState(userId) {
  try {
    const token = await TokenManager.getUserToken(userId)
    await api.getUser(token)
    return true
  } catch (err) {
    if (err instanceof InvalidTokenError) {
      logger.debug( { err, userId }, 'token invalid, treating as not connected')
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
  pss.canPush = repository.permissions?.push === true
  pss.canUnlink = pss.isOwner && !pss.hasMultipleBranches && !state.submodulePaths?.length
  return pss
}

async function unlinkRepo(userId, projectId) {
  const { owner_ref } = await ProjectGetter.promises.getProject(projectId, { owner_ref: 1 })
  if (owner_ref.toString() !== userId) {
    let ownerEmail
    try {
      ownerEmail = await UserGetter.promises.getUserEmail(owner_ref)
    } catch (err) {
      logger.error({ err, userId }, "failed get user email")
      ownerEmail = 'nobody@nowhere'
    }
    return ownerEmail
  }
  await SyncStateManager.removeProjectState(projectId)
  return null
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
  const { repoFullName, defaultBranchName, lastSyncCommit, lastSyncVersion, mergeStatus } = projectSyncState

  if (mergeStatus === 'conflict') return null

  const token = await TokenManager.getUserToken(userId)
  const currentVersion = await HistoryManager.latestVersion(projectId.toString())
  const { hashes, base } = await loadFilePolicy({
    token, projectId, repoFullName, baseCommit: lastSyncCommit,
    currentVersion, lastSyncVersion, unimportedPaths: projectSyncState.unimportedPaths,
    submodulePaths: projectSyncState.submodulePaths,
  })
  const isProjectUpdated = !sameFiles(hashes, base)
  try {
    const commitsAndStatus = await api.listNewCommitsWithStatus(token, repoFullName, defaultBranchName, lastSyncCommit)
    if(commitsAndStatus.diverged) {
      await SyncStateManager.updateProjectState(projectId, { mergeStatus: 'diverged' } )
    }
    return { ...commitsAndStatus, isProjectUpdated }
  } catch (err) {
    if (err instanceof NotFoundError) {
      // what is the reason of NotFoundError? is it a missing commit or not?
      let canPush
      try {
        canPush = await api.getPushPermission(token, repoFullName)
      } catch (e) {
        logger.error({ error: e }, "failed to check push permission")
        canPush = false
      }
      if (!canPush) throw err
      await SyncStateManager.updateProjectState(projectId, { mergeStatus: 'diverged' } )
      return { commits: [], diverged: true, isProjectUpdated }
    } else {
      throw err
    }
  }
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
  const project = await ProjectGetter.promises.getProject(projectId, { owner_ref: 1, rootFolder: 1 })
  if (!project || String(project.owner_ref) !== String(userId)) {
    throw Object.assign(new Error('Only the project owner can link a repository'), { status: 403 })
  }
  const folders = [...(project.rootFolder || [])]
  while (folders.length) {
    const folder = folders.pop()
    if (folder.fileRefs?.some(file => file.linkedFileData?.provider === 'github_submodule')) {
      throw Object.assign(new Error('A copied submodule cannot be exported as ordinary files. Import its parent GitHub repository instead.'), { status: 409 })
    }
    folders.push(...(folder.folders || []))
  }
  const isLinked = await SyncStateManager.getProjectState(projectId)
  if (isLinked) {
    throw new OError('Project is already linked to Git server', { projectId })
  }

  const token = await TokenManager.getUserToken(userId)

  const repository = await api.createRepo(token, repoOptions)
  const { full_name: repoFullName, default_branch: defaultBranchName } = repository

  await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)

  const currentVersion = await HistoryManager.latestVersion(projectId)
  const currentPaths = await HistoryManager.getPathsAtVersion(projectId, currentVersion)
  const ignores = await createGitIgnore(currentPaths.paths, async path => Buffer.from(
    await HistoryManager.getProjectFileBuffer(projectId, currentVersion, path), 'base64'
  ))

  const limit = pLimit(api.maxConcurrency)
  const blobData = await Promise.all(
    currentPaths.paths.filter(path => !ignores(path)).map((path) =>
      limit(async () => {
        const buffer = await HistoryManager.getProjectFileBuffer(projectId, currentVersion, path)
        const sha = await api.uploadBlob(token, repoFullName, buffer)
        return { path, sha }
      })
    )
  )

  const tree = await api.createTree(token, repoFullName, blobData)
  const initialCommit = await api.createCommit(token, repoFullName, {
    tree,
    message: 'Initial Overleaf import',
  })

  const force = true
  await api.updateBranch(token, repoFullName, defaultBranchName, initialCommit, force)

  return BranchProjectManager.createGroup(projectId, repository, defaultBranchName, {
    lastSyncCommit: initialCommit,
    lastSyncVersion: currentVersion,
  }, userId)
}

export default {
  exportProject,
  getProjectState,
  unlinkRepo,
  importRepo,
  getGitConnState,
  listUserRepos,
  listRepoBranches,
  getUserAndOrgs,
  getMergeOverview,
}
