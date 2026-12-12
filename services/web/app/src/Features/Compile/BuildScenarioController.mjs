import { expressify } from '@overleaf/promise-utils'
import { parseReq, z, zz } from '@overleaf/validation-tools'
import AuthorizationManager from '../Authorization/AuthorizationManager.mjs'
import SessionManager from '../Authentication/SessionManager.mjs'
import TokenAccessHandler from '../TokenAccess/TokenAccessHandler.mjs'
import * as Scenarios from './BuildScenarioManager.mjs'
import { BuildScenarioError } from './BuildScenarioError.mjs'

const params = z.strictObject({ Project_id: zz.objectId() })
const getSchema = z.object({ params })
const saveSchema = z.object({ params, body: Scenarios.settingsBodySchema })
const selectSchema = z.object({ params, body: z.strictObject({ scenarioId: Scenarios.scenarioIdSchema }) })

const handle = operation => expressify(async (req, res) => {
  try { await operation(req, res) }
  catch (error) {
    if (!(error instanceof BuildScenarioError)) throw error
    res.status(error.status).json({ message: error.message })
  }
})

async function canEdit(req, projectId, userId) {
  const allowed = await AuthorizationManager.promises.canUserWriteProjectContent(
    userId, projectId, TokenAccessHandler.getRequestToken(req, projectId)
  )
  if (!allowed) return false
  if (process.env.GITHUB_SYNC_ENABLED?.toLowerCase() === 'true') {
    const { getWritePolicy } = await import('../../../../modules/github-sync/app/src/BranchWritePolicy.mjs')
    try { return !(await getWritePolicy(projectId)).protected }
    catch { return false } // unavailable protection state cannot grant editing
  }
  return true
}

export default {
  get: handle(async (req, res) => {
    Scenarios.assertEnabled()
    const { params: { Project_id: projectId } } = parseReq(req, getSchema)
    const userId = SessionManager.getLoggedInUserId(req.session)
    res.json({
      ...await Scenarios.getSettings(projectId, userId),
      canEdit: await canEdit(req, projectId, userId), canSelect: Boolean(userId),
    })
  }),
  save: handle(async (req, res) => {
    Scenarios.assertEnabled()
    const { params: { Project_id: projectId }, body } = parseReq(req, saveSchema)
    const userId = SessionManager.getLoggedInUserId(req.session)
    if (!await canEdit(req, projectId, userId)) return res.sendStatus(403)
    res.json(await Scenarios.saveSettings(projectId, userId, body))
  }),
  select: handle(async (req, res) => {
    Scenarios.assertEnabled()
    const { params: { Project_id: projectId }, body } = parseReq(req, selectSchema)
    res.json(await Scenarios.selectScenario(projectId, SessionManager.getLoggedInUserId(req.session), body.scenarioId))
  }),
}
