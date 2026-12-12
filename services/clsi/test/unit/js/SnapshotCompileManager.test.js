import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import assert from 'node:assert/strict'

describe('snapshot compile lifecycle', () => {
  beforeEach(async ctx => {
    vi.doMock('@overleaf/settings', () => ({ default: { enableSnapshotBuilds: true, clsi: { dockerRunner: true } } }))
    ctx.resources = [{ path: 'main.tex', content: 'accepted edits' }]
    ctx.load = vi.fn().mockResolvedValue({ resources: ctx.resources, baseHistoryVersion: 11 })
    vi.doMock('../../../app/js/SnapshotResourceLoader.js', async original => ({ ...await original(), loadSnapshotResources: ctx.load }))
    ctx.result = { status: 'success', warnings: ['synctex-missing'], files: [
      { path: 'output.stdout', file: '/results/output.stdout', size: 3 },
      { path: 'output.pdf', file: '/results/output.pdf', size: 7 },
    ] }
    ctx.run = vi.fn().mockImplementation(async (_request, consume) => consume(ctx.result))
    ctx.save = vi.fn().mockImplementation(async (_ctx, files) => ({ buildId: '1-abc', outputFiles: files.map(file => ({ ...file, build: '1-abc' })) }))
    vi.doMock('../../../app/js/SnapshotBuildRunner.js', () => ({ runSnapshotBuild: ctx.run }))
    vi.doMock('../../../app/js/OutputCacheManager.js', () => ({ default: { promises: { saveOutputFiles: ctx.save } } }))
    ctx.module = await import('../../../app/js/SnapshotCompileManager.js')
    ctx.request = { build: { script: 'make "$1"' }, syncType: 'history-full', historyId: '42',
      rawSnapshot: { files: { 'main.tex': { content: 'source' } } }, rawChangeOperations: [], baseHistoryVersion: 10,
      rootResourcePath: 'main.tex', compiler: 'pdflatex', timeout: 1000, compileGroup: 'standard', metricsOpts: {},
    }
    ctx.compile = () => ctx.module.compileSnapshot('project-user', ctx.request, '/output/project-user', {}, {})
  })
  afterEach(() => vi.useRealTimers())

  it('loads the complete snapshot and caches only validated outputs under the original identity', async ctx => {
    const result = await ctx.compile()
    expect(ctx.run.mock.calls[0][0]).toMatchObject({ resources: ctx.resources, selectedFile: 'main.tex', compileGroup: 'standard', timeout: 1000 })
    expect(ctx.save.mock.calls[0].slice(2)).toEqual(['/results', '/output/project-user'])
    expect(ctx.save.mock.calls[0][1].some(file => 'file' in file)).toBe(false)
    expect(result).toMatchObject({ status: 'success', buildId: '1-abc', baseHistoryVersion: 11, warnings: ['synctex-missing'] })
    expect(ctx.module.isSnapshotBuildRunning('project-user')).toBe(false)
  })

  it('keeps the active job until output caching has finished', async ctx => {
    let finish
    const caching = new Promise(resolve => { finish = resolve })
    let reached
    const reachedCache = new Promise(resolve => { reached = resolve })
    ctx.save.mockImplementation(async () => { reached(); await caching; return { outputFiles: [], buildId: '1-abc' } })
    const compile = ctx.compile()
    await reachedCache
    expect(ctx.module.isSnapshotBuildRunning('project-user')).toBe(true)
    ctx.module.stopSnapshotBuild('project-user')
    expect(ctx.module.isSnapshotBuildRunning('project-user')).toBe(true)
    finish()
    expect((await compile).status).toBe('terminated')
    expect(ctx.module.isSnapshotBuildRunning('project-user')).toBe(false)
  })

  it('stops during resource loading and never starts the script', async ctx => {
    ctx.load.mockImplementation(async (_req, signal) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))
    const result = assert.rejects(ctx.compile(), { terminated: true })
    ctx.module.stopSnapshotBuild('other-user')
    expect(ctx.module.isSnapshotBuildRunning('project-user')).toBe(true)
    ctx.module.stopSnapshotBuild('project-user')
    await result
    expect(ctx.run).not.toHaveBeenCalled()
    expect(ctx.module.isSnapshotBuildRunning('project-user')).toBe(false)
  })

  it('does not execute after a missing blob or retain a failed job', async ctx => {
    ctx.load.mockRejectedValue(new Error('missing blob'))
    await assert.rejects(ctx.compile(), /missing blob/)
    expect(ctx.run).not.toHaveBeenCalled()
    expect(ctx.module.isSnapshotBuildRunning('project-user')).toBe(false)
  })

  it('bounds loading plus execution by the existing lock grace period', async ctx => {
    vi.useFakeTimers()
    ctx.load.mockImplementation(async (_req, signal) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))))
    const result = assert.rejects(ctx.compile(), { timedout: true })
    vi.advanceTimersByTime(121000)
    await result
    expect(ctx.run).not.toHaveBeenCalled()
  })

  it('preserves timeout and failure status while caching their logs', async ctx => {
    ctx.result.status = 'timeout'
    ctx.result.files = ctx.result.files.slice(0, 1)
    const result = await ctx.compile()
    expect(result.status).toBe('timedout')
    expect(result.outputFiles[0].path).toBe('output.stdout')
  })

  it('releases its active registration on cache errors', async ctx => {
    ctx.save.mockRejectedValue(new Error('cache failed'))
    await assert.rejects(ctx.compile(), /cache failed/)
    expect(ctx.module.isSnapshotBuildRunning('project-user')).toBe(false)
  })
})
