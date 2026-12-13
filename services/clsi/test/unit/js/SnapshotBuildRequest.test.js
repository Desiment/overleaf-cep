import { beforeEach, describe, it, expect, vi } from 'vitest'
import assert from 'node:assert/strict'

describe('snapshot compile request validation', () => {
  beforeEach(async ctx => {
    ctx.settings = { enableSnapshotBuilds: true, clsi: { dockerRunner: true } }
    vi.doMock('@overleaf/settings', () => ({ default: ctx.settings }))
    vi.doMock('../../../app/js/OutputCacheManager.js', () => ({ default: { BUILD_REGEX: /^[a-f0-9]+-[a-f0-9]+$/ } }))
    ctx.parser = (await import('../../../app/js/RequestParser.js')).default
    ctx.schema = (await import('../../../app/js/schemas.js')).compileRequestBodySchema
    ctx.body = { compile: {
      options: { build: {}, syncType: 'history-full', historyId: '42', compileGroup: 'standard', timeout: 42 },
      rootResourcePath: 'chapter.tex', rawSnapshot: { files: { 'chapter.tex': { content: 'text' } } },
      baseHistoryVersion: 0, rawChangeOperations: [], globalBlobs: [],
    } }
  })

  it('accepts standard and custom builds, preserving the administrative group and timeout', async ctx => {
    expect(ctx.schema.safeParse(ctx.body).success).toBe(true)
    const standard = await ctx.parser.promises.parse(ctx.body)
    expect(standard.build).toEqual({ rootFile: 'chapter.tex', outputdir: '.', auxdir: '.' })
    expect(standard.compileGroup).toBe('standard')
    expect(standard.timeout).toBe(42000)
    ctx.body.compile.options.build = { script: 'make "$1"', rootFile: 'main.tex', outputdir: 'pdf', auxdir: 'aux' }
    expect((await ctx.parser.promises.parse(ctx.body)).build).toEqual(ctx.body.compile.options.build)
  })

  it('fails closed without both rollout and Docker gates, without changing ordinary requests', async ctx => {
    ctx.settings.enableSnapshotBuilds = false
    await assert.rejects(ctx.parser.promises.parse(ctx.body), /not enabled/)
    ctx.settings.enableSnapshotBuilds = true
    ctx.settings.clsi.dockerRunner = false
    await assert.rejects(ctx.parser.promises.parse(ctx.body), /not enabled/)
    delete ctx.body.compile.options.build
    expect((await ctx.parser.promises.parse(ctx.body)).build).toBeUndefined()
  })

  it('requires a full history snapshot rather than incremental or mixed resources', async ctx => {
    ctx.body.compile.options.syncType = 'history-incremental'
    await assert.rejects(ctx.parser.promises.parse(ctx.body), /complete history/)
    ctx.body.compile.options.syncType = 'history-full'
    ctx.body.compile.resources = [{ path: 'other.tex', content: 'mixed' }]
    await assert.rejects(ctx.parser.promises.parse(ctx.body), /unsupported legacy/)
  })

  it('rejects invalid paths, byte-excessive scripts, extra settings and unsupported legacy flags', async ctx => {
    for (const build of [null, [], { outputdir: '/absolute' }, { script: 'ж'.repeat(40000) }, { extraSetting: true }]) {
      ctx.body.compile.options.build = build
      await assert.rejects(ctx.parser.promises.parse(ctx.body))
    }
    ctx.body.compile.options.build = {}
    ctx.body.compile.options.flags = ['-unsupported']
    await assert.rejects(ctx.parser.promises.parse(ctx.body), /compiler flags/)
    ctx.body.compile.options.flags = ['-file-line-error']
    await ctx.parser.promises.parse(ctx.body)
    ctx.body.compile.options.draft = true
    await assert.rejects(ctx.parser.promises.parse(ctx.body), /unsupported legacy/)
  })

  it('models the wire shape strictly instead of accepting arbitrary project fields', ctx => {
    ctx.body.compile.options.build = { owner: 'not-build-configuration' }
    expect(ctx.schema.safeParse(ctx.body).success).toBe(false)
  })
})
