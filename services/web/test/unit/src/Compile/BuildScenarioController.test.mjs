import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import sinon from 'sinon'
import { ObjectId } from 'mongodb-legacy'

describe('build scenario HTTP permissions', () => {
  beforeEach(async ctx => {
    // Load the real schemas without creating database or Redis clients.
    vi.doMock('../../../../app/src/infrastructure/mongodb.mjs', () => ({ db: {}, ObjectId }))
    vi.doMock('../../../../app/src/infrastructure/LockManager.mjs', () => ({ default: { withTimeout: () => ({}) } }))
    ctx.env = process.env.GITHUB_SYNC_ENABLED
    delete process.env.GITHUB_SYNC_ENABLED
    ctx.projectId = 'a'.repeat(24)
    ctx.userId = 'b'.repeat(24)
    ctx.manager = {
      assertEnabled: vi.fn(), getSettings: vi.fn().mockResolvedValue({ version: 0, scenarios: [], selectedId: 'standard' }),
      saveSettings: vi.fn().mockResolvedValue({ version: 1 }), selectScenario: vi.fn().mockResolvedValue({ selectedId: 'standard' }),
    }
    vi.doMock('../../../../app/src/Features/Compile/BuildScenarioManager.mjs', async original => ({ ...await original(), ...ctx.manager }))
    ctx.canWrite = vi.fn().mockResolvedValue(true)
    vi.doMock('../../../../app/src/Features/Authorization/AuthorizationManager.mjs', () => ({ default: { promises: { canUserWriteProjectContent: ctx.canWrite } } }))
    vi.doMock('../../../../app/src/Features/Authentication/SessionManager.mjs', () => ({ default: { getLoggedInUserId: () => ctx.userId } }))
    vi.doMock('../../../../app/src/Features/TokenAccess/TokenAccessHandler.mjs', () => ({ default: { getRequestToken: () => 'token' } }))
    ctx.policy = vi.fn().mockResolvedValue({ protected: false })
    vi.doMock('../../../../modules/github-sync/app/src/BranchWritePolicy.mjs', () => ({ getWritePolicy: ctx.policy }))
    ctx.controller = (await import('../../../../app/src/Features/Compile/BuildScenarioController.mjs')).default
    ctx.BuildScenarioError = (await import('../../../../app/src/Features/Compile/BuildScenarioError.mjs')).BuildScenarioError
    ctx.req = { params: { Project_id: ctx.projectId }, session: {}, body: { version: 0,
      scenarios: [{ id: 'standard', name: 'latexmk', outputdir: '.', auxdir: '.' }] } }
    ctx.res = { json: sinon.stub(), sendStatus: sinon.stub() }
    ctx.res.status = sinon.stub().returns(ctx.res)
    ctx.next = sinon.stub()
  })
  afterEach(ctx => {
    if (ctx.env === undefined) delete process.env.GITHUB_SYNC_ENABLED
    else process.env.GITHUB_SYNC_ENABLED = ctx.env
  })

  it('allows an editor to change definitions', async ctx => {
    await ctx.controller.save(ctx.req, ctx.res, ctx.next)
    expect(ctx.manager.saveSettings).toHaveBeenCalledWith(ctx.projectId, ctx.userId, ctx.req.body)
    sinon.assert.notCalled(ctx.next)
  })
  it('denies read-only definition writes but exposes selection permission', async ctx => {
    ctx.canWrite.mockResolvedValue(false)
    await ctx.controller.save(ctx.req, ctx.res, ctx.next)
    sinon.assert.calledWith(ctx.res.sendStatus, 403)
    expect(ctx.manager.saveSettings).not.toHaveBeenCalled()
    await ctx.controller.get(ctx.req, ctx.res, ctx.next)
    expect(ctx.res.json.firstCall.args[0]).toMatchObject({ canEdit: false, canSelect: true })
  })
  it('keeps protected branches read-only even for an editor', async ctx => {
    process.env.GITHUB_SYNC_ENABLED = 'true'
    ctx.policy.mockResolvedValue({ protected: true })
    await ctx.controller.save(ctx.req, ctx.res, ctx.next)
    sinon.assert.calledWith(ctx.res.sendStatus, 403)
    expect(ctx.manager.saveSettings).not.toHaveBeenCalled()
  })
  it('does not grant editing when protection lookup fails', async ctx => {
    process.env.GITHUB_SYNC_ENABLED = 'true'
    ctx.policy.mockRejectedValue(new Error('unavailable'))
    await ctx.controller.save(ctx.req, ctx.res, ctx.next)
    sinon.assert.calledWith(ctx.res.sendStatus, 403)
    expect(ctx.manager.saveSettings).not.toHaveBeenCalled()
  })
  it('persists selection under the session user, not a supplied identity', async ctx => {
    ctx.req.body = { scenarioId: 'standard' }
    await ctx.controller.select(ctx.req, ctx.res, ctx.next)
    expect(ctx.manager.selectScenario).toHaveBeenCalledWith(ctx.projectId, ctx.userId, 'standard')
    ctx.req.body.userId = 'c'.repeat(24)
    await ctx.controller.select(ctx.req, ctx.res, ctx.next)
    sinon.assert.calledOnce(ctx.next)
    expect(ctx.manager.selectScenario).toHaveBeenCalledTimes(1)
  })

  it('returns a conflict response rather than letting the generic error handler turn it into 500', async ctx => {
    ctx.manager.saveSettings.mockRejectedValue(new ctx.BuildScenarioError(409, 'Reload before saving'))
    await ctx.controller.save(ctx.req, ctx.res, ctx.next)
    sinon.assert.calledWith(ctx.res.status, 409)
    sinon.assert.calledWith(ctx.res.json, { message: 'Reload before saving' })
    sinon.assert.notCalled(ctx.next)
  })

  it('returns 404 when the rollout gate is closed', async ctx => {
    ctx.manager.assertEnabled.mockImplementation(() => { throw new ctx.BuildScenarioError(404, 'disabled') })
    await ctx.controller.get(ctx.req, ctx.res, ctx.next)
    sinon.assert.calledWith(ctx.res.status, 404)
    expect(ctx.manager.getSettings).not.toHaveBeenCalled()
    sinon.assert.notCalled(ctx.next)
  })

  it('returns a removed-selection conflict on the selection endpoint', async ctx => {
    ctx.req.body = { scenarioId: 'standard' }
    ctx.manager.selectScenario.mockRejectedValue(new ctx.BuildScenarioError(409, 'Reload the list'))
    await ctx.controller.select(ctx.req, ctx.res, ctx.next)
    sinon.assert.calledWith(ctx.res.status, 409)
    sinon.assert.calledWith(ctx.res.json, { message: 'Reload the list' })
    sinon.assert.notCalled(ctx.next)
  })

  it('leaves unexpected errors to the generic handler, even if they have a status', async ctx => {
    const error = Object.assign(new Error('internal detail'), { status: 409 })
    ctx.manager.saveSettings.mockRejectedValue(error)
    await ctx.controller.save(ctx.req, ctx.res, ctx.next)
    sinon.assert.calledWithExactly(ctx.next, error)
    sinon.assert.notCalled(ctx.res.json)
    sinon.assert.notCalled(ctx.res.status)
  })
})
