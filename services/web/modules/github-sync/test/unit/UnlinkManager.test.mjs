import { beforeEach, describe, expect, it, vi } from 'vitest'
import assert from 'node:assert/strict'
import mongodb from 'mongodb-legacy'

const { ObjectId } = mongodb

describe('Owner-selected local GitHub unlink', () => {
  beforeEach(async ctx => {
    ctx.projectId = String(new ObjectId())
    ctx.childId = String(new ObjectId())
    ctx.state = { groupId: 'group', repoFullName: 'owner/paper', defaultBranchName: 'main' }
    ctx.getProject = vi.fn().mockResolvedValue({ owner_ref: 'owner' })
    ctx.getState = vi.fn(async () => ctx.state)
    ctx.list = vi.fn().mockResolvedValue([
      { projectId: ctx.projectId, defaultBranchName: 'main' }, { projectId: ctx.childId, defaultBranchName: 'draft' },
    ])
    ctx.unlinkGroup = vi.fn().mockResolvedValue({ projectId: ctx.childId })
    ctx.update = vi.fn().mockResolvedValue()
    ctx.removeState = vi.fn().mockResolvedValue()
    ctx.updater = { pauseProjectWrites: vi.fn().mockResolvedValue(), resumeProjectWrites: vi.fn().mockResolvedValue() }
    ctx.emit = vi.fn().mockResolvedValue()
    vi.doMock('../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({ default: { promises: { getProject: ctx.getProject } } }))
    vi.doMock('../../../../app/src/infrastructure/mongodb.mjs', () => ({ ObjectId, db: { projects: { updateOne: ctx.update }, githubSyncProjectStates: { deleteMany: ctx.removeState } } }))
    vi.doMock('../../../../app/src/infrastructure/LockManager.mjs', () => ({ default: { withTimeout: () => ({ promises: { runWithLock: (_namespace, _id, run) => run() } }) } }))
    vi.doMock('../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs', () => ({ default: { promises: ctx.updater } }))
    vi.doMock('../../../../app/src/Features/Editor/EditorRealTimeController.mjs', () => ({ default: { emitToRoom: ctx.emit } }))
    vi.doMock('../../app/src/SyncStateManager.mjs', () => ({ default: { getProjectState: ctx.getState } }))
    vi.doMock('../../app/src/BranchProjectManager.mjs', () => ({ default: { listBranches: ctx.list } }))
    vi.doMock('../../app/src/GroupLifecycle.mjs', () => ({ unlinkGroup: ctx.unlinkGroup }))
    // Neither plan nor execution may need user credentials or make API calls.
    vi.doMock('../../app/src/TokenManager.mjs', () => { throw new Error('Unlink loaded credentials') })
    vi.doMock('../../app/src/GitHubApiClient.mjs', () => { throw new Error('Unlink loaded GitHub API') })
    ctx.manager = await import('../../app/src/UnlinkManager.mjs')
    ctx.selection = { confirmed: true, keepProjectId: ctx.childId, expectedProjectIds: [ctx.projectId, ctx.childId] }
  })

  it('lists only local branch identities without needing a GitHub connection', async ctx => {
    expect(await ctx.manager.plan('owner', ctx.projectId)).toEqual({ repoFullName: 'owner/paper', branches: [
      { projectId: ctx.projectId, branchName: 'main' }, { projectId: ctx.childId, branchName: 'draft' },
    ] })
    expect(ctx.unlinkGroup).not.toHaveBeenCalled()
    expect(ctx.removeState).not.toHaveBeenCalled()
  })

  it('rejects non-owners before exposing branch selection or mutating state', async ctx => {
    await assert.rejects(ctx.manager.plan('member', ctx.projectId), { status: 403 })
    await assert.rejects(ctx.manager.unlink('member', ctx.projectId, ctx.selection, {}), { status: 403 })
    expect(ctx.list).not.toHaveBeenCalled()
    expect(ctx.unlinkGroup).not.toHaveBeenCalled()
  })

  it('requires literal confirmation, one valid keeper and the explicit non-duplicated member list', async ctx => {
    for (const selection of [undefined, {},
      { ...ctx.selection, confirmed: 'true' }, { ...ctx.selection, keepProjectId: [ctx.childId] },
      { ...ctx.selection, keepProjectId: 'invalid' }, { ...ctx.selection, expectedProjectIds: [] },
      { ...ctx.selection, expectedProjectIds: [ctx.childId, ctx.childId] },
    ]) await assert.rejects(ctx.manager.unlink('owner', ctx.projectId, selection, {}), { status: 400 })
    expect(ctx.unlinkGroup).not.toHaveBeenCalled()
    expect(ctx.removeState).not.toHaveBeenCalled()
  })

  it('delegates the selection to the locked group lifecycle without changing the user account', async ctx => {
    const options = { deleterUser: { _id: 'owner' } }
    expect(await ctx.manager.unlink('owner', ctx.projectId, ctx.selection, options)).toEqual({ projectId: ctx.childId })
    expect(ctx.unlinkGroup).toHaveBeenCalledExactlyOnceWith(ctx.projectId, 'group', 'owner', ctx.childId, ctx.selection.expectedProjectIds, options)
  })

  it('supports legacy single-branch selection locally', async ctx => {
    delete ctx.state.groupId
    expect((await ctx.manager.plan('owner', ctx.projectId)).branches).toEqual([{ projectId: ctx.projectId, branchName: 'main' }])
    expect(ctx.list).not.toHaveBeenCalled()
  })

  it('keeps legacy dependency boundaries before removing the Sync record', async ctx => {
    ctx.state = { repoFullName: 'owner/paper', defaultBranchName: 'main', submodulePaths: ['vendor/lib', 'vendor/empty'] }
    expect(await ctx.manager.unlink('owner', ctx.projectId, {
      confirmed: true, keepProjectId: ctx.projectId, expectedProjectIds: [ctx.projectId],
    }, {})).toEqual({ projectId: ctx.projectId })
    expect(ctx.update).toHaveBeenCalledWith({ _id: new ObjectId(ctx.projectId) }, { $set: { readOnlyDependencyPaths: ['vendor/lib', 'vendor/empty'] } })
    expect(ctx.update.mock.invocationCallOrder[0]).toBeLessThan(ctx.removeState.mock.invocationCallOrder[0])
    expect(ctx.updater.resumeProjectWrites).toHaveBeenCalledOnce()
  })

  it('rejects a stale legacy selection without removing anything', async ctx => {
    delete ctx.state.groupId
    await assert.rejects(ctx.manager.unlink('owner', ctx.projectId, ctx.selection, {}), { status: 409 })
    expect(ctx.removeState).not.toHaveBeenCalled()
  })

  it('does not treat an orphaned child as a legacy standalone connection', async ctx => {
    delete ctx.state.groupId
    ctx.getProject.mockResolvedValue({ owner_ref: 'owner', githubSyncRootProjectId: new ObjectId() })
    await assert.rejects(ctx.manager.unlink('owner', ctx.projectId, {
      confirmed: true, keepProjectId: ctx.projectId, expectedProjectIds: [ctx.projectId],
    }, {}), { status: 409 })
    expect(ctx.removeState).not.toHaveBeenCalled()
  })

  it('does not drop state when retaining dependency boundaries fails', async ctx => {
    delete ctx.state.groupId
    ctx.update.mockRejectedValue(new Error('database unavailable'))
    await assert.rejects(ctx.manager.unlink('owner', ctx.projectId, {
      confirmed: true, keepProjectId: ctx.projectId, expectedProjectIds: [ctx.projectId],
    }, {}), /database unavailable/)
    expect(ctx.removeState).not.toHaveBeenCalled()
    expect(ctx.updater.resumeProjectWrites).toHaveBeenCalledOnce()
  })
})
