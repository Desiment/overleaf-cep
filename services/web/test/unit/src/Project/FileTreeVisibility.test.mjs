import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import assert from 'node:assert/strict'

const doc = (id, name) => ({ _id: id, name })
const folder = (id, name, docs = [], folders = [], fileRefs = []) => ({ _id: id, name, docs, folders, fileRefs })

describe('Local file-tree visibility', () => {
  beforeEach(async ctx => {
    ctx.rules = {
      root: '*.aux\n/build/\ncache/\n*.tmp\n/only-root.tex\n*.LOG\n',
      nested: '!keep.aux\n/local.tex\n!reopen.tmp/\n',
      reopen: '*.tex\n!keep.tex\n',
      cache: '!keep.tex\n',
    }
    ctx.project = { rootFolder: [folder('root-folder', 'rootFolder', [
      doc('root', '.gitignore'), doc('main', 'main.tex'), doc('aux', 'main.aux'),
      doc('tracked', 'tracked.aux'), doc('only-root', 'only-root.tex'),
      doc('uppercase', 'a.LOG'), doc('lowercase', 'a.log'), doc('dotfile', '.latexmkrc'),
    ], [
      folder('build', 'build', [doc('build-main', 'main.tex')]),
      folder('chapters', 'chapters', [doc('nested', '.gitignore'), doc('keep', 'keep.aux'), doc('drop', 'drop.aux'), doc('local', 'local.tex'), doc('nested-root', 'only-root.tex')], [
        folder('reopen-dir', 'reopen.tmp', [doc('reopen', '.gitignore'), doc('reopen-keep', 'keep.tex'), doc('reopen-drop', 'drop.tex')]),
        folder('nested-build', 'build', [doc('nested-build-main', 'main.tex')]),
      ]),
      folder('cache-dir', 'cache', [doc('cache', '.gitignore'), doc('cache-keep', 'keep.tex')]),
    ])] }
    ctx.getProject = vi.fn(async () => ctx.project)
    ctx.getDocument = vi.fn(async (_projectId, id) => ({ lines: ctx.rules[id].split('\n') }))
    ctx.getBlob = vi.fn().mockImplementation(async () => ({ stream: Readable.from(['*.log\n']) }))
    vi.doMock('../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({ default: { promises: { getProject: ctx.getProject } } }))
    vi.doMock('../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs', () => ({ default: { promises: { getDocument: ctx.getDocument } } }))
    vi.doMock('../../../../app/src/Features/History/HistoryManager.mjs', () => ({ default: { promises: { requestBlobWithProjectId: ctx.getBlob } } }))
    ctx.getHidden = (await import('../../../../app/src/Features/Project/FileTreeVisibility.mjs')).getHiddenEntityIds
  })

  it('hides rule files and matching files/folders with the same nested semantics as Sync', async ctx => {
    const before = structuredClone(ctx.project)
    const result = await ctx.getHidden('branch-a')
    expect(new Set(result)).toEqual(new Set([
      'root', 'aux', 'tracked', 'only-root', 'uppercase', 'build', 'build-main',
      'nested', 'drop', 'local', 'reopen', 'reopen-drop', 'cache-dir', 'cache', 'cache-keep',
    ]))
    expect(ctx.getProject).toHaveBeenCalledWith('branch-a', { rootFolder: 1 })
    expect(ctx.getDocument).toHaveBeenCalledWith('branch-a', 'root', -1)
    expect(ctx.getDocument).toHaveBeenCalledTimes(4)
    expect(ctx.getBlob).not.toHaveBeenCalled()
    expect(ctx.project).toEqual(before)
  })

  it('reads accepted local rule edits rather than a GitHub baseline or stale history snapshot', async ctx => {
    expect(await ctx.getHidden('branch-a')).toContain('aux')
    ctx.rules.root = '*.tex\n'
    const result = await ctx.getHidden('branch-a')
    expect(result).not.toContain('aux')
    expect(result).toContain('main')
  })

  it('reads a materialized binary/linked .gitignore by its local blob hash', async ctx => {
    ctx.project = { rootFolder: [folder('root', '', [doc('keep', 'main.tex'), doc('log', 'build.log')], [], [
      { _id: 'rules-file', name: '.gitignore', hash: 'pinned-blob', linkedFileData: { provider: 'github_submodule' } },
    ])] }
    expect(await ctx.getHidden('branch-b')).toEqual(['log', 'rules-file'])
    expect(ctx.getBlob).toHaveBeenCalledExactlyOnceWith('branch-b', 'pinned-blob')
    expect(ctx.getDocument).not.toHaveBeenCalled()
  })

  it('hides empty matching directories but does not hide unrelated dotfiles', async ctx => {
    ctx.project.rootFolder[0].folders = [folder('empty-build', 'build'), folder('empty-other', '.settings')]
    const result = await ctx.getHidden('branch-a')
    expect(result).toContain('empty-build')
    expect(result).not.toContain('empty-other')
    expect(result).not.toContain('dotfile')
  })

  it('does not read document contents if the tree has no ignore files', async ctx => {
    ctx.project = { rootFolder: [folder('root', '', [doc('ordinary', 'main.tex')])] }
    expect(await ctx.getHidden('standalone')).toEqual([])
    expect(ctx.getDocument).not.toHaveBeenCalled()
    expect(ctx.getBlob).not.toHaveBeenCalled()
  })

  it('returns a missing-project error instead of a fabricated empty policy', async ctx => {
    ctx.project = null
    await assert.rejects(ctx.getHidden('missing'), { name: 'NotFoundError' })
  })

  it('propagates unreadable rule errors rather than applying a partial filter', async ctx => {
    ctx.getDocument.mockRejectedValue(new Error('document unavailable'))
    await assert.rejects(ctx.getHidden('branch-a'), /document unavailable/)
  })

  it('uses the identical matcher entry point for Sync and visibility', async () => {
    const core = await import('../../../../app/src/Features/Project/GitIgnore.mjs')
    const sync = await import('../../../../modules/github-sync/app/src/GitIgnore.mjs')
    expect(sync.createGitIgnore).toBe(core.createGitIgnore)
  })
})
