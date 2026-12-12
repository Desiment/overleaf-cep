import { beforeEach, describe, expect, it, vi } from 'vitest'
import assert from 'node:assert/strict'
import mongodb from 'mongodb-legacy'

const { ObjectId } = mongodb

describe('GitHub whole-group lifecycle', () => {
  beforeEach(async ctx => {
    vi.doMock('../../../../app/src/Features/TokenGenerator/TokenGenerator.mjs', () => ({ default: {
      readAndWriteToken: () => ({ token: 'new-write', numericPrefix: '123' }),
      promises: { generateUniqueReadOnlyToken: async () => 'new-read' },
    } }))
    ctx.rootId = String(new ObjectId())
    ctx.childId = String(new ObjectId())
    ctx.ownerId = String(new ObjectId())
    ctx.groupId = String(new ObjectId())
    ctx.group = { _id: new ObjectId(ctx.groupId), rootProjectId: new ObjectId(ctx.rootId), importUserId: new ObjectId(ctx.ownerId), repoFullName: 'owner/paper' }
    ctx.manifest = { groupId: ctx.groupId, rootProjectId: ctx.rootId, projectIds: [ctx.rootId, ctx.childId] }
    ctx.root = { _id: new ObjectId(ctx.rootId), owner_ref: new ObjectId(ctx.ownerId), name: 'Paper', collaberator_refs: [new ObjectId()], tokens: { readOnly: 'root-read' }, overleaf: { history: { id: 'root-history' } } }
    ctx.root.buildSettings = { version: 3, scenarios: [{ id: 'standard', name: 'latexmk', outputdir: 'pdf', auxdir: 'aux' }] }
    ctx.root.buildSelections = { [ctx.ownerId]: 'standard' }
    ctx.child = { _id: new ObjectId(ctx.childId), owner_ref: new ObjectId(), githubSyncRootProjectId: new ObjectId(ctx.rootId), name: 'Paper', tokens: { readOnly: 'child-read' }, overleaf: { history: { id: 'child-history' } } }
    ctx.projects = new Map([[ctx.rootId, ctx.root], [ctx.childId, ctx.child]])
    ctx.states = [
      { projectId: new ObjectId(ctx.rootId), groupId: ctx.group._id, defaultBranchName: 'main', lastSyncCommit: 'root-base' },
      { projectId: new ObjectId(ctx.childId), groupId: ctx.group._id, defaultBranchName: 'draft', lastSyncCommit: 'child-base', mergeStatus: 'conflict', unmergedBranchHead: 'proposal', submodulePaths: ['vendor/lib'] },
    ]
    ctx.deleted = new Map()
    ctx.events = []
    ctx.contexts = []
    ctx.context = await import('../../../../app/src/Features/Project/ProjectLifecycleContext.mjs')
    ctx.db = {
      githubSyncProjectGroups: {
        findOne: vi.fn(async () => ctx.group),
        deleteOne: vi.fn(async () => { ctx.group = null }),
        updateOne: vi.fn(async (_query, update) => {
          Object.assign(ctx.group, update.$set)
          for (const key of Object.keys(update.$unset || {})) delete ctx.group[key]
        }),
      },
      githubSyncProjectStates: {
        findOne: vi.fn(async query => ctx.states.find(state => String(state.projectId) === String(query.projectId))),
        find: vi.fn(() => ({ toArray: async () => ctx.states })),
        deleteMany: vi.fn(async query => {
          ctx.states = query.projectId ? ctx.states.filter(state => String(state.projectId) !== String(query.projectId)) : []
        }),
      },
      projects: {
        updateOne: vi.fn(async (query, update) => {
          const project = ctx.projects.get(String(query._id))
          Object.assign(project, update.$set)
          for (const key of Object.keys(update.$unset || {})) delete project[key]
        }),
        updateMany: vi.fn(async (query, update) => {
          for (const project of ctx.projects.values()) {
            if (String(project.githubSyncRootProjectId) === String(query.githubSyncRootProjectId)) Object.assign(project, update.$set)
          }
        }),
        find: vi.fn(query => ({ toArray: async () => [...ctx.projects.values()].filter(project =>
          query.githubSyncRootProjectId
            ? String(project.githubSyncRootProjectId) === String(query.githubSyncRootProjectId)
            : query._id.$in.some(value => String(value) === String(project._id))
        ) })),
      },
      tags: { find: vi.fn(() => ({ toArray: async () => [{ _id: 'tag' }] })), updateMany: vi.fn().mockResolvedValue() },
      projectInvites: { updateMany: vi.fn().mockResolvedValue() },
      deletedProjects: {
        find: vi.fn(query => ({ toArray: async () => [...ctx.deleted.values()].filter(record =>
          query['deleterData.deletedProjectId'].$in.some(value => String(value) === String(record.deleterData.deletedProjectId))
        ) })),
      },
    }
    ctx.deleter = {
      deleteProject: vi.fn(async projectId => {
        const context = ctx.context.lifecycleFor(projectId)
        ctx.contexts.push(context)
        if (!context.standalone) expect(context.recovery).toEqual(ctx.manifest)
        expect(context.access).toBe(ctx.root)
        expect(ctx.projects.has(ctx.rootId)).toBe(true)
        ctx.events.push(['delete', projectId])
        ctx.deleted.set(projectId, {
          project: ctx.projects.get(projectId),
          deleterData: { deletedProjectId: new ObjectId(projectId), deletedAt: context.deletedAt },
          githubSyncGroup: context.recovery,
        })
        ctx.projects.delete(projectId)
        return { deletedAt: context.deletedAt }
      }),
      undeleteProject: vi.fn(async (projectId, options) => {
        expect(ctx.context.lifecycleFor(projectId)).toBeTruthy()
        ctx.events.push(['restore', projectId])
        const project = ctx.deleted.get(projectId).project
        if (options.userId) project.owner_ref = new ObjectId(options.userId)
        ctx.projects.set(projectId, project)
        ctx.deleted.delete(projectId)
        return project
      }),
      expireDeletedProject: vi.fn(async projectId => {
        expect(ctx.context.lifecycleFor(projectId)).toBeTruthy()
        ctx.events.push(['expire', projectId])
        ctx.deleted.get(projectId).project = null
        ctx.deleted.get(projectId).githubSyncGroup = null
      }),
    }
    ctx.updater = { pauseProjectWrites: vi.fn().mockResolvedValue(), resumeProjectWrites: vi.fn().mockResolvedValue() }
    ctx.emit = vi.fn().mockResolvedValue()
    ctx.lock = vi.fn((_namespace, _id, operation) => operation())
    vi.doMock('../../../../app/src/infrastructure/mongodb.mjs', () => ({ db: ctx.db, ObjectId }))
    vi.doMock('../../../../app/src/infrastructure/LockManager.mjs', () => ({ default: { withTimeout: () => ({ promises: { runWithLock: ctx.lock } }) } }))
    vi.doMock('../../../../app/src/Features/Project/ProjectDeleter.mjs', () => ({ default: { promises: ctx.deleter } }))
    vi.doMock('../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs', () => ({ default: { promises: ctx.updater } }))
    vi.doMock('../../../../app/src/Features/Editor/EditorRealTimeController.mjs', () => ({ default: { emitToRoom: ctx.emit } }))
    ctx.lifecycle = await import('../../app/src/GroupLifecycle.mjs')
    ctx.delete = () => ctx.lifecycle.deleteGroup(ctx.rootId, ctx.groupId, { deleterUser: { _id: ctx.ownerId } })
  })

  it('deletes children before their authority and keeps Sync and dependency metadata', async ctx => {
    const states = structuredClone(ctx.states)
    await ctx.delete()
    expect(ctx.events).toEqual([['delete', ctx.childId], ['delete', ctx.rootId]])
    expect(ctx.projects.size).toBe(0)
    expect(ctx.deleted.size).toBe(2)
    expect(ctx.states.map(state => state.lastSyncCommit)).toEqual(states.map(state => state.lastSyncCommit))
    expect(ctx.states[1].submodulePaths).toEqual(['vendor/lib'])
    expect(ctx.states[1].unmergedBranchHead).toBe('proposal')
    expect(ctx.deleted.get(ctx.rootId).deleterData.deletedAt).toBe(ctx.deleted.get(ctx.childId).deleterData.deletedAt)
    expect(ctx.updater.pauseProjectWrites).toHaveBeenCalledTimes(2)
    expect(ctx.updater.resumeProjectWrites).toHaveBeenCalledTimes(2)
    expect(ctx.context.lifecycleFor(ctx.rootId)).toBeUndefined()
    expect(ctx.db.githubSyncProjectStates.deleteMany).not.toHaveBeenCalled()
  })

  it('restores the full group with the same project/history identities and no new Sync state', async ctx => {
    await ctx.delete()
    ctx.events = []
    const result = await ctx.lifecycle.restoreGroup(ctx.deleted.get(ctx.childId).githubSyncGroup)
    expect(ctx.events).toEqual([['restore', ctx.rootId], ['restore', ctx.childId]])
    expect(result).toBe(ctx.root)
    expect(ctx.projects.get(ctx.childId)).toBe(ctx.child)
    expect(ctx.projects.get(ctx.rootId).overleaf.history.id).toBe('root-history')
    expect(ctx.projects.get(ctx.childId).overleaf.history.id).toBe('child-history')
    expect(ctx.projects.get(ctx.rootId).buildSettings).toEqual(ctx.root.buildSettings)
    expect(ctx.projects.get(ctx.rootId).buildSelections).toEqual(ctx.root.buildSelections)
    expect(String(ctx.child.githubSyncRootProjectId)).toBe(ctx.rootId)
    expect(ctx.child.tokens.readOnly).toBe('child-read')
    expect(ctx.deleted.size).toBe(0)
    expect(ctx.states[1].mergeStatus).toBe('conflict')
    expect(ctx.db.githubSyncProjectGroups.updateOne).not.toHaveBeenCalled()
  })

  it('expires every branch through the existing deleter before removing group/Sync records', async ctx => {
    await ctx.delete()
    ctx.events = []
    await ctx.lifecycle.expireGroup(ctx.manifest)
    expect(ctx.events).toEqual([['expire', ctx.childId], ['expire', ctx.rootId]])
    expect(ctx.states).toEqual([])
    expect(ctx.group).toBeNull()
    expect([...ctx.deleted.values()].every(record => record.project === null && record.githubSyncGroup === null)).toBe(true)
  })

  it('does not partially restore or expire a group when a branch has already expired', async ctx => {
    await ctx.delete()
    ctx.deleted.get(ctx.childId).project = null
    await assert.rejects(ctx.lifecycle.restoreGroup(ctx.manifest), { status: 409 })
    await assert.rejects(ctx.lifecycle.expireGroup(ctx.manifest), { status: 409 })
    expect(ctx.deleter.undeleteProject).not.toHaveBeenCalled()
    expect(ctx.deleter.expireDeletedProject).not.toHaveBeenCalled()
  })

  it('does not overwrite active branches or destroy them during recovery', async ctx => {
    await ctx.delete()
    ctx.projects.set(ctx.childId, ctx.child)
    await assert.rejects(ctx.lifecycle.restoreGroup(ctx.manifest), { status: 409 })
    await assert.rejects(ctx.lifecycle.expireGroup(ctx.manifest), { status: 409 })
    expect(ctx.deleter.undeleteProject).not.toHaveBeenCalled()
    expect(ctx.deleter.expireDeletedProject).not.toHaveBeenCalled()
  })

  it('refuses deletion with a missing branch before pausing or deleting any project', async ctx => {
    ctx.projects.delete(ctx.childId)
    await assert.rejects(ctx.delete(), { status: 409 })
    expect(ctx.updater.pauseProjectWrites).not.toHaveBeenCalled()
    expect(ctx.deleter.deleteProject).not.toHaveBeenCalled()
  })

  it('rejects group membership or authority mismatches', async ctx => {
    ctx.child.githubSyncRootProjectId = new ObjectId()
    await assert.rejects(ctx.delete(), { status: 409 })
    expect(ctx.deleter.deleteProject).not.toHaveBeenCalled()
  })

  it('rejects changed Sync membership before restoring anything', async ctx => {
    await ctx.delete()
    ctx.states.pop()
    await assert.rejects(ctx.lifecycle.restoreGroup(ctx.manifest), { status: 409 })
    expect(ctx.deleter.undeleteProject).not.toHaveBeenCalled()
  })

  it('refuses deletion when a child has no registered Sync state', async ctx => {
    ctx.states.pop()
    await assert.rejects(ctx.delete(), { status: 409 })
    expect(ctx.updater.pauseProjectWrites).not.toHaveBeenCalled()
    expect(ctx.deleter.deleteProject).not.toHaveBeenCalled()
  })

  it('refuses restoration and expiration when a saved child points to another root', async ctx => {
    await ctx.delete()
    ctx.deleted.get(ctx.childId).project.githubSyncRootProjectId = new ObjectId()
    await assert.rejects(ctx.lifecycle.restoreGroup(ctx.manifest), { status: 409 })
    await assert.rejects(ctx.lifecycle.expireGroup(ctx.manifest), { status: 409 })
    expect(ctx.deleter.undeleteProject).not.toHaveBeenCalled()
    expect(ctx.deleter.expireDeletedProject).not.toHaveBeenCalled()
  })

  it('does not expose the internal context to a concurrent outside operation', async ctx => {
    let release
    const pending = new Promise(resolve => { release = resolve })
    const operation = ctx.context.runGroupLifecycle(ctx.manifest, async () => {
      await pending
      expect(ctx.context.lifecycleFor(ctx.rootId)).toBeTruthy()
    })
    try {
      expect(ctx.context.lifecycleFor(ctx.rootId)).toBeUndefined()
    } finally {
      release()
      await operation
    }
  })

  it('restores administrative ownership changes across all branches and clears import delegation', async ctx => {
    await ctx.delete()
    const userId = String(new ObjectId())
    await ctx.lifecycle.restoreGroup(ctx.manifest, { userId })
    expect([...ctx.projects.values()].every(project => String(project.owner_ref) === userId)).toBe(true)
    expect(ctx.group.importUserId).toBeUndefined()
  })

  it('retains the owner import delegation when restoring to the same owner', async ctx => {
    await ctx.delete()
    await ctx.lifecycle.restoreGroup(ctx.manifest, { userId: ctx.ownerId })
    expect(String(ctx.group.importUserId)).toBe(ctx.ownerId)
  })

  it('clears operation-local bypasses and releases pauses if native deletion fails', async ctx => {
    ctx.deleter.deleteProject.mockRejectedValue(new Error('native deletion failed'))
    await assert.rejects(ctx.delete(), /native deletion failed/)
    expect(ctx.context.lifecycleFor(ctx.rootId)).toBeUndefined()
    expect(ctx.updater.resumeProjectWrites).toHaveBeenCalledTimes(2)
    expect(ctx.db.githubSyncProjectStates.deleteMany).not.toHaveBeenCalled()
  })

  it('never grants the lifecycle bypass to unrelated projects', async ctx => {
    await ctx.context.runGroupLifecycle(ctx.manifest, async () => {
      expect(ctx.context.lifecycleFor(ctx.rootId)).toBeTruthy()
      expect(ctx.context.lifecycleFor(String(new ObjectId()))).toBeUndefined()
    })
  })

  it('removes just a confirmed child and retains every other branch state', async ctx => {
    const result = await ctx.lifecycle.deleteRemovedBranch(ctx.childId, ctx.groupId, ctx.ownerId, {})
    expect(result).toEqual({ rootProjectId: ctx.rootId })
    expect(ctx.events).toEqual([['delete', ctx.childId]])
    expect(ctx.states).toHaveLength(1)
    expect(String(ctx.states[0].projectId)).toBe(ctx.rootId)
    expect(ctx.deleted.get(ctx.childId).githubSyncGroup).toBeUndefined()
    expect(ctx.db.projects.updateOne).not.toHaveBeenCalled()
    expect(ctx.group.importUserId).toBeDefined()
  })

  it('promotes a surviving branch without changing its files, history or Sync state when the root is removed', async ctx => {
    ctx.root.archived = [new ObjectId(ctx.ownerId)]
    ctx.root.trashed = [new ObjectId()]
    ctx.child.rootFolder = [{ name: 'branch-local-tree' }]
    ctx.child.rootDoc_id = new ObjectId()
    const rootDocId = ctx.child.rootDoc_id
    ctx.child.readOnly_refs = [new ObjectId()]
    const thirdId = String(new ObjectId())
    const third = { _id: new ObjectId(thirdId), githubSyncRootProjectId: new ObjectId(ctx.rootId) }
    ctx.projects.set(thirdId, third)
    ctx.states.push({ projectId: new ObjectId(thirdId), groupId: ctx.group._id, lastSyncCommit: 'third-base' })
    const result = await ctx.lifecycle.deleteRemovedBranch(ctx.rootId, ctx.groupId, ctx.ownerId, {})
    expect(result.rootProjectId).toBe(ctx.childId)
    expect(ctx.events).toEqual([['delete', ctx.rootId]])
    expect(String(ctx.group.rootProjectId)).toBe(ctx.childId)
    expect(String(ctx.child.owner_ref)).toBe(ctx.ownerId)
    expect(ctx.child.collaberator_refs).toEqual(ctx.root.collaberator_refs)
    expect(ctx.child.archived).toEqual(ctx.root.archived)
    expect(ctx.child.buildSettings).toEqual(ctx.root.buildSettings)
    expect(ctx.child.buildSelections).toEqual(ctx.root.buildSelections)
    expect(ctx.child.trashed).toEqual(ctx.root.trashed)
    expect(ctx.child.tokens).toEqual(ctx.root.tokens)
    expect(ctx.child.githubSyncRootProjectId).toBeUndefined()
    expect(ctx.child.readOnly_refs).toBeUndefined()
    expect(ctx.child.rootFolder).toEqual([{ name: 'branch-local-tree' }])
    expect(ctx.child.rootDoc_id).toEqual(rootDocId)
    expect(ctx.contexts[0]).toMatchObject({ standalone: true, replacementTokens: { readOnly: 'new-read', readAndWrite: 'new-write', readAndWritePrefix: '123' } })
    expect(String(third.githubSyncRootProjectId)).toBe(ctx.childId)
    expect(ctx.child.overleaf.history.id).toBe('child-history')
    expect(ctx.states[0]).toMatchObject({ lastSyncCommit: 'child-base', unmergedBranchHead: 'proposal', submodulePaths: ['vendor/lib'] })
    expect(ctx.db.projectInvites.updateMany).toHaveBeenCalledWith({ projectId: new ObjectId(ctx.rootId) }, { $set: { projectId: new ObjectId(ctx.childId) } })
    expect(ctx.db.tags.updateMany).toHaveBeenCalledWith({ _id: { $in: ['tag'] } }, { $addToSet: { project_ids: new ObjectId(ctx.childId) } })
    expect(ctx.updater.resumeProjectWrites).toHaveBeenCalledTimes(3)
  })

  it('removes the empty connection when the last representation is deleted', async ctx => {
    ctx.states.pop()
    ctx.projects.delete(ctx.childId)
    const result = await ctx.lifecycle.deleteRemovedBranch(ctx.rootId, ctx.groupId, ctx.ownerId, {})
    expect(result.rootProjectId).toBeNull()
    expect(ctx.group).toBeNull()
    expect(ctx.states).toEqual([])
    expect(ctx.deleted.get(ctx.rootId).githubSyncGroup).toBeUndefined()
  })

  it('rechecks the current owner under the lifecycle lock', async ctx => {
    await assert.rejects(ctx.lifecycle.deleteRemovedBranch(ctx.childId, ctx.groupId, String(new ObjectId()), {}), { status: 403 })
    expect(ctx.deleter.deleteProject).not.toHaveBeenCalled()
  })

  it('does not migrate the root or discard Sync state if native deletion fails', async ctx => {
    ctx.deleter.deleteProject.mockRejectedValue(new Error('native deletion failed'))
    await assert.rejects(ctx.lifecycle.deleteRemovedBranch(ctx.rootId, ctx.groupId, ctx.ownerId, {}), /native deletion failed/)
    expect(ctx.db.projects.updateOne).not.toHaveBeenCalled()
    expect(ctx.db.githubSyncProjectStates.deleteMany).not.toHaveBeenCalled()
    expect(ctx.updater.resumeProjectWrites).toHaveBeenCalledTimes(2)
    expect(ctx.context.lifecycleFor(ctx.rootId)).toBeUndefined()
  })

  it('unlinks keeping the root and deletes only discarded branches as standalone snapshots', async ctx => {
    const rootHistory = ctx.root.overleaf
    expect(await ctx.lifecycle.unlinkGroup(ctx.childId, ctx.groupId, ctx.ownerId, ctx.rootId, ctx.manifest.projectIds, {})).toEqual({ projectId: ctx.rootId })
    expect(ctx.events).toEqual([['delete', ctx.childId]])
    expect(ctx.projects.size).toBe(1)
    expect(ctx.projects.get(ctx.rootId).overleaf).toBe(rootHistory)
    expect(ctx.contexts[0]).toMatchObject({ standalone: true, access: ctx.root })
    expect(ctx.deleted.get(ctx.childId).githubSyncGroup).toBeUndefined()
    expect(ctx.states).toEqual([])
    expect(ctx.group).toBeNull()
    expect(ctx.db.projectInvites.updateMany).not.toHaveBeenCalled()
  })

  it('unlinks keeping a child with its content, dependencies, shared participants and original group links', async ctx => {
    ctx.root.readOnlyDependencies = [{ path: 'vendor/lib', repo: 'owner/lib', commit: 'a'.repeat(40), parentRepo: 'owner/paper' }]
    const childPins = [{ ...ctx.root.readOnlyDependencies[0], commit: 'b'.repeat(40) }]
    ctx.child.readOnlyDependencies = childPins
    const thirdId = String(new ObjectId())
    ctx.projects.set(thirdId, { _id: new ObjectId(thirdId), githubSyncRootProjectId: new ObjectId(ctx.rootId) })
    ctx.states.push({ projectId: new ObjectId(thirdId), groupId: ctx.group._id })
    const history = ctx.child.overleaf
    const members = [...ctx.manifest.projectIds, thirdId]
    expect(await ctx.lifecycle.unlinkGroup(ctx.rootId, ctx.groupId, ctx.ownerId, ctx.childId, members, {})).toEqual({ projectId: ctx.childId })
    expect(ctx.child.buildSettings).toEqual(ctx.root.buildSettings)
    expect(ctx.child.buildSelections).toEqual(ctx.root.buildSelections)
    expect(ctx.events).toEqual([['delete', thirdId], ['delete', ctx.rootId]])
    expect(ctx.projects.size).toBe(1)
    expect(ctx.child.overleaf).toBe(history)
    expect(ctx.child.readOnlyDependencyPaths).toEqual(['vendor/lib'])
    expect(ctx.child.readOnlyDependencies).toEqual(childPins)
    expect(ctx.child.readOnlyDependencies).not.toEqual(ctx.root.readOnlyDependencies)
    expect(ctx.child.githubSyncRootProjectId).toBeUndefined()
    expect(ctx.child.owner_ref).toEqual(ctx.root.owner_ref)
    expect(ctx.child.collaberator_refs).toEqual(ctx.root.collaberator_refs)
    expect(ctx.child.tokens).toEqual(ctx.root.tokens)
    expect(ctx.contexts[1].replacementTokens.readOnly).toBe('new-read')
    expect(ctx.contexts[0].deletedAt).toBe(ctx.contexts[1].deletedAt)
    expect(ctx.db.projectInvites.updateMany).toHaveBeenCalledOnce()
    expect(ctx.group).toBeNull()
    expect(ctx.states).toEqual([])
  })

  it('unlinks a single branch with dependencies without deleting its project or files', async ctx => {
    ctx.states = [ctx.states[0]]
    ctx.states[0].submodulePaths = ['vendor/empty']
    ctx.projects.delete(ctx.childId)
    await ctx.lifecycle.unlinkGroup(ctx.rootId, ctx.groupId, ctx.ownerId, ctx.rootId, [ctx.rootId], {})
    expect(ctx.root.readOnlyDependencyPaths).toEqual(['vendor/empty'])
    expect(ctx.deleter.deleteProject).not.toHaveBeenCalled()
    expect(ctx.group).toBeNull()
    expect(ctx.states).toEqual([])
  })

  it('rejects stale confirmation, foreign selection and duplicate membership before mutation', async ctx => {
    for (const [keep, members] of [
      [ctx.rootId, [ctx.rootId]], [String(new ObjectId()), ctx.manifest.projectIds],
      [ctx.rootId, [ctx.rootId, ctx.rootId]],
    ]) await assert.rejects(ctx.lifecycle.unlinkGroup(ctx.rootId, ctx.groupId, ctx.ownerId, keep, members, {}), { status: 409 })
    expect(ctx.deleter.deleteProject).not.toHaveBeenCalled()
    expect(ctx.updater.pauseProjectWrites).not.toHaveBeenCalled()
  })

  it('rechecks ownership and all active branch identities before unlink', async ctx => {
    await assert.rejects(ctx.lifecycle.unlinkGroup(ctx.rootId, ctx.groupId, 'other-owner', ctx.rootId, ctx.manifest.projectIds, {}), { status: 403 })
    ctx.projects.delete(ctx.childId)
    await assert.rejects(ctx.lifecycle.unlinkGroup(ctx.rootId, ctx.groupId, ctx.ownerId, ctx.rootId, ctx.manifest.projectIds, {}), { status: 409 })
    expect(ctx.deleter.deleteProject).not.toHaveBeenCalled()
  })

  it('releases pauses without dropping the connection when native unlink deletion fails', async ctx => {
    ctx.deleter.deleteProject.mockRejectedValue(new Error('delete failed'))
    await assert.rejects(ctx.lifecycle.unlinkGroup(ctx.rootId, ctx.groupId, ctx.ownerId, ctx.rootId, ctx.manifest.projectIds, {}), /delete failed/)
    expect(ctx.db.githubSyncProjectStates.deleteMany).not.toHaveBeenCalled()
    expect(ctx.db.githubSyncProjectGroups.deleteOne).not.toHaveBeenCalled()
    expect(ctx.updater.resumeProjectWrites).toHaveBeenCalledTimes(2)
  })
})
