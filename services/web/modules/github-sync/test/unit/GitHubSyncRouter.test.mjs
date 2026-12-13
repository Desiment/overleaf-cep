import { beforeEach, describe, expect, it, vi } from 'vitest'

describe('GitHub navigation route authorization', () => {
  beforeEach(async ctx => {
    ctx.login = vi.fn()
    ctx.read = vi.fn()
    ctx.write = vi.fn()
    ctx.list = vi.fn()
    ctx.open = vi.fn()
    ctx.merge = vi.fn()
    ctx.accept = vi.fn()
    ctx.graph = vi.fn()
    ctx.plan = vi.fn()
    ctx.globalBranch = vi.fn()
    ctx.removeBranch = vi.fn()
    ctx.unlinkPlan = vi.fn()
    ctx.unlink = vi.fn()
    ctx.syncAcl = vi.fn()
    vi.doMock(
      '../../../../app/src/Features/Authentication/AuthenticationController.mjs',
      () => ({ default: { requireLogin: () => ctx.login } })
    )
    vi.doMock(
      '../../../../app/src/Features/Authorization/AuthorizationMiddleware.mjs',
      () => ({
        default: {
          ensureUserCanReadProject: ctx.read,
          ensureUserCanWriteProjectContent: ctx.write,
          ensureUserCanSyncProject: ctx.syncAcl,
        },
      })
    )
    vi.doMock('../../app/src/GitHubSyncController.mjs', () => ({
      default: {
        listProjectBranches: ctx.list,
        changeBranch: ctx.open,
        gitMerge: ctx.merge,
        acceptHistory: ctx.accept,
        getGitGraph: ctx.graph,
        globalSyncPlan: ctx.plan,
        globalSyncBranch: ctx.globalBranch,
        deleteRemovedBranch: ctx.removeBranch,
        getUnlinkPlan: ctx.unlinkPlan,
        unlinkRepo: ctx.unlink,
      },
    }))
    ctx.router = { get: vi.fn(), post: vi.fn(), delete: vi.fn() }
    ;(await import('../../app/src/GitHubSyncRouter.mjs')).default.apply(
      ctx.router
    )
  })

  it('requires login and the Sync ACL for explicit history acceptance', ctx => {
    expect(ctx.router.post).toHaveBeenCalledWith(
      '/project/:project_id/github-sync/accept-history', ctx.login, ctx.syncAcl, ctx.accept
    )
  })

  it('requires login and the Sync ACL for every Global Sync request, without blocking receive-only protected branches', ctx => {
    for (const [suffix, handler] of [['plan', ctx.plan], ['branch', ctx.globalBranch], ['delete-branch', ctx.removeBranch]]) {
      expect(ctx.router.post).toHaveBeenCalledWith(`/project/:project_id/github-sync/global/${suffix}`, ctx.login, ctx.syncAcl, handler)
    }
  })

  it('requires login and project read authorization before discovery and navigation', ctx => {
    expect(ctx.router.get).toHaveBeenCalledWith(
      '/project/:project_id/github-sync/branches',
      ctx.login,
      ctx.read,
      ctx.list
    )
    expect(ctx.router.post).toHaveBeenCalledWith(
      '/project/:project_id/github-sync/branch',
      ctx.login,
      ctx.read,
      ctx.open
    )
  })

  it('still requires project write authorization for Sync', ctx => {
    expect(ctx.router.post).toHaveBeenCalledWith(
      '/project/:project_id/github-sync/merge',
      ctx.login,
      ctx.syncAcl,
      ctx.merge
    )
  })

  it('does not require GitHub branch write access for local unlink, with ownership checked in the service', ctx => {
    expect(ctx.router.get).toHaveBeenCalledWith('/project/:project_id/github-sync/unlink-plan', ctx.login, ctx.read, ctx.unlinkPlan)
    expect(ctx.router.delete).toHaveBeenCalledWith('/project/:project_id/github-sync', ctx.login, ctx.syncAcl, ctx.unlink)
  })

  it('protects graph and commit details with login and project read authorization', ctx => {
    for (const path of [
      '/project/:project_id/github-sync/graph',
      '/project/:project_id/github-sync/graph/commit/:sha',
    ]) {
      expect(ctx.router.get).toHaveBeenCalledWith(
        path,
        ctx.login,
        ctx.read,
        ctx.graph
      )
    }
  })
})
