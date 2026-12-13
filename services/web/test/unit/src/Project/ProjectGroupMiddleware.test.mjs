import { beforeEach, describe, expect, it, vi } from 'vitest'

describe('ProjectGroupMiddleware', () => {
  beforeEach(async ctx => {
    ctx.child = '000000000000000000000001'
    ctx.root = '000000000000000000000002'
    ctx.resolve = vi.fn().mockResolvedValue(ctx.root)
    vi.doMock(
      '../../../../app/src/Features/Project/ProjectGroupHandler.mjs',
      () => ({ default: { getRootProjectId: ctx.resolve } })
    )
    ctx.middleware = (
      await import('../../../../app/src/Features/Project/ProjectGroupMiddleware.mjs')
    ).default
  })

  it('canonicalizes only the project param before the auth/controller chain', async ctx => {
    const req = {
      params: { Project_id: ctx.child, user_id: 'member' },
      body: { privilegeLevel: 'readOnly' },
      method: 'PUT',
      route: { path: '/project/:Project_id/users/:user_id' },
    }
    const next = vi.fn()
    await ctx.middleware.useRootProject(req, {}, next)
    expect(req.params).toEqual({ Project_id: ctx.root, user_id: 'member' })
    expect(req.body).toEqual({ privilegeLevel: 'readOnly' })
    expect(next).toHaveBeenCalledExactlyOnceWith()
  })

  it('forwards errors without changing the requested project', async ctx => {
    ctx.resolve.mockRejectedValue(new Error('missing'))
    const req = {
      params: { Project_id: ctx.child },
      method: 'GET',
      route: { path: '/project/:Project_id/members' },
    }
    const next = vi.fn()
    await ctx.middleware.useRootProject(req, {}, next)
    expect(req.params.Project_id).toBe(ctx.child)
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'missing' })
    )
  })
})
