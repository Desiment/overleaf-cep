import { describe, expect, it, vi } from 'vitest'
import { gitBlobHash } from '../../app/src/SnapshotFiles.mjs'
import assert from 'node:assert/strict'

vi.mock('../../app/src/HistoryManager.mjs', () => ({ default: {} }))
vi.mock('../../app/src/GitHubApiClient.mjs', () => ({ default: {} }))
const { buildFilePolicy, preserveLocalFiles } = await import('../../app/src/SyncFilePolicy.mjs')

const snapshot = contents => Object.fromEntries(Object.entries(contents).map(([path, content]) => [path, { data: { content } }]))
const hashes = contents => Object.fromEntries(Object.entries(contents).map(([path, content]) => [path, gitBlobHash(content)]))
async function policy(local, remote = {}, baseline = remote, unimportedPaths) {
  return buildFilePolicy({
    snapshot: snapshot(local), baseline: snapshot(baseline), base: hashes(remote), unimportedPaths,
    readLocal: async path => Buffer.from(local[path]),
    readBase: async path => Buffer.from(remote[path]),
  })
}

describe('Sync file policy', () => {
  it('preserves virtual gitlinks and excludes materialized sources even after interrupted application', async () => {
    const config = 'submodule configuration'
    const local = { '.gitmodules': config, 'vendor/lib/lib.sty': 'private dependency', 'old-dependency/leftover': 'leftover', 'main.tex': 'parent' }
    const base = { ...hashes({ '.gitmodules': config, 'main.tex': 'parent' }), 'vendor/lib': `gitlink:${'a'.repeat(40)}` }
    const result = await buildFilePolicy({
      snapshot: snapshot(local), baseline: snapshot(local), base,
      submodulePaths: ['old-dependency'], readLocal: async path => Buffer.from(local[path]),
    })
    expect(result.hashes).toEqual(base)
    expect(result.preserved).toEqual({})
    expect(result.unimportedPaths).toEqual([])
  })

  it('rejects local changes and deletions of submodule configuration', async () => {
    const base = { '.gitmodules': gitBlobHash('original'), vendor: 'gitlink:pinned' }
    for (const local of [{ '.gitmodules': 'changed' }, {}]) {
      await assert.rejects(buildFilePolicy({
        snapshot: snapshot(local), baseline: snapshot({ '.gitmodules': 'original' }), base,
        readLocal: async () => Buffer.from(''),
      }), { status: 409 })
    }
  })

  it('excludes only new ignored files, not tracked edits or deletions', async () => {
    const rules = '*.aux\n'
    const remote = { '.gitignore': rules, 'tracked.aux': 'old', 'deleted.aux': 'old' }
    const result = await policy({ '.gitignore': rules, 'tracked.aux': 'new', 'new.aux': 'private' }, remote)
    expect(result.hashes).toEqual(hashes({ '.gitignore': rules, 'tracked.aux': 'new' }))
    expect(result.preserved).toEqual(hashes({ 'new.aux': 'private' }))
    expect(result.unimportedPaths).toEqual([])
  })

  it('uses omitted remote ignore files without turning any omitted file into a deletion', async () => {
    const result = await policy(
      { 'main.tex': 'new', 'new.aux': 'private' },
      { '.gitignore': '*.aux', 'main.tex': 'old', '.hidden': 'keep', 'tracked.aux': 'keep' },
      { 'main.tex': 'old' }
    )
    expect(result.hashes).toEqual(hashes({ '.gitignore': '*.aux', 'main.tex': 'new', '.hidden': 'keep', 'tracked.aux': 'keep' }))
    expect(result.preserved).toEqual(hashes({ 'new.aux': 'private' }))
    expect(result.unimportedPaths).toEqual(['.gitignore', '.hidden', 'tracked.aux'])
  })

  it('does not resurrect a receive-only deletion when the local baseline advances', async () => {
    const result = await policy({ 'main.tex': 'new' }, { 'main.tex': 'old', 'deleted.tex': 'old' }, { 'main.tex': 'new' }, [])
    expect(result.hashes).toEqual(hashes({ 'main.tex': 'new' }))
    expect(result.unimportedPaths).toEqual([])
  })

  it('stops treating an omitted path as omitted once it appears locally', async () => {
    const result = await policy({}, { '.hidden': 'old' }, { '.hidden': 'old' }, ['.hidden'])
    expect(result.hashes).toEqual({})
    expect(result.unimportedPaths).toEqual([])
  })

  it('honors deletion and replacement of a local ignore file, rather than reusing remote rules', async () => {
    const remote = { '.gitignore': '*.aux', 'main.tex': 'old' }
    expect((await policy({ 'main.tex': 'old', 'new.aux': 'publish' }, remote)).hashes)
      .toEqual(hashes({ 'main.tex': 'old', 'new.aux': 'publish' }))
    expect((await policy({ '.gitignore': '', 'new.aux': 'publish' }, remote)).hashes)
      .toEqual(hashes({ '.gitignore': '', 'new.aux': 'publish' }))
  })

  it('preserves ignored local files and stops exact or directory collisions', () => {
    const local = hashes({ 'cache/local.tex': 'private' })
    expect(preserveLocalFiles(hashes({ 'main.tex': 'remote' }), local)).toEqual({ ...hashes({ 'main.tex': 'remote' }), ...local })
    for (const remote of [{ 'cache/local.tex': 'other' }, { cache: 'file' }, { 'cache/local.tex/child': 'file' }]) {
      expect(() => preserveLocalFiles(hashes(remote), local)).toThrow(/overwrite ignored local file/)
    }
    expect(preserveLocalFiles(local, local)).toEqual(local)
  })
})
