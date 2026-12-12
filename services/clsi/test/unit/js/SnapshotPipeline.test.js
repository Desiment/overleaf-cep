import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import Path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { PassThrough, Readable } from 'node:stream'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'

describe('snapshot history to durable output cache', () => {
  beforeEach(async ctx => {
    ctx.root = await fs.mkdtemp(Path.join(os.tmpdir(), 'snapshot-pipeline-'))
    ctx.compiles = Path.join(ctx.root, 'compiles')
    ctx.output = Path.join(ctx.root, 'output', `${'a'.repeat(24)}-${'b'.repeat(24)}`)
    await fs.mkdir(ctx.compiles)
    ctx.settings = {
      enableSnapshotBuilds: true, maxUploadSize: 1024 * 1024,
      path: { compilesDir: ctx.compiles, sandboxedCompilesHostDirCompiles: ctx.compiles },
      apis: { filestore: { url: 'http://filestore.test' } },
      clsi: { dockerRunner: true, archive_logs: true, optimiseInDocker: true,
        docker: { image: 'texlive:test', user: 'tex', env: { HOME: '/tmp' } } },
    }
    vi.doMock('@overleaf/settings', () => ({ default: ctx.settings }))
    // Content-range caching is not enabled in these tests.
    vi.doMock('../../../app/js/ContentCacheManager.js', () => ({ default: {} }))
    ctx.fetch = vi.fn().mockImplementation(async () => Readable.from(['pinned dependency']))
    vi.doMock('@overleaf/fetch-utils', () => ({ fetchStream: ctx.fetch }))
    ctx.stream = new PassThrough()
    ctx.container = {
      attach: vi.fn().mockResolvedValue(ctx.stream),
      start: vi.fn().mockImplementation(async () => {
        ctx.stdout.write('command log')
        expect(await fs.readFile(Path.join(ctx.source, 'main.tex'), 'utf8')).toBe('hello unpublished')
        expect(await fs.readFile(Path.join(ctx.source, 'vendor/lib.sty'), 'utf8')).toBe('pinned dependency')
        await fs.writeFile(Path.join(ctx.delivery, 'output.pdf'), '%PDF-test')
        await fs.writeFile(Path.join(ctx.delivery, 'output.log'), 'latex log')
      }),
      wait: vi.fn().mockImplementation(async () => { ctx.stream.emit('end'); return { StatusCode: 0 } }),
      remove: vi.fn().mockResolvedValue(),
    }
    vi.doMock('dockerode', () => ({ default: class {
      async createContainer(options) {
        for (const [field, containerPath] of [['source', '/compile'], ['delivery', '/output']]) {
          const suffix = `:${containerPath}:rw`
          ctx[field] = options.HostConfig.Binds.find(bind => bind.endsWith(suffix)).slice(0, -suffix.length)
        }
        return ctx.container
      }
      modem = { demuxStream: (_stream, stdout) => { ctx.stdout = stdout } }
    } }))
    ctx.cache = (await import('../../../app/js/OutputCacheManager.js')).default
    ctx.archive = ctx.cache.archiveLogs
    // Delay archival until after snapshot disposal to exercise the lifetime boundary.
    ctx.archiveSpy = vi.spyOn(ctx.cache, 'archiveLogs').mockImplementation(() => {})
    ctx.manager = await import('../../../app/js/SnapshotCompileManager.js')
    const blob = 'pinned dependency'
    const hash = crypto.createHash('sha1').update(`blob ${Buffer.byteLength(blob)}\0${blob}`).digest('hex')
    ctx.request = {
      build: { script: 'make "$1"' }, syncType: 'history-full', historyId: '42', baseHistoryVersion: 10,
      rawSnapshot: { files: {
        'main.tex': { content: 'hello' }, '.gitignore': { content: '*.sty' },
        'vendor/lib.sty': { hash, byteLength: Buffer.byteLength(blob) },
      } },
      rawChangeOperations: [[{ pathname: 'main.tex', textOperation: [5, ' unpublished'] }]],
      rootResourcePath: 'main.tex', compiler: 'pdflatex', timeout: 1000, metricsOpts: {},
    }
    ctx.compile = () => ctx.manager.compileSnapshot('project-user', ctx.request, ctx.output, {}, {})
  })

  afterEach(async ctx => {
    // Drain queued expiry before removing this test's own temporary directory.
    await ctx.cache.promises.queueDirOperation(ctx.output, async () => {})
    ctx.archiveSpy.mockRestore()
    await fs.rm(ctx.root, { recursive: true, force: true })
  })

  it('keeps PDF and logs after snapshot disposal and archives from the persistent cache', async ctx => {
    const result = await ctx.compile()
    expect(result.status).toBe('success')
    expect(result.warnings).toEqual(['synctex-missing'])
    expect(result.baseHistoryVersion).toBe(11)
    expect(await fs.readdir(ctx.compiles)).toEqual([])
    expect(result.outputFiles.every(file => !('file' in file))).toBe(true)
    const cached = name => Path.join(ctx.output, ctx.cache.path(result.buildId, name))
    expect(await fs.readFile(cached('output.pdf'), 'utf8')).toBe('%PDF-test')
    expect(await fs.readFile(cached('output.stdout'), 'utf8')).toBe('command log')
    expect(ctx.archiveSpy.mock.calls[0][1]).toBe(Path.dirname(cached('output.log')))
    await promisify(ctx.archive)(...ctx.archiveSpy.mock.calls[0].slice(0, 4))
    expect(await fs.readFile(Path.join(ctx.output, ctx.cache.ARCHIVE_SUBDIR, result.buildId, 'output.log'), 'utf8')).toBe('latex log')
  })

  it('caches failure logs but not a PDF delivered by a failed process', async ctx => {
    ctx.container.wait.mockImplementation(async () => { ctx.stream.emit('end'); return { StatusCode: 42 } })
    const result = await ctx.compile()
    expect(result.status).toBe('failure')
    expect(result.outputFiles.map(file => file.path)).toEqual(['output.stdout', 'output.stderr', 'output.log'])
    expect(await fs.readdir(ctx.compiles)).toEqual([])
    await assert.rejects(fs.stat(Path.join(ctx.output, ctx.cache.path(result.buildId, 'output.pdf'))), { code: 'ENOENT' })
    expect(await fs.readFile(Path.join(ctx.output, ctx.cache.path(result.buildId, 'output.log')), 'utf8')).toBe('latex log')
  })

  it('keeps build-specific navigation metadata after deleting the snapshot', async ctx => {
    const start = ctx.container.start.getMockImplementation()
    ctx.container.start.mockImplementation(async () => {
      await start()
      await fs.writeFile(Path.join(ctx.delivery, 'output.synctex.gz'), gzipSync('SyncTeX Version:1\nInput:1:/compile/main.tex\nOutput:pdf\nContent:\n!123\n'))
    })
    const result = await ctx.compile()
    expect(result.snapshotBuild).toBe(true)
    expect(result.warnings).toEqual([])
    expect(result.outputFiles.some(file => file.path === 'output.snapshot.json')).toBe(false)
    expect(await fs.readdir(ctx.compiles)).toEqual([])
    const { readSnapshotMetadata, inputForFile, fileForInput } = await import('../../../app/js/SnapshotSynctex.js')
    const mapping = await readSnapshotMetadata(Path.join(ctx.output, ctx.cache.CACHE_SUBDIR, result.buildId))
    expect(inputForFile(mapping, 'main.tex')).toBe('/compile/main.tex')
    expect(fileForInput(mapping, '/compile/./main.tex')).toBe('main.tex')
  })

  it('retains the legacy strace archival source outside the public output cache', async ctx => {
    const source = Path.join(ctx.root, 'legacy-source')
    await fs.mkdir(source)
    await fs.writeFile(Path.join(source, 'strace.log'), 'trace')
    await fs.writeFile(Path.join(source, 'output.log'), 'log')
    const result = await ctx.cache.promises.saveOutputFiles(
      { request: {}, stats: {}, timings: {} },
      [{ path: 'strace.log' }, { path: 'output.log' }], source, ctx.output
    )
    expect(result.outputFiles.map(file => file.path)).toEqual(['output.log'])
    expect(ctx.archiveSpy.mock.calls[0][1]).toBe(source)
    await promisify(ctx.archive)(...ctx.archiveSpy.mock.calls[0].slice(0, 4))
    expect(await fs.readFile(Path.join(ctx.output, ctx.cache.ARCHIVE_SUBDIR, result.buildId, 'strace.log'), 'utf8')).toBe('trace')
  })
})
