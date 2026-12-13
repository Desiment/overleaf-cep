import logger from '@overleaf/logger'
import AuthorizationManager from '../../../../app/src/Features/Authorization/AuthorizationManager.mjs'
import GitBridgePATManager from './GitBridgePATManager.mjs'
import { db, ObjectId } from '../../../../app/src/infrastructure/mongodb.mjs'

const permissionChecks = {
  read: AuthorizationManager.promises.canUserReadProject,
  write: AuthorizationManager.promises.canUserWriteProjectContent
}

async function isGitHubLinked(projectId) {
  const id = new ObjectId(String(projectId))
  // Check persisted linkage on every request, not the age of the PAT, GitHub
  // credentials or the optional Sync module's enable flag. Legacy connections
  // have a state but no group. No GitHub API calls or credentials are needed.
  const state = await db.githubSyncProjectStates.findOne(
    { projectId: id }, { projection: { _id: 1 } }
  )
  if (state) return true

  // Do not open an alternative access path for partially missing group state.
  const project = await db.projects.findOne(
    { _id: id }, { projection: { githubSyncRootProjectId: 1 } }
  )
  if (project?.githubSyncRootProjectId) return true
  const group = await db.githubSyncProjectGroups.findOne(
    { rootProjectId: id }, { projection: { _id: 1 } }
  )
  return Boolean(group)
}

export default function ensureTokenProjectAccess(permission) {
  const checkPermission = permissionChecks[permission]
  if (!checkPermission) {
    throw new Error(`Invalid permission: ${permission}`)
  }

  return async function (req, res, next) {
    try {
      const projectId = req.params.project_id
      if (!projectId) return res.sendStatus(400)

      const header = req.headers.authorization || ''
      const [scheme, token] = header.trim().split(/\s+/, 2)
      if (scheme?.toLowerCase() !== 'bearer' || !token) {
        return res.sendStatus(401)
      }

      const userId = await GitBridgePATManager.getUserId(token)
      if (!userId) return res.sendStatus(401)

      const allowed = await checkPermission(userId, projectId, null)

      if (!allowed) return res.sendStatus(403)

      if (await isGitHubLinked(projectId)) return res.sendStatus(403)

      req.user_id = userId
      return next()
    } catch (err) {
      logger.error({ err }, 'Failed to check personal access token')
      return res.sendStatus(500)
    }
  }
}
