import { beforeEach, describe, expect, it, vi } from 'vitest'

describe('File-tree visibility route', () => {
  beforeEach(async ctx => {
    ctx.read = vi.fn()
    ctx.handler = vi.fn()
    vi.doMock('../../../../app/src/Features/Editor/EditorHttpController.mjs', () => ({
      default: { fileTreeVisibility: ctx.handler }, joinProjectSchema: {},
    }))
    vi.doMock('../../../../app/src/Features/Authorization/AuthorizationMiddleware.mjs', () => ({ default: { ensureUserCanReadProject: ctx.read } }))
    vi.doMock('../../../../app/src/Features/Authentication/AuthenticationController.mjs', () => ({ default: { requirePrivateApiAuth: () => vi.fn() } }))
    vi.doMock('../../../../app/src/Features/Security/RateLimiterMiddleware.mjs', () => ({ default: { rateLimit: () => vi.fn() } }))
    vi.doMock('../../../../app/src/infrastructure/RateLimiter.mjs', () => ({ RateLimiter: class {} }))
    vi.doMock('../../../../app/src/infrastructure/AsyncLocalStorage.mjs', () => ({ default: { middleware: vi.fn() } }))
    ctx.web = { get: vi.fn(), post: vi.fn(), delete: vi.fn() }
    ctx.private = { get: vi.fn(), post: vi.fn() }
    ;(await import('../../../../app/src/Features/Editor/EditorRouter.mjs')).default.apply(ctx.web, ctx.private)
  })

  it('uses project read authorization, including read-only/link-sharing users, without a write or GitHub check', ctx => {
    expect(ctx.web.get).toHaveBeenCalledExactlyOnceWith(
      '/project/:Project_id/file-tree/visibility', ctx.read, ctx.handler
    )
  })
})
