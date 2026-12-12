import { beforeEach, describe, expect, it, vi } from 'vitest'

describe('Sync state retention cleanup is separate from unlink', () => {
  beforeEach(async ctx => {
    ctx.state = { projectId: 'project', groupId: 'group', submodulePaths: ['vendor/lib'] }
    ctx.remaining = 1
    ctx.states = {
      findOne: vi.fn(() => ({ lean: async () => ctx.state })),
      deleteMany: vi.fn().mockResolvedValue(),
      countDocuments: vi.fn(async () => ctx.remaining),
    }
    ctx.groups = { deleteOne: vi.fn().mockResolvedValue() }
    vi.doMock('../../app/models/githubSyncProjectStates.mjs', () => ({ GitHubSyncProjectStates: ctx.states }))
    vi.doMock('../../app/models/githubSyncProjectGroups.mjs', () => ({ GitHubSyncProjectGroups: ctx.groups }))
    vi.doMock('../../../../app/src/Features/Helpers/Mongo.mjs', () => ({ default: { normalizeQuery: query => query } }))
    ctx.manager = (await import('../../app/src/SyncStateManager.mjs')).default
  })

  it('removes expired branch state even when it contains dependencies', async ctx => {
    await ctx.manager.expireProjectState('project')
    expect(ctx.states.deleteMany).toHaveBeenCalledWith({ projectId: 'project' })
    expect(ctx.groups.deleteOne).not.toHaveBeenCalled()
  })

  it('removes the group only after its last branch expires', async ctx => {
    ctx.remaining = 0
    await ctx.manager.expireProjectState('project')
    expect(ctx.groups.deleteOne).toHaveBeenCalledWith({ _id: 'group' })
  })

  it('allows repeated cleanup when no state remains', async ctx => {
    ctx.state = null
    await ctx.manager.expireProjectState('project')
    expect(ctx.states.deleteMany).toHaveBeenCalledOnce()
    expect(ctx.groups.deleteOne).not.toHaveBeenCalled()
  })

  it('does not apply group cleanup to a legacy single-branch connection', async ctx => {
    ctx.state = { projectId: 'project', submodulePaths: ['vendor/lib'] }
    await ctx.manager.expireProjectState('project')
    expect(ctx.states.countDocuments).not.toHaveBeenCalled()
    expect(ctx.groups.deleteOne).not.toHaveBeenCalled()
  })
})
