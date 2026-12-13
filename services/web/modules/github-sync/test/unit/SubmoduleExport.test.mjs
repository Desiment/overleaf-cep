import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import Path from 'node:path'
import { Readable } from 'node:stream'
import { gitBlobHash } from '../../app/src/SnapshotFiles.mjs'

const dependency = { path: 'vendor/lib', repo: 'original/lib', commit: 'a'.repeat(40), parentRepo: 'original/paper' }
const config = '[submodule "library name"]\n\tpath = vendor/lib\n\turl = ../lib.git\n\tbranch = stable\n\tupdate = checkout\n'

describe('Copied dependency publication', () => {
  beforeEach(async ctx => {
    ctx.directory = await fs.mkdtemp(Path.join(process.cwd(), '.submodule-export-test-'))
    ctx.api = { listBlobsAtCommit: vi.fn().mockResolvedValue([]), getBlobStream: vi.fn() }
    vi.doMock('../../app/src/GitHubApiClient.mjs', () => ({ default: ctx.api }))
    vi.doMock('@overleaf/settings', () => ({ default: {
      path: { dumpFolder: ctx.directory }, maxEntitiesPerProject: 100, maxUploadSize: 1024 * 1024,
    } }))
    ctx.module = await import('../../app/src/SubmoduleExport.mjs')
    ctx.project = { readOnlyDependencyPaths: [dependency.path], readOnlyDependencies: [{ ...dependency }] }
    ctx.readFile = vi.fn().mockResolvedValue(Buffer.from(config))
  })
  afterEach(async ctx => fs.rm(ctx.directory, { recursive: true, force: true }))

  it('retains top-level pins including empty dependencies, but not nested gitlinks', ctx => {
    expect(ctx.module.dependencyAttributes({ roots: ['vendor/lib'], modules: [dependency,
      { path: 'vendor/lib/nested', repo: 'other/nested', commit: 'b'.repeat(40), parentRepo: 'original/lib' },
    ] })).toEqual(ctx.project)
    expect(ctx.module.getExportDependencies(ctx.project)).toEqual([dependency])
  })

  it('normalizes relative URLs with Git while preserving names and other settings', async ctx => {
    const result = await ctx.module.prepareDependencyExport([dependency], ctx.readFile, 'owner-token')
    expect(result.gitlinks).toEqual([{ path: 'vendor/lib', sha: dependency.commit, type: 'commit', mode: '160000' }])
    expect(result.gitmodules.toString()).toContain('url = https://github.com/original/lib.git')
    expect(result.gitmodules.toString()).toContain('[submodule "library name"]')
    expect(result.gitmodules.toString()).toContain('branch = stable')
    expect(result.gitmodules.toString()).toContain('update = checkout')
    expect(ctx.api.listBlobsAtCommit).toHaveBeenCalledExactlyOnceWith('owner-token', 'original/lib', dependency.commit, true)
    expect(ctx.api.getBlobStream).not.toHaveBeenCalled()
  })

  it('does not rewrite an absolute URL or need access to the former parent repository', async ctx => {
    const content = Buffer.from(config.replace('../lib.git', 'git@github.com:original/lib.git'))
    ctx.readFile.mockResolvedValue(content)
    const result = await ctx.module.prepareDependencyExport([dependency], ctx.readFile, 'new-owner-token')
    expect(result.gitmodules).toEqual(content)
    expect(ctx.api.listBlobsAtCommit.mock.calls.map(args => args[1])).toEqual(['original/lib'])
  })

  it('checks nested pinned private dependencies with the new owner credentials without flattening', async ctx => {
    const nestedConfig = '[submodule "nested"]\npath=nested\nurl=../../private/nested.git\n'
    const nestedCommit = 'b'.repeat(40)
    ctx.api.listBlobsAtCommit.mockImplementation(async (_token, repo) => repo === 'original/lib' ? [
      { path: '.gitmodules', type: 'blob', mode: '100644', sha: gitBlobHash(nestedConfig), size: Buffer.byteLength(nestedConfig) },
      { path: 'nested', type: 'commit', mode: '160000', sha: nestedCommit },
    ] : [])
    ctx.api.getBlobStream.mockImplementation(async () => Readable.from([nestedConfig]))
    const result = await ctx.module.prepareDependencyExport([dependency], ctx.readFile, 'new-owner-token')
    expect(result.gitlinks).toHaveLength(1)
    expect(ctx.api.listBlobsAtCommit).toHaveBeenCalledWith('new-owner-token', 'private/nested', nestedCommit, true)
    expect(ctx.api.getBlobStream.mock.calls.every(args => args[0] === 'new-owner-token')).toBe(true)
  })

  it('fails preflight when the owner cannot read an exact pinned dependency', async ctx => {
    ctx.api.listBlobsAtCommit.mockRejectedValue(new Error('dependency unavailable'))
    await assert.rejects(ctx.module.prepareDependencyExport([dependency], ctx.readFile, 'owner-token'), /dependency unavailable/)
  })

  it('rejects a locally retargeted .gitmodules instead of publishing a different dependency', async ctx => {
    ctx.readFile.mockResolvedValue(Buffer.from(config.replace('../lib.git', '../different.git')))
    await assert.rejects(ctx.module.prepareDependencyExport([dependency], ctx.readFile, 'owner-token'), { status: 409 })
    expect(ctx.api.listBlobsAtCommit).not.toHaveBeenCalled()
  })

  it('rejects missing .gitmodules entries instead of dropping a dependency', async ctx => {
    ctx.readFile.mockResolvedValue(Buffer.from(''))
    await assert.rejects(ctx.module.prepareDependencyExport([dependency], ctx.readFile, 'owner-token'), { status: 409 })
  })

  it('retains the dependency configuration size bound before parsing or remote reads', async ctx => {
    ctx.readFile.mockResolvedValue(Buffer.alloc(1024 * 1024 + 1, ' '))
    await assert.rejects(ctx.module.prepareDependencyExport([dependency], ctx.readFile, 'owner-token'), { status: 422 })
    expect(ctx.api.listBlobsAtCommit).not.toHaveBeenCalled()
  })

  it('keeps blocking old copied files and empty retained roots without complete pin metadata', ctx => {
    for (const project of [
      { readOnlyDependencyPaths: ['vendor/empty'] },
      { rootFolder: [{ fileRefs: [{ linkedFileData: { provider: 'github_submodule' } }] }] },
    ]) assert.throws(() => ctx.module.getExportDependencies(project), { status: 409 })
  })

  it('rejects invalid pins, duplicate roots and overlapping top-level roots', ctx => {
    for (const records of [
      [{ ...dependency, commit: 'main' }], [{ ...dependency, path: '../lib' }],
      [dependency, dependency], [dependency, { ...dependency, path: 'vendor/lib/nested' }],
      [{ ...dependency, repo: 'https://other.invalid/lib' }],
    ]) assert.throws(() => ctx.module.getExportDependencies({ readOnlyDependencies: records }), { status: 409 })
  })

  it('rejects mismatched retained boundaries and unaccounted linked files', ctx => {
    assert.throws(() => ctx.module.getExportDependencies({ ...ctx.project, readOnlyDependencyPaths: ['other'] }), { status: 409 })
    assert.throws(() => ctx.module.getExportDependencies({ ...ctx.project, rootFolder: [{ fileRefs: [{
      name: 'outside.sty', linkedFileData: { provider: 'github_submodule', submodulePath: 'elsewhere' },
    }] }] }), { status: 409 })
  })

  it('does not invent dependencies for ordinary projects', ctx => {
    expect(ctx.module.getExportDependencies({ rootFolder: [] })).toEqual([])
  })
})
