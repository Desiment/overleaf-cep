import { beforeEach, describe, expect, it, vi } from 'vitest'

describe('GitHub branch navigation controller', () => {
  beforeEach(async ctx => {
    ctx.manager = {
      getOrImportBranch: vi.fn().mockResolvedValue('branch-b'),
      getBranchesForUser: vi
        .fn()
        .mockResolvedValue({ linked: true, branches: ['main', 'B'] }),
    }
    ctx.state = vi.fn().mockResolvedValue({ groupId: 'group' })
    ctx.legacySwitch = vi.fn().mockResolvedValue({ defaultBranchName: 'B' })
    vi.doMock('../../app/src/BranchProjectManager.mjs', () => ({
      default: ctx.manager,
    }))
    vi.doMock('../../app/src/SyncStateManager.mjs', () => ({
      default: { getProjectState: ctx.state },
    }))
    vi.doMock('../../app/src/GitMerge.mjs', () => ({
      doGitMerge: vi.fn(),
      switchProjectBranch: ctx.legacySwitch,
    }))
    vi.doMock('../../app/src/GitHubSyncHandler.mjs', () => ({ default: {} }))
    vi.doMock('../../app/src/TokenManager.mjs', () => ({ default: {} }))
    vi.doMock('../../app/src/GitHubApiClient.mjs', () => ({ default: {} }))
    vi.doMock(
      '../../../../app/src/Features/Authentication/SessionManager.mjs',
      () => ({ default: { getLoggedInUserId: () => 'member' } })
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
    ctx.res = { json: vi.fn(), status: vi.fn().mockReturnThis() }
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
})
