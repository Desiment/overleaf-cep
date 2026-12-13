import { expressify } from '@overleaf/promise-utils'
import logger from '@overleaf/logger'
import OError from '@overleaf/o-error'
import HttpErrorHandler from '../../../../app/src/Features/Errors/HttpErrorHandler.mjs'
import SessionManager from '../../../../app/src/Features/Authentication/SessionManager.mjs'
import Csrf from '../../../../app/src/infrastructure/Csrf.mjs'
import GitHubSyncHandler from './GitHubSyncHandler.mjs'
import TokenManager from './TokenManager.mjs'
import api from './GitHubApiClient.mjs'
import BranchProjectManager from './BranchProjectManager.mjs'
import SyncStateManager from './SyncStateManager.mjs'
import * as GlobalSync from './GlobalSync.mjs'
import * as UnlinkManager from './UnlinkManager.mjs'
import { doGitMerge, switchProjectBranch, acceptRewrittenHistory } from './GitMerge.mjs'
import { InvalidTokenError, GitNotLinkedError, AlreadyExistsError } from './GitSyncErrors.mjs'

async function getConnectionStatus(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)

  try {
    const isConnected = await GitHubSyncHandler.getGitConnState(userId)
    res.json(isConnected)
  } catch (err) {
    const info = OError.getFullInfo(err)
    const errStatus  = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ info }, "failed to check user connection")
    return res.status(errStatus).json({ message: err.message })
  }
}

async function getProjectState(req, res) {
  const { project_id: projectId } = req.params
  const userId = SessionManager.getLoggedInUserId(req.session)

  try {
    const pss = await GitHubSyncHandler.getProjectState(userId, projectId)
    return res.json(pss)
  } catch (err) {
    const info = OError.getFullInfo(err)
    const errStatus  = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ info }, "failed get project sync state")
    return res.status(errStatus).json({ message: err.message })
  }
}

async function getUserAndOrgs(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const userAndOrgs = await GitHubSyncHandler.getUserAndOrgs(userId)
  res.json(userAndOrgs)
}
async function listUserRepos(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)

  try {
    const repos = await GitHubSyncHandler.listUserRepos(userId)
    res.json({ repos })

  } catch (err) {
    if (err instanceof InvalidTokenError) {
      return res.json(null)
    }
    const info = OError.getFullInfo(err)
    const errStatus  = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ userId, info }, 'Failed to get repositories list')
    return res.status(errStatus).json({ message: err.message })
  }
}

async function listRepoBranches(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const { repo: repoFullName } = req.query

  if (typeof repoFullName !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(repoFullName)) {
    return res.status(400).json({ message: 'Invalid repository name' })
  }

  try {
    const branches = await GitHubSyncHandler.listRepoBranches(userId, repoFullName)
    res.json({ branches })
  } catch (err) {
    const info = OError.getFullInfo(err)
    const errStatus = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ userId, repoFullName, info }, 'Failed to get repository branches')
    return res.status(errStatus).json({ message: err.message })
  }
}

async function getMergeOverview(req, res) {
  const { project_id: projectId } = req.params
  const userId = SessionManager.getLoggedInUserId(req.session)
  try {
    const commitsAndStatus = await GitHubSyncHandler.getMergeOverview(userId, projectId)
    res.json(commitsAndStatus)

  } catch (err) {
    const info = OError.getFullInfo(err)
    const errStatus  = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ info, projectId }, 'Error listing commits since last sync')
    return res.status(errStatus).json({ message: err.message })
  }
}

// Import a GitHub repository as a new project
async function importRepo(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const { name, fullName, defaultBranchName } = req.body

  try {
    const projectId = await GitHubSyncHandler.importRepo(userId, name, fullName, defaultBranchName)
    res.json({ projectId })
  } catch (error) {
    logger.error({ error, userId }, 'Failed to import git repository from server')
    res.status(error.status || 500).json({ message: error.message })
  }
}

// Redirect user to Git server OAuth2 authorization URL
async function oauth2(req, res) {
  const oauth2Url = api.getOAuth2Url()
  oauth2Url.searchParams.append('state', req.csrfToken())
  res.redirect(oauth2Url.toString())
}

// callback
async function oauth2Callback(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const { code, state } = req.query

  try {
    await Csrf.promises.validateToken(state, req.session)
  } catch {
    HttpErrorHandler.forbidden(req, res, 'Invalid CSRF token')
    return
  }

  let token
  try {
    token = await api.exchangeCodeForToken(code)
    if (!token) {
      HttpErrorHandler.badRequest(req, res, 'Failed to obtain access token from Git server')
      return
    }
  } catch (error) {
    const info = OError.getFullInfo(err)
    logger.error(OError.getFullStack(err))
    logger.error({ info, userId }, 'Failed to obtain access token from Git server')
    HttpErrorHandler.badRequest(req, res, error.message || 'Bad request')
    return
  }

  try {
    await TokenManager.saveUserToken(userId, token)
  } catch (err) {
    const info = OError.getFullInfo(err)
    const errStatus  = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ info, userId }, 'Error saving user token')
    HttpErrorHandler.handleErrorByStatusCode(req, res, err, errStatus)
    return
  }

  // Save success message in session to display on redirect
  req.session.projectSyncSuccessMessage =
    req.i18n.translate('github_successfully_linked_description')
  res.redirect('/user/settings?oauth-complete=github#project-sync')
}

// Unlink user's Git server account
async function unlink(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  try {
    await TokenManager.removeUserToken(userId)
  } catch (err) {
    const info = OError.getFullInfo(err)
    const errStatus  = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ info, projectId }, 'Error removing user credentials')
    return res.status(errStatus).json({ message: err.message })
  }
  res.sendStatus(200)
}

// Export project to Git server
// Expected req.body:
//   name (string): repository name
//   description (string, optional): repository description
//   isPublic (boolean, optional): if true, the repository is public
//   org (string, optional): if provided, repository will be created under this organization

async function exportProject(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const { project_id: projectId } = req.params

  try {
    await GitHubSyncHandler.exportProject(userId, projectId, req.body)

  } catch (err) {
    const info = OError.getFullInfo(err)
    const errStatus  = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ info, projectId }, 'Error exporting project')
    let key = 'github_validation_check'
    if (err instanceof AlreadyExistsError) key = 'github_validation_name_exists'
    else if (errStatus === 401 || errStatus === 403) key = 'github_validation_check_auth'
    return res.status(errStatus).json({ key, message: err.message })
  }
  res.sendStatus(200)
}

async function gitMerge(req, res) {
  const { project_id: projectId } = req.params
  try {
    const userId = SessionManager.getLoggedInUserId(req.session)
    const commitMessage =  req.body?.message || 'Updates from Overleaf'
    const claimConflictIsResolved = req.body?.claimConflictIsResolved === true

    const mergeResult = await doGitMerge(userId, projectId, commitMessage, claimConflictIsResolved)

    res.json(mergeResult)
  } catch (err) {
    const info = OError.getFullInfo(err)
    const errStatus  = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ info, projectId }, 'Error syncing project to GitHub')
    return res.status(err.status || errStatus).json({ message: err.message, code: err.code })
  }
}

async function acceptHistory(req, res) {
  if (req.body?.confirmed !== true) return res.status(400).json({ message: 'Explicit confirmation is required.' })
  try {
    res.json(await acceptRewrittenHistory(
      SessionManager.getLoggedInUserId(req.session), req.params.project_id,
      req.body.message || 'Accept rewritten GitHub history', req.body.expectedHead
    ))
  } catch (error) {
    res.status(error.status || OError.getFullInfo(error)?.status || 500).json({ message: error.message, code: error.code })
  }
}

async function globalSyncPlan(req, res) {
  try {
    res.json(await GlobalSync.plan(SessionManager.getLoggedInUserId(req.session), req.params.project_id))
  } catch (error) {
    res.status(error.status || OError.getFullInfo(error)?.status || 500).json({ message: error.message, code: error.code })
  }
}

async function globalSyncBranch(req, res) {
  try {
    res.json(await GlobalSync.syncBranch(SessionManager.getLoggedInUserId(req.session), req.params.project_id, req.body?.branchName, req.body?.message))
  } catch (error) {
    res.status(error.status || OError.getFullInfo(error)?.status || 500).json({ message: error.message, code: error.code })
  }
}

async function deleteRemovedBranch(req, res) {
  if (req.body?.confirmed !== true || typeof req.body?.targetProjectId !== 'string' || !/^[a-f0-9]{24}$/i.test(req.body.targetProjectId) || typeof req.body?.branchName !== 'string') {
    return res.status(400).json({ message: 'Confirm a specific branch before deleting its Overleaf representation.' })
  }
  try {
    res.json(await GlobalSync.deleteBranch(
      SessionManager.getLoggedInUserId(req.session), req.params.project_id,
      req.body.targetProjectId, req.body.branchName,
      { deleterUser: SessionManager.getSessionUser(req.session), ipAddress: req.ip, deletedReason: 'user' }
    ))
  } catch (error) {
    res.status(error.status || OError.getFullInfo(error)?.status || 500).json({ message: error.message, code: error.code })
  }
}

async function changeBranch(req, res) {
  const { project_id: projectId } = req.params
  const userId = SessionManager.getLoggedInUserId(req.session)
  const { branchName } = req.body || {}

  try {
    const current = await SyncStateManager.getProjectState(projectId)
    if (current?.groupId) {
      const targetProjectId = await BranchProjectManager.getOrImportBranch(userId, projectId, branchName)
      return res.json({ projectId: targetProjectId.toString() })
    }
    const state = await switchProjectBranch(userId, projectId, branchName)
    res.json(state)
  } catch (err) {
    const info = OError.getFullInfo(err)
    const errStatus = info?.status || err.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ info, projectId, userId }, 'Error changing GitHub sync branch')
    return res.status(errStatus).json({ message: err.message })
  }
}

async function listProjectBranches(req, res) {
  const { project_id: projectId } = req.params
  const userId = SessionManager.getLoggedInUserId(req.session)
  try {
    res.json(await BranchProjectManager.getBranchesForUser(userId, projectId))
  } catch (err) {
    res.status(err.status || 500).json({ message: err.message })
  }
}

async function listArchivedDocuments(req, res) {
  const { listDocuments } = await import('./DocumentArchive.mjs')
  res.json({ documents: await listDocuments(req.params.project_id) })
}

async function getGitGraph(req, res) {
  const { project_id: projectId, sha } = req.params
  if (sha && !/^[a-f0-9]{40}$/i.test(sha)) return res.sendStatus(400)
  const userId = SessionManager.getLoggedInUserId(req.session)
  try {
    const graph = await import('./GitGraph.mjs')
    res.set('Cache-Control', 'no-store')
    res.json(
      sha
        ? await graph.getCommitDetails(userId, projectId, sha)
        : await graph.getGraph(userId, projectId)
    )
  } catch (err) {
    if (err instanceof InvalidTokenError) {
      return res.status(401).json({ code: 'github_auth_required' })
    }
    const status = OError.getFullInfo(err)?.status || err.status || 500
    res.status(status).json({ message: 'GitHub graph is unavailable' })
  }
}

async function getArchivedDocument(req, res) {
  const { project_id: projectId, doc_id: docId } = req.params
  if (!/^[a-f0-9]{24}$/i.test(docId)) return res.sendStatus(400)
  const { getDocument } = await import('./DocumentArchive.mjs')
  try {
    res.json(await getDocument(projectId, docId))
  } catch (err) {
    if (err.status === 404) return res.sendStatus(404)
    throw err
  }
}

async function getUnlinkPlan(req, res) {
  try {
    res.json(await UnlinkManager.plan(SessionManager.getLoggedInUserId(req.session), req.params.project_id))
  } catch (error) {
    res.status(error.status || 500).json({ message: error.message })
  }
}

// Unlink the project locally; account credentials are deliberately untouched.
async function unlinkRepo(req, res) {
  const { project_id: projectId } = req.params
  const userId = SessionManager.getLoggedInUserId(req.session)
  try {
    return res.json(await UnlinkManager.unlink(userId, projectId, req.body, {
      deleterUser: SessionManager.getSessionUser(req.session), ipAddress: req.ip, deletedReason: 'user',
    }))
  } catch (err) {
    const info = OError.getFullInfo(err)
    const errStatus  = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ info, projectId }, 'Error unlinking repo from project')
    return res.status(err.status || errStatus).json({ message: err.message })
  }
}
export default {
  getUnlinkPlan: expressify(getUnlinkPlan),
  globalSyncPlan: expressify(globalSyncPlan),
  globalSyncBranch: expressify(globalSyncBranch),
  deleteRemovedBranch: expressify(deleteRemovedBranch),
  getGitGraph: expressify(getGitGraph),
  getConnectionStatus: expressify(getConnectionStatus),
  getProjectState: expressify(getProjectState),
  oauth2: expressify(oauth2),
  unlink: expressify(unlink),
  getUserAndOrgs: expressify(getUserAndOrgs),
  oauth2Callback: expressify(oauth2Callback),
  listUserRepos: expressify(listUserRepos),
  listRepoBranches: expressify(listRepoBranches),
  importRepo: expressify(importRepo),
  exportProject: expressify(exportProject),
  getMergeOverview: expressify(getMergeOverview),
  gitMerge: expressify(gitMerge),
  acceptHistory: expressify(acceptHistory),
  changeBranch: expressify(changeBranch),
  listProjectBranches: expressify(listProjectBranches),
  listArchivedDocuments: expressify(listArchivedDocuments),
  getArchivedDocument: expressify(getArchivedDocument),
  unlinkRepo: expressify(unlinkRepo),
}
