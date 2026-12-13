import Settings from '@overleaf/settings'
import { z } from '@overleaf/validation-tools'
import { db, ObjectId } from '../../infrastructure/mongodb.mjs'
import LockManager from '../../infrastructure/LockManager.mjs'
import ProjectGroupHandler from '../Project/ProjectGroupHandler.mjs'
import { BuildScenarioError } from './BuildScenarioError.mjs'

const locks = LockManager.withTimeout(600)
const id = value => new ObjectId(String(value))
const failure = (status, message) => new BuildScenarioError(status, message)
export const scenarioIdSchema = z.union([z.literal('standard'), z.uuid()])
const directory = z.string().max(512).refine(value => value === '.' || (
  value.length > 0 && !/[\\\x00-\x1f\x7f]/.test(value) &&
  value.split('/').every(part => part && part !== '.' && part !== '..')
), 'Use a directory relative to the snapshot root')
export const scenarioSchema = z.strictObject({
  id: scenarioIdSchema,
  name: z.string().trim().min(1).max(80),
  script: z.string().refine(value => value.trim().length > 0 &&
    !value.includes('\0') && Buffer.byteLength(value) <= 65536,
  'A script must contain 1–65536 bytes of shell code').optional(),
  outputdir: directory,
  auxdir: directory,
}).refine(value => value.id === 'standard' ? value.script === undefined : value.script !== undefined,
  'Only the standard scenario may omit its script')
export const settingsBodySchema = z.strictObject({
  version: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1),
  scenarios: z.array(scenarioSchema).min(1).max(32),
}).refine(value => value.scenarios.filter(s => s.id === 'standard').length === 1 &&
  new Set(value.scenarios.map(s => s.id)).size === value.scenarios.length &&
  new Set(value.scenarios.map(s => s.name)).size === value.scenarios.length &&
  Buffer.byteLength(JSON.stringify(value.scenarios)) <= 1024 * 1024,
  'Keep one standard scenario, unique IDs and names, and at most 1 MiB of settings')

export function assertEnabled() {
  if (Settings.enableSnapshotBuilds !== true) {
    throw failure(404, 'Snapshot build scenarios are not enabled')
  }
}

function defaults() {
  return { version: 0, scenarios: [
    { id: 'standard', name: 'latexmk', outputdir: '.', auxdir: '.' },
  ] }
}

async function load(projectId, userId) {
  const rootId = await ProjectGroupHandler.getRootProjectId(projectId)
  const project = await db.projects.findOne({ _id: id(rootId) }, { projection: {
    githubSyncRootProjectId: 1, buildSettings: 1,
    ...(userId ? { [`buildSelections.${id(userId)}`]: 1 } : {}),
  } })
  if (!project || project.githubSyncRootProjectId) {
    throw failure(409, 'Project authority changed. Reload the project.')
  }
  const settings = project.buildSettings || defaults()
  return { rootId, ...settings, selectedId: project.buildSelections?.[String(userId)] || 'standard' }
}

// Serialize with branch removal/unlink, which can transfer root authority.
async function withSettingsLock(projectId, operation) {
  const state = await db.githubSyncProjectStates.findOne(
    { projectId: id(projectId) }, { projection: { groupId: 1 } }
  )
  return locks.promises.runWithLock(
    state ? 'githubGroupLifecycle' : 'buildScenarios',
    String(state?.groupId || projectId), operation
  )
}

export async function getSettings(projectId, userId) {
  assertEnabled()
  const { rootId, ...settings } = await load(projectId, userId)
  return settings
}

export async function saveSettings(projectId, userId, input) {
  assertEnabled()
  const { version, scenarios } = settingsBodySchema.parse(input)
  return withSettingsLock(projectId, async () => {
    const current = await load(projectId, userId)
    if (version !== current.version) throw failure(409, 'Build scenarios changed. Reload before saving.')
    const result = await db.projects.updateOne({
      _id: id(current.rootId), githubSyncRootProjectId: { $exists: false },
      ...(version === 0 ? { $or: [{ 'buildSettings.version': 0 }, { buildSettings: { $exists: false } }] }
        : { 'buildSettings.version': version }),
    }, { $set: { buildSettings: { version: version + 1, scenarios } } })
    if (result.matchedCount !== 1) throw failure(409, 'Build scenarios changed. Reload before saving.')
    return { version: version + 1, scenarios, selectedId: current.selectedId }
  })
}

export async function selectScenario(projectId, userId, scenarioId) {
  assertEnabled()
  if (!userId) throw failure(403, 'Sign in to remember a build scenario')
  scenarioId = scenarioIdSchema.parse(scenarioId)
  return withSettingsLock(projectId, async () => {
    const current = await load(projectId, userId)
    if (!current.scenarios.some(s => s.id === scenarioId)) {
      throw failure(409, 'This build scenario no longer exists. Reload the list.')
    }
    const result = await db.projects.updateOne({
      _id: id(current.rootId), githubSyncRootProjectId: { $exists: false },
    }, { $set: { [`buildSelections.${id(userId)}`]: scenarioId } })
    if (result.matchedCount !== 1) throw failure(409, 'Project authority changed. Reload the project.')
    return { selectedId: scenarioId }
  })
}

// Only persisted scripts reach CLSI. A read-only user's compile body cannot
// supply shell code or overwrite shared settings.
export async function resolveBuild(projectId, userId, rootFile) {
  const settings = await getSettings(projectId, userId)
  const scenario = settings.scenarios.find(s => s.id === settings.selectedId)
  if (!scenario) throw failure(409, 'The selected build scenario was removed. Choose another scenario.')
  const { script, outputdir, auxdir } = scenarioSchema.parse(scenario)
  return { rootFile, outputdir, auxdir, ...(script === undefined ? {} : { script }) }
}
