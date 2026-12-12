import { beforeEach, describe, expect, it, vi } from 'vitest'
import mongodb from 'mongodb-legacy'

const { ObjectId } = mongodb

describe('Git Bridge route guards with the real project middleware', () => {
  beforeEach(async ctx => {
    ctx.getState = vi.fn().mockResolvedValue(null)
    ctx.read = vi.fn().mockResolvedValue(true)
    ctx.write = vi.fn().mockResolvedValue(true)
    ctx.handlers = Object.fromEntries(['getDoc', 'getSavedVers', 'getSnapshot', 'postSnapshot'].map(name => [name, vi.fn()]))
    ctx.patHandlers = Object.fromEntries(['validatePersonalAccessToken', 'getUserPersonalAccessTokens', 'createPersonalAccessToken', 'deletePersonalAccessToken'].map(name => [name, vi.fn()]))
    vi.doMock('../../../../app/src/infrastructure/mongodb.mjs', () => ({ ObjectId, db: {
      githubSyncProjectStates: { findOne: ctx.getState },
      githubSyncProjectGroups: { findOne: vi.fn().mockResolvedValue(null) },
      projects: { findOne: vi.fn().mockResolvedValue({}) },
    } }))
    vi.doMock('../../../../app/src/Features/Authorization/AuthorizationManager.mjs', () => ({ default: { promises: {
      canUserReadProject: ctx.read, canUserWriteProjectContent: ctx.write,
    } } }))
    vi.doMock('../../app/src/GitBridgePATManager.mjs', () => ({ default: { getUserId: vi.fn().mockResolvedValue('owner') } }))
    vi.doMock('../../app/src/GitBridgeController.mjs', () => ({ default: ctx.handlers }))
    vi.doMock('../../app/src/GitBridgePATController.mjs', () => ({ default: ctx.patHandlers }))
    ctx.login = vi.fn()
    ctx.rateLimit = vi.fn()
    vi.doMock('../../../../app/src/Features/Authentication/AuthenticationController.mjs', () => ({ default: { requireLogin: () => ctx.login } }))
    vi.doMock('../../../../app/src/Features/Authorization/AuthorizationMiddleware.mjs', () => ({ default: {} }))
    vi.doMock('../../../../app/src/Features/Security/RateLimiterMiddleware.mjs', () => ({ default: { rateLimit: () => ctx.rateLimit } }))
    vi.doMock('../../../../app/src/infrastructure/RateLimiter.mjs', () => ({ RateLimiter: class {} }))
    ctx.web = { get: vi.fn(), post: vi.fn(), delete: vi.fn() }
    ctx.private = { get: vi.fn(), post: vi.fn() }
    ctx.public = { get: vi.fn() }
    ;(await import('../../app/src/GitBridgeRouter.mjs')).default.apply(ctx.web, ctx.private, ctx.public)
    ctx.req = { params: { project_id: String(new ObjectId()), version: '1' }, headers: { authorization: 'Bearer existing-pat' } }
    ctx.res = { sendStatus: vi.fn() }
  })

  for (const [method, suffix, name, permission] of [
    ['get', '', 'getDoc', 'read'],
    ['get', '/saved_vers', 'getSavedVers', 'read'],
    ['get', '/snapshots/:version', 'getSnapshot', 'read'],
    ['post', '/snapshots', 'postSnapshot', 'write'],
  ]) {
    it(`checks current linkage before ${name} and allows it again only after unlink`, async ctx => {
      const path = `/api/v0/docs/:project_id${suffix}`
      const [, middleware, controller] = ctx.private[method].mock.calls.find(([registered]) => registered === path)
      expect(controller).toBe(ctx.handlers[name])
      const next = () => controller(ctx.req, ctx.res)
      await middleware(ctx.req, ctx.res, next)
      expect(controller).toHaveBeenCalledTimes(1)
      expect(ctx[permission]).toHaveBeenCalledWith('owner', ctx.req.params.project_id, null)

      ctx.getState.mockResolvedValue({ _id: new ObjectId() })
      await middleware(ctx.req, ctx.res, next)
      expect(ctx.res.sendStatus).toHaveBeenCalledWith(403)
      expect(controller).toHaveBeenCalledTimes(1)

      ctx.getState.mockResolvedValue(null)
      await middleware(ctx.req, ctx.res, next)
      expect(controller).toHaveBeenCalledTimes(2)
    })
  }

  it('keeps global PAT validation and token management separate from project linkage', ctx => {
    expect(ctx.public.get).toHaveBeenCalledExactlyOnceWith('/oauth/token/info', ctx.rateLimit, ctx.patHandlers.validatePersonalAccessToken)
    expect(ctx.web.get).toHaveBeenCalledWith('/git-bridge/personal-access-tokens', ctx.login, ctx.patHandlers.getUserPersonalAccessTokens)
    expect(ctx.web.post).toHaveBeenCalledWith('/git-bridge/personal-access-tokens', ctx.login, ctx.patHandlers.createPersonalAccessToken)
    expect(ctx.web.delete).toHaveBeenCalledWith('/git-bridge/personal-access-tokens/:token_id', ctx.login, ctx.patHandlers.deletePersonalAccessToken)
    expect(ctx.getState).not.toHaveBeenCalled()
  })
})
