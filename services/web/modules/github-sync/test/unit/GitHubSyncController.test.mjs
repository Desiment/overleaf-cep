import { beforeEach, describe, expect, it, vi } from 'vitest'

describe('GitHub branch navigation controller', () => {
  beforeEach(async ctx => {
    ctx.unlink = { plan: vi.fn().mockResolvedValue({ branches: [] }), unlink: vi.fn().mockResolvedValue({ projectId: 'keeper' }) }
    vi.doMock('../../app/src/UnlinkManager.mjs', () => ctx.unlink)
    ctx.global = { plan: vi.fn().mockResolvedValue({ branches: [] }), syncBranch: vi.fn().mockResolvedValue({ status: 'synced' }), deleteBranch: vi.fn().mockResolvedValue({ rootProjectId: 'root' }) }
    vi.doMock('../../app/src/GlobalSync.mjs', () => ctx.global)
    ctx.manager = {
      getOrImportBranch: vi.fn().mockResolvedValue('branch-b'),
      getBranchesForUser: vi
        .fn()
        .mockResolvedValue({ linked: true, branches: ['main', 'B'] }),
    }
    ctx.state = vi.fn().mockResolvedValue({ groupId: 'group' })
    ctx.legacySwitch = vi.fn().mockResolvedValue({ defaultBranchName: 'B' })
    ctx.merge = vi.fn().mockResolvedValue({ mergeStatus: 'clean' })
    ctx.acceptHistory = vi.fn().mockResolvedValue({ mergeStatus: 'clean' })
    ctx.graph = vi.fn().mockResolvedValue({ page: { commits: [] } })
    vi.doMock('../../app/src/GitGraph.mjs', () => ({ getGraph: ctx.graph }))
    vi.doMock('../../app/src/BranchProjectManager.mjs', () => ({
      default: ctx.manager,
    }))
    vi.doMock('../../app/src/SyncStateManager.mjs', () => ({
      default: { getProjectState: ctx.state },
    }))
    vi.doMock('../../app/src/GitMerge.mjs', () => ({
      doGitMerge: ctx.merge,
      acceptRewrittenHistory: ctx.acceptHistory,
      switchProjectBranch: ctx.legacySwitch,
    }))
    vi.doMock('../../app/src/GitHubSyncHandler.mjs', () => ({ default: {} }))
    vi.doMock('../../app/src/TokenManager.mjs', () => ({ default: {} }))
    vi.doMock('../../app/src/GitHubApiClient.mjs', () => ({ default: {} }))
    vi.doMock(
      '../../../../app/src/Features/Authentication/SessionManager.mjs',
      () => ({ default: { getLoggedInUserId: () => 'member', getSessionUser: () => ({ _id: 'member' }) } })
    )
    vi.doMock(
      '../../../../app/src/Features/Errors/HttpErrorHandler.mjs',
      () => ({ default: {} })
    )
    vi.doMock('../../../../app/src/infrastructure/Csrf.mjs', () => ({
      default: {},
    }))
    ctx.controller = (
      await import('../../app/src/GitHubSyncController.mjs')
    ).default
    ctx.req = {
      params: { project_id: 'branch-a' },
      body: { branchName: 'B' },
      session: {},
    }
    ctx.res = {
      json: vi.fn(),
      status: vi.fn().mockReturnThis(),
      set: vi.fn(),
      sendStatus: vi.fn(),
    }
  })

  it('returns a separate project without calling the legacy snapshot replacement', async ctx => {
    await ctx.controller.changeBranch(ctx.req, ctx.res, vi.fn())
    expect(ctx.manager.getOrImportBranch).toHaveBeenCalledWith(
      'member',
      'branch-a',
      'B'
    )
    expect(ctx.res.json).toHaveBeenCalledWith({ projectId: 'branch-b' })
    expect(ctx.legacySwitch).not.toHaveBeenCalled()
  })

  it('requires a literal confirmation on the separate acceptance endpoint', async ctx => {
    for (const confirmed of [undefined, false, 'true', 1]) {
      ctx.req.body = { confirmed, expectedHead: 'a'.repeat(40) }
      await ctx.controller.acceptHistory(ctx.req, ctx.res, vi.fn())
      expect(ctx.res.status).toHaveBeenLastCalledWith(400)
    }
    expect(ctx.acceptHistory).not.toHaveBeenCalled()
    ctx.req.body.confirmed = true
    await ctx.controller.acceptHistory(ctx.req, ctx.res, vi.fn())
    expect(ctx.acceptHistory).toHaveBeenCalledWith('member', 'branch-a', 'Accept rewritten GitHub history', 'a'.repeat(40))
  })

  it('passes only branch/message to Global Sync, never history or conflict acceptance', async ctx => {
    ctx.req.body = { branchName: 'main', message: 'Sync', confirmed: true, expectedHead: 'a'.repeat(40), claimConflictIsResolved: true }
    await ctx.controller.globalSyncBranch(ctx.req, ctx.res, vi.fn())
    expect(ctx.global.syncBranch).toHaveBeenCalledExactlyOnceWith('member', 'branch-a', 'main', 'Sync')
    expect(ctx.acceptHistory).not.toHaveBeenCalled()
  })

  it('requires a literal confirmation and valid target before removing a representation', async ctx => {
    for (const confirmed of [undefined, false, 'true', 1]) {
      ctx.req.body = { targetProjectId: 'a'.repeat(24), branchName: 'gone', confirmed }
      await ctx.controller.deleteRemovedBranch(ctx.req, ctx.res, vi.fn())
      expect(ctx.res.status).toHaveBeenLastCalledWith(400)
    }
    expect(ctx.global.deleteBranch).not.toHaveBeenCalled()
    for (const targetProjectId of [undefined, 'not-an-id', ['a'.repeat(24)]]) {
      ctx.req.body = { targetProjectId, branchName: 'gone', confirmed: true }
      await ctx.controller.deleteRemovedBranch(ctx.req, ctx.res, vi.fn())
      expect(ctx.res.status).toHaveBeenLastCalledWith(400)
    }
    expect(ctx.global.deleteBranch).not.toHaveBeenCalled()
    ctx.req.body = { targetProjectId: 'a'.repeat(24), branchName: 'gone' }
    ctx.req.body.confirmed = true
    await ctx.controller.deleteRemovedBranch(ctx.req, ctx.res, vi.fn())
    expect(ctx.global.deleteBranch).toHaveBeenCalledExactlyOnceWith('member', 'branch-a', 'a'.repeat(24), 'gone', {
      deleterUser: { _id: 'member' }, ipAddress: undefined, deletedReason: 'user',
    })
  })

  it('plans only on the explicit endpoint and reports authorization errors', async ctx => {
    await ctx.controller.globalSyncPlan(ctx.req, ctx.res, vi.fn())
    expect(ctx.global.plan).toHaveBeenCalledExactlyOnceWith('member', 'branch-a')
    expect(ctx.global.syncBranch).not.toHaveBeenCalled()
    ctx.global.plan.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }))
    await ctx.controller.globalSyncPlan(ctx.req, ctx.res, vi.fn())
    expect(ctx.res.status).toHaveBeenLastCalledWith(403)
  })

  it('passes unlink confirmation to the local lifecycle with the session actor', async ctx => {
    ctx.req.body = { confirmed: true, keepProjectId: 'keeper', expectedProjectIds: ['keeper'] }
    await ctx.controller.unlinkRepo(ctx.req, ctx.res, vi.fn())
    expect(ctx.unlink.unlink).toHaveBeenCalledExactlyOnceWith('member', 'branch-a', ctx.req.body, {
      deleterUser: { _id: 'member' }, ipAddress: undefined, deletedReason: 'user',
    })
    expect(ctx.res.json).toHaveBeenCalledWith({ projectId: 'keeper' })
  })

  it('loads the owner-only local unlink plan without running Sync', async ctx => {
    await ctx.controller.getUnlinkPlan(ctx.req, ctx.res, vi.fn())
    expect(ctx.unlink.plan).toHaveBeenCalledExactlyOnceWith('member', 'branch-a')
    expect(ctx.merge).not.toHaveBeenCalled()
    expect(ctx.unlink.unlink).not.toHaveBeenCalled()
  })

  it('does not pass history acceptance through ordinary Sync', async ctx => {
    ctx.req.body = { confirmed: true, expectedHead: 'a'.repeat(40), message: 'Sync', claimConflictIsResolved: 'true' }
    await ctx.controller.gitMerge(ctx.req, ctx.res, vi.fn())
    expect(ctx.merge).toHaveBeenCalledWith('member', 'branch-a', 'Sync', false)
    expect(ctx.acceptHistory).not.toHaveBeenCalled()
  })

  it('never falls back to legacy replacement on a refused grouped request', async ctx => {
    ctx.manager.getOrImportBranch.mockRejectedValue(
      Object.assign(new Error('forbidden'), { status: 403 })
    )
    await ctx.controller.changeBranch(ctx.req, ctx.res, vi.fn())
    expect(ctx.res.status).toHaveBeenCalledWith(403)
    expect(ctx.legacySwitch).not.toHaveBeenCalled()
  })

  it('preserves the guarded legacy switch for existing connections', async ctx => {
    ctx.state.mockResolvedValue({})
    await ctx.controller.changeBranch(ctx.req, ctx.res, vi.fn())
    expect(ctx.legacySwitch).toHaveBeenCalledWith('member', 'branch-a', 'B')
    expect(ctx.manager.getOrImportBranch).not.toHaveBeenCalled()
  })

  it('lists branches through the authorized service without importing', async ctx => {
    await ctx.controller.listProjectBranches(ctx.req, ctx.res, vi.fn())
    expect(ctx.manager.getBranchesForUser).toHaveBeenCalledWith(
      'member',
      'branch-a'
    )
    expect(ctx.manager.getOrImportBranch).not.toHaveBeenCalled()
  })

  it('passes the viewer identity to the graph and prevents response caching', async ctx => {
    await ctx.controller.getGitGraph(ctx.req, ctx.res, vi.fn())
    expect(ctx.graph).toHaveBeenCalledWith('member', 'branch-a')
    expect(ctx.res.set).toHaveBeenCalledWith('Cache-Control', 'no-store')
    expect(ctx.res.json).toHaveBeenCalledWith({ page: { commits: [] } })
    expect(ctx.manager.getOrImportBranch).not.toHaveBeenCalled()
    expect(ctx.legacySwitch).not.toHaveBeenCalled()
  })

  it('reports a missing viewer connection without falling back to another token', async ctx => {
    const { InvalidTokenError } =
      await import('../../app/src/GitSyncErrors.mjs')
    ctx.graph.mockRejectedValue(
      new InvalidTokenError('no user token', { status: 400 })
    )
    await ctx.controller.getGitGraph(ctx.req, ctx.res, vi.fn())
    expect(ctx.res.status).toHaveBeenCalledWith(401)
    expect(ctx.res.json).toHaveBeenCalledWith({ code: 'github_auth_required' })
  })
})
