import { beforeEach, describe, it, expect, vi } from 'vitest'
import assert from 'node:assert/strict'
import { ObjectId } from 'mongodb-legacy'

describe('shared build scenarios', () => {
  beforeEach(async ctx => {
    ctx.projectId = 'a'.repeat(24)
    ctx.branchId = 'b'.repeat(24)
    ctx.userId = 'c'.repeat(24)
    ctx.otherUserId = 'd'.repeat(24)
    ctx.customId = '11111111-1111-4111-8111-111111111111'
    ctx.standard = { id: 'standard', name: 'latexmk', outputdir: '.', auxdir: '.' }
    ctx.custom = { id: ctx.customId, name: 'With answers', script: 'make "$1"', outputdir: 'pdf', auxdir: 'aux' }
    ctx.project = { _id: new ObjectId(ctx.projectId) }
    ctx.settings = { enableSnapshotBuilds: true }
    ctx.db = {
      projects: {
        findOne: vi.fn().mockImplementation(async () => structuredClone(ctx.project)),
        updateOne: vi.fn().mockImplementation(async (_filter, update) => {
          if (update.$set.buildSettings) ctx.project.buildSettings = structuredClone(update.$set.buildSettings)
          for (const [key, value] of Object.entries(update.$set)) {
            if (key.startsWith('buildSelections.')) {
              ctx.project.buildSelections ||= {}
              ctx.project.buildSelections[key.split('.')[1]] = value
            }
          }
          return { matchedCount: 1 }
        }),
      },
      githubSyncProjectStates: { findOne: vi.fn().mockResolvedValue(null) },
    }
    ctx.lock = vi.fn().mockImplementation(async (_namespace, _key, fn) => fn())
    ctx.getRoot = vi.fn().mockResolvedValue(ctx.projectId)
    vi.doMock('@overleaf/settings', () => ({ default: ctx.settings }))
    vi.doMock('../../../../app/src/infrastructure/mongodb.mjs', () => ({ db: ctx.db, ObjectId }))
    vi.doMock('../../../../app/src/infrastructure/LockManager.mjs', () => ({ default: { withTimeout: () => ({ promises: { runWithLock: ctx.lock } }) } }))
    vi.doMock('../../../../app/src/Features/Project/ProjectGroupHandler.mjs', () => ({ default: { getRootProjectId: ctx.getRoot } }))
    ctx.manager = await import('../../../../app/src/Features/Compile/BuildScenarioManager.mjs')
    ctx.save = (version = 0) => ctx.manager.saveSettings(ctx.branchId, ctx.userId, { version, scenarios: [ctx.standard, ctx.custom] })
  })

  it('starts with standard latexmk without creating records or performing Sync', async ctx => {
    expect(await ctx.manager.getSettings(ctx.projectId, ctx.userId)).toEqual({ version: 0, scenarios: [ctx.standard], selectedId: 'standard' })
    expect(ctx.db.projects.updateOne).not.toHaveBeenCalled()
  })

  it('stores shared definitions on root authority and uses the lifecycle lock for branches', async ctx => {
    const groupId = new ObjectId('e'.repeat(24))
    ctx.db.githubSyncProjectStates.findOne.mockResolvedValue({ groupId })
    const saved = await ctx.save()
    expect(saved.version).toBe(1)
    expect(ctx.lock.mock.calls[0].slice(0, 2)).toEqual(['githubGroupLifecycle', String(groupId)])
    expect(String(ctx.db.projects.updateOne.mock.calls[0][0]._id)).toBe(ctx.projectId)
    expect(await ctx.manager.getSettings(ctx.projectId, ctx.userId)).toEqual(saved)
    expect(await ctx.manager.getSettings(ctx.branchId, ctx.userId)).toEqual(saved)
  })

  it('remembers only the initiating user selection and resolves persisted scripts', async ctx => {
    await ctx.save()
    await ctx.manager.selectScenario(ctx.branchId, ctx.userId, ctx.customId)
    expect((await ctx.manager.getSettings(ctx.projectId, ctx.otherUserId)).selectedId).toBe('standard')
    expect(await ctx.manager.resolveBuild(ctx.branchId, ctx.userId, 'main.tex')).toEqual({ rootFile: 'main.tex', outputdir: 'pdf', auxdir: 'aux', script: 'make "$1"' })
    expect(await ctx.manager.resolveBuild(ctx.branchId, ctx.otherUserId, 'main.tex')).toEqual({ rootFile: 'main.tex', outputdir: '.', auxdir: '.' })
    expect(ctx.db.projects.updateOne.mock.calls[1][1]).toEqual({ $set: { [`buildSelections.${ctx.userId}`]: ctx.customId } })
    expect((await ctx.manager.getSettings(ctx.projectId, ctx.userId)).buildSelections).toBeUndefined()
  })

  it('rejects stale versions and a lost atomic update instead of overwriting another editor', async ctx => {
    await ctx.save()
    await assert.rejects(ctx.save(), { status: 409 })
    ctx.db.projects.updateOne.mockResolvedValueOnce({ matchedCount: 0 })
    await assert.rejects(ctx.save(1), { status: 409 })
  })

  it('uses standard latexmk anonymously and reads only the current users preference', async ctx => {
    await ctx.save()
    await ctx.manager.selectScenario(ctx.branchId, ctx.userId, ctx.customId)
    expect(await ctx.manager.resolveBuild(ctx.branchId, null, 'main.tex')).toEqual({ rootFile: 'main.tex', outputdir: '.', auxdir: '.' })
    await ctx.manager.getSettings(ctx.branchId, ctx.userId)
    expect(ctx.db.projects.findOne.mock.lastCall[1].projection).toEqual({
      githubSyncRootProjectId: 1, buildSettings: 1, [`buildSelections.${ctx.userId}`]: 1,
    })
  })

  it('does not silently execute a different script after the selected scenario is removed', async ctx => {
    await ctx.save()
    await ctx.manager.selectScenario(ctx.branchId, ctx.userId, ctx.customId)
    await ctx.manager.saveSettings(ctx.projectId, ctx.otherUserId, { version: 1, scenarios: [ctx.standard] })
    await assert.rejects(ctx.manager.resolveBuild(ctx.branchId, ctx.userId, 'main.tex'), { status: 409 })
    await ctx.manager.selectScenario(ctx.branchId, ctx.userId, 'standard')
    expect((await ctx.manager.resolveBuild(ctx.branchId, ctx.userId, 'main.tex')).script).toBeUndefined()
  })

  it('rejects unknown selection, anonymous persistence and invalid definition lists', async ctx => {
    await assert.rejects(ctx.manager.selectScenario(ctx.projectId, ctx.userId, ctx.customId), { status: 409 })
    await assert.rejects(ctx.manager.selectScenario(ctx.projectId, null, 'standard'), { status: 403 })
    for (const scenarios of [[], [ctx.custom], [ctx.standard, ctx.standard],
      [{ ...ctx.standard, script: 'true' }], [ctx.standard, { ...ctx.custom, script: '' }],
      [ctx.standard, { ...ctx.custom, script: 'я'.repeat(40000) }],
      [{ ...ctx.standard, outputdir: '/absolute' }],
      [ctx.standard, { ...ctx.custom, name: 'latexmk' }]]) {
      await assert.rejects(ctx.manager.saveSettings(ctx.projectId, ctx.userId, { version: 0, scenarios }))
    }
    expect(ctx.db.projects.updateOne).not.toHaveBeenCalled()
  })

  it('fails closed when disabled or root authority is unavailable', async ctx => {
    ctx.settings.enableSnapshotBuilds = false
    await assert.rejects(ctx.manager.getSettings(ctx.projectId, ctx.userId), { status: 404 })
    expect(ctx.getRoot).not.toHaveBeenCalled()
    ctx.settings.enableSnapshotBuilds = true
    ctx.project.githubSyncRootProjectId = new ObjectId('e'.repeat(24))
    await assert.rejects(ctx.save(), { status: 409 })
    expect(ctx.db.projects.updateOne).not.toHaveBeenCalled()
  })
})
