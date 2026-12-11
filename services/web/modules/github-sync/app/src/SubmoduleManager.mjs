import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import Path from 'node:path/posix'
import Settings from '@overleaf/settings'
import api from './GitHubApiClient.mjs'
import { dependencyKey, resolveSubmoduleTree, submoduleError, inSubmodule } from './SubmoduleTree.mjs'

const operations = new AsyncLocalStorage()
const internalWrites = new AsyncLocalStorage()
export const runSubmoduleWrites = run => internalWrites.run(true, run)
export const isSubmoduleWrite = () => internalWrites.getStore() === true
export const withSubmoduleOperation = (options, run) => operations.run({ ...options, plans: new Map() }, run)

async function accessContext() {
  const context = operations.getStore()
  if (!context) throw submoduleError('Missing GitHub dependency authorization context', 409)
  if (!context.ownerId) {
    const { default: SyncStateManager } = await import('./SyncStateManager.mjs')
    const { default: ProjectGetter } = await import('../../../../app/src/Features/Project/ProjectGetter.mjs')
    const state = await SyncStateManager.getProjectState(context.projectId)
    if (!state?.groupId) throw submoduleError('Re-import this legacy connection to use GitHub submodules', 409)
    const { GitHubSyncProjectGroups } = await import('../models/githubSyncProjectGroups.mjs')
    context.group = await GitHubSyncProjectGroups.findById(state.groupId).lean()
    if (!context.group) throw submoduleError('GitHub project group is missing', 409)
    const root = await ProjectGetter.promises.getProject(context.group.rootProjectId, { owner_ref: 1 })
    if (!root?.owner_ref) throw submoduleError('Project owner is unavailable', 409)
    context.ownerId = root.owner_ref.toString()
  }
  return context
}

export async function prepareSubmodules(token, repo, commit, entries) {
  entries ??= await api.listBlobsAtCommit(token, repo, commit, true)
  if (!entries.some(entry => entry.type === 'commit')) return { roots: [], modules: [], files: new Map() }
  const context = await accessContext()
  const cacheKey = dependencyKey(repo, commit)
  if (context.plans.has(cacheKey)) return context.plans.get(cacheKey)
  let dependencyToken
  const plan = await resolveSubmoduleTree({
    token, repo, commit, entries,
    tempRoot: Settings.path.dumpFolder,
    maxFiles: Settings.maxEntitiesPerProject,
    maxBytes: 6 * Settings.maxUploadSize,
    tokenFor: async () => {
      if (!dependencyToken) {
        const { default: TokenManager } = await import('./TokenManager.mjs')
        dependencyToken = await TokenManager.getUserToken(String(context.ownerId))
      }
      return dependencyToken
    },
  })
  context.plans.set(cacheKey, plan)
  return plan
}

export function assertNoSubmoduleCollision(snapshot, oldRoots, newRoots) {
  for (const path of Object.keys(snapshot)) {
    if (inSubmodule(path, oldRoots)) continue
    if (newRoots.some(root => path === root || path.startsWith(root + '/') || root.startsWith(path + '/'))) {
      throw submoduleError(`Move local files out of ${path} before receiving this GitHub submodule.`, 409)
    }
  }
}

export async function writeSubmoduleFile(projectId, userId, path, file) {
  const { default: EditorController } = await import('../../../../app/src/Features/Editor/EditorController.mjs')
  const temporary = Path.join(Settings.path.dumpFolder, `github-dependency-${randomUUID()}`)
  try {
    await fs.writeFile(temporary, file.content)
    await runSubmoduleWrites(() => EditorController.promises.upsertFileWithPath(
      projectId, '/' + path, temporary, file.linkedFileData, 'github', userId
    ))
  } finally { await fs.rm(temporary, { force: true }) }
}

export async function materializeSubmodules(projectId, userId, plan) {
  for (const [path, file] of plan.files) await writeSubmoduleFile(projectId, userId, path, file)
}
