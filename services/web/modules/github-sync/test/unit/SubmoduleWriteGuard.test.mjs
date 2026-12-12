import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import assert from 'node:assert/strict'

const editorPath = '../../../../app/src/Features/Editor/EditorController.mjs'

describe('Read-only submodules through the editor entry points', () => {
  beforeEach(async ctx => {
    vi.stubEnv('GITHUB_SYNC_ENABLED', 'true')
    ctx.getState = vi.fn().mockResolvedValue({ submodulePaths: ['vendor/lib'] })
    ctx.getProject = vi.fn().mockResolvedValue({ readOnlyDependencyPaths: ['vendor/lib', 'vendor/empty'] })
    vi.doMock('../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({ default: { promises: { getProject: ctx.getProject } } }))
    ctx.assertBranchWritable = vi.fn().mockResolvedValue()
    vi.doMock('../../app/src/BranchWritePolicy.mjs', () => ({ assertBranchWritable: ctx.assertBranchWritable }))
    ctx.entities = {
      root: '/', vendor: '/vendor', dependency: '/vendor/lib',
      file: '/vendor/lib/lib.sty', ordinary: '/main.tex',
    }
    ctx.locate = vi.fn(async ({ element_id: id }) => ({
      path: { fileSystem: ctx.entities[id] },
      element: { name: ctx.entities[id].split('/').pop() },
    }))
    ctx.update = { deleteEntityWithPath: vi.fn((_p, _path, _source, _user, cb) => cb(null)) }
    vi.doMock('../../app/src/SyncStateManager.mjs', () => ({ default: { getProjectState: ctx.getState } }))
    vi.doMock('../../app/src/GitHubApiClient.mjs', () => ({ default: {} }))
    vi.doMock('../../../../app/src/Features/Project/ProjectLocator.mjs', () => ({ default: { promises: { findElement: ctx.locate } } }))
    vi.doMock('../../../../app/src/Features/Project/ProjectEntityUpdateHandler.mjs', () => ({ default: ctx.update }))
    vi.doMock('../../../../app/src/Features/Project/ProjectOptionsHandler.mjs', () => ({ default: {} }))
    vi.doMock('../../../../app/src/Features/Project/ProjectDetailsHandler.mjs', () => ({ default: {} }))
    vi.doMock('../../../../app/src/Features/Project/ProjectDeleter.mjs', () => ({ default: {} }))
    vi.doMock('../../../../app/src/Features/Editor/EditorRealTimeController.mjs', () => ({ default: { emitToRoom: vi.fn() } }))
    ctx.editor = (await import(editorPath)).default
    ctx.guard = await import('../../app/src/SubmoduleWriteGuard.mjs')
    ctx.internal = (await import('../../app/src/SubmoduleManager.mjs')).runSubmoduleWrites
  })
  afterEach(() => vi.unstubAllEnvs())

  const writes = [
    ['addDoc', ['dependency', 'new.tex', [], 'github', 'user']],
    ['addDocWithRanges', ['dependency', 'new.tex', [], {}, 'github', 'user']],
    ['addFile', ['dependency', 'new.tex', 'disk', null, 'github', 'user']],
    ['upsertDoc', ['dependency', 'new.tex', [], 'github', 'user']],
    ['upsertFile', ['dependency', 'new.tex', 'disk', null, 'github', 'user']],
    ['upsertDocWithPath', ['/vendor/lib/new.tex', [], 'github', 'user']],
    ['upsertFileWithPath', ['/vendor/lib/new.tex', 'disk', null, 'github', 'user']],
    ['addFolder', ['dependency', 'new', 'github', 'user']],
    ['mkdirp', ['/vendor/lib/new', 'user']],
    ['deleteEntity', ['file', 'file', 'github', 'user']],
    ['deleteEntityWithPath', ['/vendor/lib/lib.sty', 'github', 'user']],
    ['renameEntity', ['file', 'file', 'other.sty', 'user', 'github']],
    ['moveEntity', ['file', 'root', 'file', 'user', 'github']],
    ['appendToDoc', ['file', [], 'github', 'user']],
  ]
  it.each(writes)('rejects %s even with source=github', async (method, args) => {
    // Test the actual callback wrapper AND its promisified export.
    const editor = (await import(editorPath)).default
    await assert.rejects(editor.promises[method]('project', ...args), { status: 409 })
    await new Promise(resolve => editor[method]('project', ...args, error => {
      expect(error).toMatchObject({ status: 409 })
      resolve()
    }))
  })

  it('protects ancestor folders and move/rename destinations', async ctx => {
    for (const [method, args] of [
      ['deleteEntity', ['vendor', 'folder']],
      ['renameEntity', ['vendor', 'folder', 'elsewhere']],
      ['moveEntity', ['ordinary', 'dependency', 'doc']],
      ['renameEntity', ['ordinary', 'doc', 'vendor']],
    ]) await assert.rejects(ctx.guard.assertEditorWrite(method, ['project', ...args]), { status: 409 })
  })

  it('allows ordinary writes and mkdirp of an existing ancestor', async ctx => {
    await ctx.guard.assertEditorWrite('mkdirp', ['project', '/vendor'])
    await ctx.guard.assertEditorWrite('upsertDocWithPath', ['project', '/vendor/ordinary.tex'])
    await ctx.editor.promises.deleteEntityWithPath('project', '/main.tex', 'editor', 'user')
    expect(ctx.update.deleteEntityWithPath).toHaveBeenCalledOnce()
  })

  it('keeps the internal bypass operation-local', async ctx => {
    await ctx.internal(() => ctx.editor.promises.deleteEntityWithPath('project', '/vendor/lib/lib.sty', 'github', 'user'))
    await assert.rejects(ctx.editor.promises.deleteEntityWithPath('project', '/vendor/lib/lib.sty', 'github', 'user'), { status: 409 })
    expect(ctx.update.deleteEntityWithPath).toHaveBeenCalledOnce()
  })

  it('does not consult sync state when the feature is disabled', async ctx => {
    vi.stubEnv('GITHUB_SYNC_ENABLED', 'false')
    await ctx.editor.promises.deleteEntityWithPath('project', '/main.tex', 'editor', 'user')
    expect(ctx.getState).not.toHaveBeenCalled()
    expect(ctx.update.deleteEntityWithPath).toHaveBeenCalledOnce()
  })

  it('retains dependency guards after unlink or standalone restoration without consulting GitHub', async ctx => {
    ctx.getState.mockResolvedValue(null)
    for (const [method, args] of [
      ['upsertDocWithPath', ['/vendor/lib/new.tex']], ['deleteEntity', ['vendor', 'folder']],
      ['moveEntity', ['ordinary', 'dependency', 'doc']], ['mkdirp', ['/vendor/empty/new']],
    ]) await assert.rejects(ctx.guard.assertEditorWrite(method, ['project', ...args]), { status: 409 })
    expect(ctx.assertBranchWritable).not.toHaveBeenCalled()
    await ctx.guard.assertEditorWrite('upsertDocWithPath', ['project', '/main.tex'])
  })

  it('does not impose a retained dependency policy on ordinary standalone projects', async ctx => {
    ctx.getState.mockResolvedValue(null)
    ctx.getProject.mockResolvedValue({})
    await ctx.editor.promises.deleteEntityWithPath('project', '/main.tex', 'editor', 'user')
    expect(ctx.update.deleteEntityWithPath).toHaveBeenCalledOnce()
  })

  it('also blocks ordinary editor writes to a protected branch but allows internal receiving', async ctx => {
    ctx.assertBranchWritable.mockRejectedValue(Object.assign(new Error('protected'), { status: 403 }))
    await assert.rejects(ctx.editor.promises.deleteEntityWithPath('project', '/main.tex', 'github', 'user'), { status: 403 })
    expect(ctx.update.deleteEntityWithPath).not.toHaveBeenCalled()
    await ctx.internal(() => ctx.editor.promises.deleteEntityWithPath('project', '/main.tex', 'github', 'user'))
    expect(ctx.update.deleteEntityWithPath).toHaveBeenCalledOnce()
  })
})
