import { beforeEach, describe, expect, it, vi } from 'vitest'
import mongodb from 'mongodb-legacy'

const { ObjectId } = mongodb

describe('Git Bridge project authorization', () => {
  beforeEach(async ctx => {
    ctx.projectId = String(new ObjectId())
    ctx.userId = String(new ObjectId())
    ctx.getUserId = vi.fn().mockResolvedValue(ctx.userId)
    ctx.read = vi.fn().mockResolvedValue(true)
    ctx.write = vi.fn().mockResolvedValue(true)
    ctx.db = {
      projects: { findOne: vi.fn().mockResolvedValue({ _id: new ObjectId(ctx.projectId) }) },
      githubSyncProjectStates: { findOne: vi.fn().mockResolvedValue(null) },
      githubSyncProjectGroups: { findOne: vi.fn().mockResolvedValue(null) },
    }
    vi.doMock('../../../../app/src/infrastructure/mongodb.mjs', () => ({ db: ctx.db, ObjectId }))
    vi.doMock('../../../../app/src/Features/Authorization/AuthorizationManager.mjs', () => ({
      default: { promises: { canUserReadProject: ctx.read, canUserWriteProjectContent: ctx.write } },
    }))
    vi.doMock('../../app/src/GitBridgePATManager.mjs', () => ({ default: { getUserId: ctx.getUserId } }))
    // This policy must use only persisted local linkage, even without the module
    // enabled or valid GitHub credentials.
    vi.stubEnv('GITHUB_SYNC_ENABLED', 'false')
    ctx.ensureAccess = (await import('../../app/src/GitBridgeAuthMiddleware.mjs')).default
    ctx.req = { params: { project_id: ctx.projectId }, headers: { authorization: 'Bearer existing-pat' } }
    ctx.res = { sendStatus: vi.fn() }
    ctx.next = vi.fn()
  })

  for (const permission of ['read', 'write']) {
    it(`allows ${permission} for a standalone project with the existing ACL and PAT`, async ctx => {
      await ctx.ensureAccess(permission)(ctx.req, ctx.res, ctx.next)
      expect(ctx[permission]).toHaveBeenCalledExactlyOnceWith(ctx.userId, ctx.projectId, null)
      expect(ctx.getUserId).toHaveBeenCalledExactlyOnceWith('existing-pat')
      expect(ctx.req.user_id).toBe(ctx.userId)
      expect(ctx.next).toHaveBeenCalledOnce()
      expect(ctx.res.sendStatus).not.toHaveBeenCalled()
    })

    for (const kind of ['legacy', 'group-root', 'group-child']) {
      it(`denies ${permission} for a ${kind} GitHub connection even when its ACL permits access`, async ctx => {
        ctx.db.githubSyncProjectStates.findOne.mockResolvedValue({
          _id: new ObjectId(), projectId: new ObjectId(ctx.projectId),
          ...(kind === 'legacy' ? {} : { groupId: new ObjectId() }),
        })
        await ctx.ensureAccess(permission)(ctx.req, ctx.res, ctx.next)
        expect(ctx.res.sendStatus).toHaveBeenCalledExactlyOnceWith(403)
        expect(ctx.next).not.toHaveBeenCalled()
        expect(ctx.req.user_id).toBeUndefined()
        expect(ctx.db.githubSyncProjectStates.findOne).toHaveBeenCalledWith(
          { projectId: new ObjectId(ctx.projectId) }, { projection: { _id: 1 } }
        )
      })
    }

    it(`denies ${permission} for a child whose Sync record is missing`, async ctx => {
      ctx.db.projects.findOne.mockResolvedValue({ githubSyncRootProjectId: new ObjectId() })
      await ctx.ensureAccess(permission)(ctx.req, ctx.res, ctx.next)
      expect(ctx.res.sendStatus).toHaveBeenCalledWith(403)
      expect(ctx.next).not.toHaveBeenCalled()
    })

    it(`denies ${permission} for a group root whose Sync record is missing`, async ctx => {
      ctx.db.githubSyncProjectGroups.findOne.mockResolvedValue({ _id: new ObjectId() })
      await ctx.ensureAccess(permission)(ctx.req, ctx.res, ctx.next)
      expect(ctx.db.githubSyncProjectGroups.findOne).toHaveBeenCalledWith(
        { rootProjectId: new ObjectId(ctx.projectId) }, { projection: { _id: 1 } }
      )
      expect(ctx.res.sendStatus).toHaveBeenCalledWith(403)
      expect(ctx.next).not.toHaveBeenCalled()
    })

    it(`rechecks ${permission} with the same PAT after linking and unlinking`, async ctx => {
      const middleware = ctx.ensureAccess(permission)
      await middleware(ctx.req, ctx.res, ctx.next)
      expect(ctx.next).toHaveBeenCalledTimes(1)
      ctx.db.githubSyncProjectStates.findOne.mockResolvedValue({ _id: new ObjectId() })
      await middleware(ctx.req, ctx.res, ctx.next)
      expect(ctx.next).toHaveBeenCalledTimes(1)
      expect(ctx.res.sendStatus).toHaveBeenCalledWith(403)
      ctx.db.githubSyncProjectStates.findOne.mockResolvedValue(null)
      await middleware(ctx.req, ctx.res, ctx.next)
      expect(ctx.next).toHaveBeenCalledTimes(2)
      expect(ctx.getUserId).toHaveBeenCalledTimes(3)
    })

    it(`does not grant ${permission} to a standalone project without the ordinary ACL`, async ctx => {
      ctx[permission].mockResolvedValue(false)
      await ctx.ensureAccess(permission)(ctx.req, ctx.res, ctx.next)
      expect(ctx.res.sendStatus).toHaveBeenCalledWith(403)
      expect(ctx.next).not.toHaveBeenCalled()
    })
  }

  it('does not treat retained dependency boundaries as a GitHub connection after unlink/restoration', async ctx => {
    ctx.db.projects.findOne.mockResolvedValue({ readOnlyDependencyPaths: ['vendor/lib'] })
    await ctx.ensureAccess('read')(ctx.req, ctx.res, ctx.next)
    expect(ctx.next).toHaveBeenCalledOnce()
  })

  for (const collection of ['projects', 'githubSyncProjectStates', 'githubSyncProjectGroups']) {
    it(`fails closed when ${collection} cannot be checked`, async ctx => {
      ctx.db[collection].findOne.mockRejectedValue(new Error('database unavailable'))
      await ctx.ensureAccess('read')(ctx.req, ctx.res, ctx.next)
      expect(ctx.res.sendStatus).toHaveBeenCalledWith(500)
      expect(ctx.next).not.toHaveBeenCalled()
    })
  }

  it('rejects invalid PATs before looking up project state', async ctx => {
    ctx.getUserId.mockResolvedValue(null)
    await ctx.ensureAccess('read')(ctx.req, ctx.res, ctx.next)
    expect(ctx.res.sendStatus).toHaveBeenCalledWith(401)
    expect(ctx.db.githubSyncProjectStates.findOne).not.toHaveBeenCalled()
    expect(ctx.read).not.toHaveBeenCalled()
    expect(ctx.next).not.toHaveBeenCalled()
  })

  it('retains the missing project and malformed authorization responses', async ctx => {
    await ctx.ensureAccess('read')({ ...ctx.req, params: {} }, ctx.res, ctx.next)
    expect(ctx.res.sendStatus).toHaveBeenLastCalledWith(400)
    for (const authorization of ['', 'Basic value', 'Bearer']) {
      await ctx.ensureAccess('read')({ ...ctx.req, headers: { authorization } }, ctx.res, ctx.next)
      expect(ctx.res.sendStatus).toHaveBeenLastCalledWith(401)
    }
    expect(ctx.getUserId).not.toHaveBeenCalled()
    expect(ctx.next).not.toHaveBeenCalled()
  })

  it('rejects an unsupported permission at registration', ctx => {
    expect(() => ctx.ensureAccess('owner')).toThrow('Invalid permission: owner')
  })
})
