import { db, ObjectId } from '../../../../app/src/infrastructure/mongodb.mjs'
import LockManager from '../../../../app/src/infrastructure/LockManager.mjs'
import { runGroupLifecycle } from '../../../../app/src/Features/Project/ProjectLifecycleContext.mjs'
import DocumentUpdaterHandler from '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs'
import EditorRealTimeController from '../../../../app/src/Features/Editor/EditorRealTimeController.mjs'
import { SHARED_PROJECT_FIELDS } from '../../../../app/src/Features/Project/ProjectGroupHandler.mjs'
import TokenGenerator from '../../../../app/src/Features/TokenGenerator/TokenGenerator.mjs'

const locks = LockManager.withTimeout(600)
const id = value => new ObjectId(String(value))
const fail = message => Object.assign(new Error(message), { status: 409 })

function manifestFor(group, states) {
  const projectIds = states.map(state => String(state.projectId))
  const rootProjectId = String(group.rootProjectId)
  if (!projectIds.includes(rootProjectId) || new Set(projectIds).size !== projectIds.length) {
    throw fail('The GitHub project group has incomplete branch records.')
  }
  return { groupId: String(group._id), rootProjectId, projectIds }
}

function sameMembers(left, right) {
  return left.length === right.length && new Set(left).size === left.length &&
    new Set(right).size === right.length && left.every(value => right.includes(value))
}

async function loadGroup(groupId) {
  const group = await db.githubSyncProjectGroups.findOne({ _id: id(groupId) })
  if (!group) throw fail('The GitHub project group is missing.')
  const states = await db.githubSyncProjectStates.find({ groupId: group._id }).toArray()
  return { group, manifest: manifestFor(group, states) }
}

async function withGroupLock(groupId, operation) {
  return locks.promises.runWithLock('githubGroupLifecycle', String(groupId), operation)
}

async function loadActiveGroup(groupId) {
  const { group, manifest } = await loadGroup(groupId)
  const projects = await db.projects.find({ _id: { $in: manifest.projectIds.map(id) } }).toArray()
  const root = projects.find(project => String(project._id) === manifest.rootProjectId)
  if (!root || projects.length !== manifest.projectIds.length || root.githubSyncRootProjectId ||
    projects.some(project => String(project._id) !== manifest.rootProjectId && String(project.githubSyncRootProjectId) !== manifest.rootProjectId)) {
    throw fail('All branches must be available with valid authority before changing the group.')
  }
  const children = await db.projects.find({ githubSyncRootProjectId: id(manifest.rootProjectId) }, { projection: { _id: 1 } }).toArray()
  if (!sameMembers(children.map(project => String(project._id)), manifest.projectIds.filter(value => value !== manifest.rootProjectId))) {
    throw fail('The GitHub project group has unregistered branches.')
  }
  return { group, manifest, root }
}

async function newSharingTokens() {
  const { token, numericPrefix } = TokenGenerator.readAndWriteToken()
  return {
    readOnly: await TokenGenerator.promises.generateUniqueReadOnlyToken(),
    readAndWrite: token, readAndWritePrefix: numericPrefix,
  }
}

async function copyRootAuthority(root, nextRootId, tagIds) {
  const shared = {}
  const unset = { githubSyncRootProjectId: 1 }
  for (const field of [...SHARED_PROJECT_FIELDS, 'name', 'archived', 'trashed', 'deletedByExternalDataSource']) {
    if (Object.hasOwn(root, field)) shared[field] = root[field]
    else unset[field] = 1
  }
  // Transfer authority only, never branch files, rootDoc_id or history.
  await db.projects.updateOne({ _id: id(nextRootId) }, { $set: shared, $unset: unset })
  await db.projectInvites.updateMany({ projectId: root._id }, { $set: { projectId: id(nextRootId) } })
  if (tagIds.length) await db.tags.updateMany({ _id: { $in: tagIds } }, { $addToSet: { project_ids: id(nextRootId) } })
}

// Keep group/state records during soft deletion, as for existing single-project
// Sync. They remain inaccessible without their Project/ACL records. A small
// membership manifest on EACH deleted project lets restoration start from any
// member and detect an incomplete/expired group before restoring anything.
export async function deleteGroup(projectId, groupId, options) {
  return withGroupLock(groupId, async () => {
    const { manifest } = await loadGroup(groupId)
    if (!manifest.projectIds.includes(String(projectId))) throw fail('Project is not a member of this group.')
    const projects = await db.projects.find({ _id: { $in: manifest.projectIds.map(id) } }).toArray()
    const root = projects.find(project => String(project._id) === manifest.rootProjectId)
    if (!root || projects.length !== manifest.projectIds.length || root.githubSyncRootProjectId) {
      throw fail('All branches must be available before deleting this group.')
    }
    for (const project of projects) {
      if (String(project._id) !== manifest.rootProjectId && String(project.githubSyncRootProjectId) !== manifest.rootProjectId) {
        throw fail('The GitHub branch authority does not match the group.')
      }
    }
    const children = await db.projects.find({ githubSyncRootProjectId: id(manifest.rootProjectId) }, { projection: { _id: 1 } }).toArray()
    if (!sameMembers(children.map(project => String(project._id)), manifest.projectIds.filter(value => value !== manifest.rootProjectId))) {
      throw fail('The GitHub project group has unregistered branches.')
    }
    const { default: ProjectDeleter } = await import('../../../../app/src/Features/Project/ProjectDeleter.mjs')
    const paused = []
    try {
      for (const branchId of manifest.projectIds) {
        await DocumentUpdaterHandler.promises.pauseProjectWrites(branchId)
        paused.push(branchId)
        await EditorRealTimeController.emitToRoom(branchId, 'githubSync:pause')
      }
      return await runGroupLifecycle({ ...manifest, recovery: manifest, access: root, deletedAt: new Date() }, async () => {
        // Children still need the root ACL while their ordinary deletion runs.
        let result
        for (const branchId of [...manifest.projectIds.filter(value => value !== manifest.rootProjectId), manifest.rootProjectId]) {
          result = await ProjectDeleter.promises.deleteProject(branchId, options)
        }
        return result
      })
    } finally {
      await Promise.all(paused.map(branchId => DocumentUpdaterHandler.promises.resumeProjectWrites(branchId)))
    }
  })
}

async function checkRecovery(manifest) {
  const { group, manifest: current } = await loadGroup(manifest.groupId)
  if (current.rootProjectId !== manifest.rootProjectId || !sameMembers(current.projectIds, manifest.projectIds)) {
    throw fail('The saved GitHub group no longer matches its branch records.')
  }
  const active = await db.projects.find({ _id: { $in: manifest.projectIds.map(id) } }, { projection: { _id: 1 } }).toArray()
  if (active.length) throw fail('Some branches in this group are already active. No group restoration or expiration was started.')
  const deleted = await db.deletedProjects.find({ 'deleterData.deletedProjectId': { $in: manifest.projectIds.map(id) } }).toArray()
  if (deleted.length !== manifest.projectIds.length || deleted.some(record =>
    !record.project || record.githubSyncGroup?.groupId !== manifest.groupId ||
    String(record.project._id) !== String(record.deleterData.deletedProjectId) ||
    record.githubSyncGroup?.rootProjectId !== manifest.rootProjectId ||
    !sameMembers(record.githubSyncGroup?.projectIds || [], manifest.projectIds)
  )) {
    throw fail('Some branches are missing or have expired. The complete group cannot be restored or expired together.')
  }
  if (!sameMembers(deleted.map(record => String(record.project._id)), manifest.projectIds)) {
    throw fail('The deleted branch identities do not match the saved group.')
  }
  for (const { project } of deleted) {
    if (String(project._id) === manifest.rootProjectId
      ? Boolean(project.githubSyncRootProjectId)
      : String(project.githubSyncRootProjectId) !== manifest.rootProjectId) {
      throw fail('The deleted branch authority does not match the saved group.')
    }
  }
  return { group, deleted }
}

export async function restoreGroup(manifest, options = {}) {
  return withGroupLock(manifest.groupId, async () => {
    const { deleted } = await checkRecovery(manifest)
    const previousOwner = deleted.find(record => String(record.project._id) === manifest.rootProjectId).project.owner_ref
    const { default: ProjectDeleter } = await import('../../../../app/src/Features/Project/ProjectDeleter.mjs')
    return runGroupLifecycle(manifest, async () => {
      const restored = await ProjectDeleter.promises.undeleteProject(manifest.rootProjectId, options)
      for (const branchId of manifest.projectIds.filter(value => value !== manifest.rootProjectId)) {
        await ProjectDeleter.promises.undeleteProject(branchId, options)
      }
      // An administrative ownership change must not reuse the former owner's
      // authorization for first imports. Existing branches remain available.
      if (options.userId && String(options.userId) !== String(previousOwner)) {
        await db.githubSyncProjectGroups.updateOne({ _id: id(manifest.groupId) }, { $unset: { importUserId: 1 } })
      }
      return restored
    })
  })
}

export async function expireGroup(manifest) {
  return withGroupLock(manifest.groupId, async () => {
    await checkRecovery(manifest)
    const { default: ProjectDeleter } = await import('../../../../app/src/Features/Project/ProjectDeleter.mjs')
    return runGroupLifecycle(manifest, async () => {
      for (const branchId of [...manifest.projectIds.filter(value => value !== manifest.rootProjectId), manifest.rootProjectId]) {
        await ProjectDeleter.promises.expireDeletedProject(branchId)
      }
      // Also clean up when the optional module's expiration hook is disabled.
      await db.githubSyncProjectStates.deleteMany({ groupId: id(manifest.groupId) })
      await db.githubSyncProjectGroups.deleteOne({ _id: id(manifest.groupId) })
    })
  })
}

// Used only after a fresh GitHub listing and explicit owner confirmation. Unlike
// whole-group deletion, this tombstone restores as an unlinked standalone project.
export async function deleteRemovedBranch(projectId, groupId, userId, options) {
  return withGroupLock(groupId, async () => {
    const { manifest, root } = await loadActiveGroup(groupId)
    const targetId = String(projectId)
    if (!manifest.projectIds.includes(targetId)) throw fail('Project is not a member of this group.')
    if (String(root.owner_ref) !== String(userId)) throw Object.assign(new Error('Only the owner can remove a branch.'), { status: 403 })
    const remaining = manifest.projectIds.filter(value => value !== targetId)
    const replacingRoot = targetId === manifest.rootProjectId && remaining.length > 0
    const nextRootId = replacingRoot ? remaining[0] : remaining.length ? manifest.rootProjectId : null
    // The remaining group's existing share links keep working. Give the removed
    // root new links in its standalone snapshot, avoiding duplicate live tokens
    // if it is restored later. Children already have their own distinct tokens.
    let replacementTokens
    let tagIds = []
    if (replacingRoot) {
      replacementTokens = await newSharingTokens()
      tagIds = (await db.tags.find({ project_ids: id(targetId) }, { projection: { _id: 1 } }).toArray()).map(tag => tag._id)
    }
    const { default: ProjectDeleter } = await import('../../../../app/src/Features/Project/ProjectDeleter.mjs')
    const paused = []
    try {
      for (const branchId of manifest.projectIds) {
        await DocumentUpdaterHandler.promises.pauseProjectWrites(branchId)
        paused.push(branchId)
        await EditorRealTimeController.emitToRoom(branchId, 'githubSync:pause')
      }
      await runGroupLifecycle({ projectIds: [targetId], access: root, standalone: true, replacementTokens }, () =>
        ProjectDeleter.promises.deleteProject(targetId, options)
      )
      if (replacingRoot) {
        await copyRootAuthority(root, nextRootId, tagIds)
        await db.projects.updateMany({ githubSyncRootProjectId: id(targetId) }, { $set: { githubSyncRootProjectId: id(nextRootId) } })
        await db.githubSyncProjectGroups.updateOne({ _id: id(groupId) }, { $set: { rootProjectId: id(nextRootId) } })
      }
      await db.githubSyncProjectStates.deleteMany({ projectId: id(targetId), groupId: id(groupId) })
      if (!remaining.length) await db.githubSyncProjectGroups.deleteOne({ _id: id(groupId) })
      return { rootProjectId: nextRootId }
    } finally {
      await Promise.all(paused.map(branchId => DocumentUpdaterHandler.promises.resumeProjectWrites(branchId)))
    }
  })
}

export async function unlinkGroup(projectId, groupId, userId, keepProjectId, expectedProjectIds, options) {
  return withGroupLock(groupId, async () => {
    const { manifest, root } = await loadActiveGroup(groupId)
    if (String(root.owner_ref) !== String(userId)) throw Object.assign(new Error('Only the owner can unlink this project.'), { status: 403 })
    if (!manifest.projectIds.includes(String(projectId)) || !manifest.projectIds.includes(keepProjectId) || !sameMembers(manifest.projectIds, expectedProjectIds)) {
      throw fail('The branch selection changed. Review the current branches and confirm again.')
    }
    const keepState = await db.githubSyncProjectStates.findOne({ projectId: id(keepProjectId), groupId: id(groupId) })
    if (!keepState) throw fail('The selected branch state is missing.')
    const replacingRoot = keepProjectId !== manifest.rootProjectId
    const replacementTokens = replacingRoot ? await newSharingTokens() : undefined
    const tagIds = replacingRoot
      ? (await db.tags.find({ project_ids: root._id }, { projection: { _id: 1 } }).toArray()).map(tag => tag._id) : []
    const { default: ProjectDeleter } = await import('../../../../app/src/Features/Project/ProjectDeleter.mjs')
    const paused = []
    try {
      for (const branchId of manifest.projectIds) {
        await DocumentUpdaterHandler.promises.pauseProjectWrites(branchId)
        paused.push(branchId)
        await EditorRealTimeController.emitToRoom(branchId, 'githubSync:pause')
      }
      const deletedAt = new Date()
      // Keep the old authority available until every discarded child is saved.
      const discarded = manifest.projectIds.filter(value => value !== keepProjectId && value !== manifest.rootProjectId)
      if (replacingRoot) discarded.push(manifest.rootProjectId)
      for (const branchId of discarded) {
        await runGroupLifecycle({
          projectIds: [branchId], access: root, standalone: true, deletedAt,
          replacementTokens: branchId === manifest.rootProjectId ? replacementTokens : undefined,
        }, () => ProjectDeleter.promises.deleteProject(branchId, options))
      }
      if (replacingRoot) await copyRootAuthority(root, keepProjectId, tagIds)
      await db.projects.updateOne({ _id: id(keepProjectId) }, {
        $set: { readOnlyDependencyPaths: keepState.submodulePaths || [] },
        $unset: { githubSyncRootProjectId: 1 },
      })
      await db.githubSyncProjectStates.deleteMany({ groupId: id(groupId) })
      await db.githubSyncProjectGroups.deleteOne({ _id: id(groupId) })
      return { projectId: keepProjectId }
    } finally {
      await Promise.all(paused.map(branchId => DocumentUpdaterHandler.promises.resumeProjectWrites(branchId)))
    }
  })
}
