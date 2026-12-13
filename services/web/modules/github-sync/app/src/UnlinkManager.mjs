import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import { db, ObjectId } from '../../../../app/src/infrastructure/mongodb.mjs'
import LockManager from '../../../../app/src/infrastructure/LockManager.mjs'
import DocumentUpdaterHandler from '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs'
import EditorRealTimeController from '../../../../app/src/Features/Editor/EditorRealTimeController.mjs'
import SyncStateManager from './SyncStateManager.mjs'
import BranchProjectManager from './BranchProjectManager.mjs'
import { unlinkGroup } from './GroupLifecycle.mjs'

const locks = LockManager.withTimeout(600)
const fail = (message, status = 409) => Object.assign(new Error(message), { status })

async function ownedState(userId, projectId) {
  const project = await ProjectGetter.promises.getProject(projectId, { owner_ref: 1, githubSyncRootProjectId: 1 })
  if (!userId || !project || String(project.owner_ref) !== String(userId)) throw fail('Only the owner can unlink this project.', 403)
  const state = await SyncStateManager.getProjectState(projectId)
  if (!state) throw fail('This project is not connected to GitHub.')
  if (!state.groupId && project.githubSyncRootProjectId) throw fail('This branch has no valid GitHub group; independent unlink is refused.')
  return state
}

// Local data only. Unlink must remain available without a GitHub account or
// repository access and must never implicitly import an unopened branch.
export async function plan(userId, projectId) {
  const state = await ownedState(userId, projectId)
  const branches = state.groupId ? await BranchProjectManager.listBranches(projectId)
    : [{ projectId, defaultBranchName: state.defaultBranchName }]
  return {
    repoFullName: state.repoFullName,
    branches: branches.map(branch => ({ projectId: String(branch.projectId), branchName: branch.defaultBranchName })),
  }
}

export async function unlink(userId, projectId, selection, options) {
  const { confirmed, keepProjectId, expectedProjectIds } = selection || {}
  if (confirmed !== true || typeof keepProjectId !== 'string' || !/^[a-f0-9]{24}$/i.test(keepProjectId) ||
    !Array.isArray(expectedProjectIds) || !expectedProjectIds.length ||
    expectedProjectIds.some(value => typeof value !== 'string' || !/^[a-f0-9]{24}$/i.test(value)) ||
    new Set(expectedProjectIds).size !== expectedProjectIds.length) {
    throw fail('Choose one branch and explicitly confirm the displayed branch list.', 400)
  }
  const state = await ownedState(userId, projectId)
  if (state.groupId) return unlinkGroup(projectId, state.groupId, userId, keepProjectId, expectedProjectIds, options)
  return locks.promises.runWithLock('githubGroupLifecycle', `legacy:${projectId}`, async () => {
    const current = await ownedState(userId, projectId)
    if (current.groupId || keepProjectId !== String(projectId) || expectedProjectIds.length !== 1 || expectedProjectIds[0] !== String(projectId)) {
      throw fail('The branch selection changed. Review it and confirm again.')
    }
    try {
      await DocumentUpdaterHandler.promises.pauseProjectWrites(projectId)
      await EditorRealTimeController.emitToRoom(projectId, 'githubSync:pause')
      await db.projects.updateOne({ _id: new ObjectId(String(projectId)) }, { $set: { readOnlyDependencyPaths: current.submodulePaths || [] } })
      await db.githubSyncProjectStates.deleteMany({ projectId: new ObjectId(String(projectId)) })
      return { projectId: String(projectId) }
    } finally {
      await DocumentUpdaterHandler.promises.resumeProjectWrites(projectId)
    }
  })
}
