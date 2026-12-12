import { beforeEach, describe, expect, it, vi } from 'vitest'
import assert from 'node:assert/strict'
import mongodb from 'mongodb-legacy'

const { ObjectId } = mongodb

describe('GitHub whole-group lifecycle', () => {
  beforeEach(async ctx => {
    ctx.rootId = String(new ObjectId())
    ctx.childId = String(new ObjectId())
    ctx.ownerId = String(new ObjectId())
    ctx.groupId = String(new ObjectId())
    ctx.group = { _id: new ObjectId(ctx.groupId), rootProjectId: new ObjectId(ctx.rootId), importUserId: new ObjectId(ctx.ownerId), repoFullName: 'owner/paper' }
    ctx.manifest = { groupId: ctx.groupId, rootProjectId: ctx.rootId, projectIds: [ctx.rootId, ctx.childId] }
    ctx.root = { _id: new ObjectId(ctx.rootId), owner_ref: new ObjectId(ctx.ownerId), name: 'Paper', collaberator_refs: [new ObjectId()], tokens: { readOnly: 'root-read' }, overleaf: { history: { id: 'root-history' } } }
    ctx.child = { _id: new ObjectId(ctx.childId), owner_ref: new ObjectId(), githubSyncRootProjectId: new ObjectId(ctx.rootId), name: 'Paper', tokens: { readOnly: 'child-read' }, overleaf: { history: { id: 'child-history' } } }
    ctx.projects = new Map([[ctx.rootId, ctx.root], [ctx.childId, ctx.child]])
    ctx.states = [
      { projectId: new ObjectId(ctx.rootId), groupId: ctx.group._id, defaultBranchName: 'main', lastSyncCommit: 'root-base' },
      { projectId: new ObjectId(ctx.childId), groupId: ctx.group._id, defaultBranchName: 'draft', lastSyncCommit: 'child-base', mergeStatus: 'conflict', unmergedBranchHead: 'proposal', submodulePaths: ['vendor/lib'] },
    ]
    ctx.deleted = new Map()
    ctx.events = []
    ctx.context = await import('../../../../app/src/Features/Project/ProjectLifecycleContext.mjs')
    ctx.db = {
      githubSyncProjectGroups: {
        findOne: vi.fn(async () => ctx.group),
        deleteOne: vi.fn(async () => { ctx.group = null }),
        updateOne: vi.fn(async () => { delete ctx.group.importUserId }),
      },
      githubSyncProjectStates: {
        find: vi.fn(() => ({ toArray: async () => ctx.states })),
        deleteMany: vi.fn(async () => { ctx.states = [] }),
      },
      projects: {
        find: vi.fn(query => ({ toArray: async () => [...ctx.projects.values()].filter(project =>
          query.githubSyncRootProjectId
            ? String(project.githubSyncRootProjectId) === String(query.githubSyncRootProjectId)
            : query._id.$in.some(value => String(value) === String(project._id))
        ) })),
      },
      deletedProjects: {
        find: vi.fn(query => ({ toArray: async () => [...ctx.deleted.values()].filter(record =>
          query['deleterData.deletedProjectId'].$in.some(value => String(value) === String(record.deleterData.deletedProjectId))
        ) })),
      },
    }
    ctx.deleter = {
      deleteProject: vi.fn(async projectId => {
        const context = ctx.context.lifecycleFor(projectId)
        expect(context.recovery).toEqual(ctx.manifest)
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
})
