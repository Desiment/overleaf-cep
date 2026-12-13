import { beforeEach, describe, it, expect, vi } from 'vitest'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import crypto from 'node:crypto'

const hash = content => crypto.createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest('hex')

describe('authoritative snapshot resources', () => {
  beforeEach(async ctx => {
    ctx.settings = { maxUploadSize: 1024, apis: { filestore: { url: 'http://filestore.test' } } }
    ctx.binary = Buffer.from([0, 1, 2, 255])
    ctx.fetchStream = vi.fn().mockImplementation(async () => Readable.from([ctx.binary]))
    vi.doMock('@overleaf/settings', () => ({ default: ctx.settings }))
    vi.doMock('@overleaf/fetch-utils', () => ({ fetchStream: ctx.fetchStream }))
    ctx.load = (await import('../../../app/js/SnapshotResourceLoader.js')).loadSnapshotResources
    ctx.request = {
      syncType: 'history-full', historyId: '42', baseHistoryVersion: 10,
      rawSnapshot: { files: {
        'main.tex': { content: 'hello' }, '.gitignore': { content: '*.sty' },
        'vendor/lib/lib.sty': { hash: hash(ctx.binary), byteLength: ctx.binary.length },
      } },
      rawChangeOperations: [[{ pathname: 'main.tex', textOperation: [5, ' unpublished'] }]],
      globalBlobs: [],
    }
  })

  it('applies accepted history operations and retains ignored pinned binary dependencies', async ctx => {
    const result = await ctx.load(ctx.request)
    expect(result.baseHistoryVersion).toBe(11)
    expect(result.resources).toEqual([
      { path: 'main.tex', content: 'hello unpublished' },
      { path: '.gitignore', content: '*.sty' },
      { path: 'vendor/lib/lib.sty', content: ctx.binary },
    ])
    expect(ctx.fetchStream.mock.calls[0][0].href).toBe(`http://filestore.test/history/project/42/hash/${hash(ctx.binary)}`)
    expect(ctx.fetchStream.mock.calls[0][1].redirect).toBe('error')
  })

  it('loads lazy text and global blobs through the configured filestore only', async ctx => {
    const content = 'lazy text'
    ctx.request.rawSnapshot.files = { 'main.tex': { hash: hash(content), stringLength: content.length } }
    ctx.request.rawChangeOperations = []
    ctx.request.globalBlobs = [hash(content)]
    ctx.fetchStream.mockImplementation(async () => Readable.from([content]))
    const result = await ctx.load(ctx.request)
    expect(result.resources).toEqual([{ path: 'main.tex', content }])
    expect(ctx.fetchStream.mock.calls[0][0].pathname).toBe(`/history/global/hash/${hash(content)}`)
  })

  it('fails instead of compiling without a missing dependency', async ctx => {
    ctx.fetchStream.mockRejectedValue(new Error('blob unavailable'))
    await assert.rejects(ctx.load(ctx.request), /blob unavailable/)
  })

  it('loads range metadata and omits tracked deletions from the build text', async ctx => {
    const text = 'hello old'
    const ranges = JSON.stringify({ comments: [], trackedChanges: [{
      range: { pos: 5, length: 4 },
      tracking: { userId: 'user', type: 'delete', ts: '2026-01-01T00:00:00.000Z' },
    }] })
    ctx.request.rawSnapshot.files = { 'main.tex': {
      hash: hash(text), stringLength: text.length, rangesHash: hash(ranges),
    } }
    ctx.request.rawChangeOperations = []
    ctx.fetchStream.mockImplementation(async url => Readable.from([url.pathname.endsWith(hash(text)) ? text : ranges]))
    expect((await ctx.load(ctx.request)).resources).toEqual([{ path: 'main.tex', content: 'hello' }])
    expect(ctx.fetchStream).toHaveBeenCalledTimes(2)
  })

  it('bounds aggregate materialized files even when every file is within its limit', async ctx => {
    ctx.settings.maxUploadSize = 3
    ctx.request.rawSnapshot.files = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`file${i}.tex`, { content: 'abc' }]))
    ctx.request.rawChangeOperations = []
    await assert.rejects(ctx.load(ctx.request), /resource size limit/)
  })

  it('bounds aggregate downloaded files before returning a snapshot', async ctx => {
    ctx.settings.maxUploadSize = 4
    ctx.request.rawSnapshot.files = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`file${i}.bin`, { hash: hash(ctx.binary), byteLength: 4 }]))
    ctx.request.rawChangeOperations = []
    await assert.rejects(ctx.load(ctx.request), /blob size limit/)
  })

  it('materializes empty binary and lazy text files without fetching absent empty blobs', async ctx => {
    ctx.request.rawSnapshot.files = {
      'empty.bin': { hash: hash(''), byteLength: 0 },
      'empty.tex': { hash: hash(''), stringLength: 0 },
    }
    ctx.request.rawChangeOperations = []
    expect((await ctx.load(ctx.request)).resources).toEqual([
      { path: 'empty.bin', content: Buffer.alloc(0) },
      { path: 'empty.tex', content: '' },
    ])
    expect(ctx.fetchStream).not.toHaveBeenCalled()
  })

  it('rejects a blob whose contents do not match its pin', async ctx => {
    ctx.fetchStream.mockImplementation(async () => Readable.from(['different bytes']))
    await assert.rejects(ctx.load(ctx.request), /hash mismatch/)
  })

  it('bounds downloaded and inline files before materialization', async ctx => {
    ctx.settings.maxUploadSize = 3
    await assert.rejects(ctx.load(ctx.request), /size limit/)
    ctx.request.rawSnapshot.files = { 'main.tex': { hash: hash(ctx.binary), byteLength: 4 } }
    ctx.request.rawChangeOperations = []
    await assert.rejects(ctx.load(ctx.request), /size limit/)
  })

  it('does not accept an incremental request or a versionless snapshot', async ctx => {
    for (const changes of [{ syncType: 'history-incremental' }, { rawSnapshot: undefined }, { baseHistoryVersion: -1 }]) {
      await assert.rejects(ctx.load({ ...ctx.request, ...changes }), /complete history/)
    }
    expect(ctx.fetchStream).not.toHaveBeenCalled()
  })

  it('honors Stop before downloads and passes cancellation to active requests', async ctx => {
    const controller = new AbortController()
    controller.abort(new Error('stopped'))
    await assert.rejects(ctx.load(ctx.request, controller.signal), /stopped/)
    expect(ctx.fetchStream).not.toHaveBeenCalled()
    const active = new AbortController()
    ctx.fetchStream.mockImplementation(async (_url, { signal }) => {
      active.abort(new Error('stopped during download'))
      signal.throwIfAborted()
    })
    await assert.rejects(ctx.load(ctx.request, active.signal), /stopped during download/)
  })
})
