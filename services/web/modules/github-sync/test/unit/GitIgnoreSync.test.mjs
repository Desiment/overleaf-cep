import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import assert from 'node:assert/strict'
import { gitBlobHash } from '../../app/src/SnapshotFiles.mjs'

const snapshot = files => Object.fromEntries(Object.entries(files).map(([path, content]) => [path, { data: { content } }]))

describe('GitHub Sync with ignored local work', () => {
  beforeEach(async ctx => {
    ctx.state = {
      projectId: 'project', repoFullName: 'owner/paper', defaultBranchName: 'main',
      mergeStatus: 'clean', lastSyncCommit: 'base', lastSyncVersion: 1,
    }
    ctx.version = 2
    ctx.base = { '.gitignore': '*.aux', 'main.tex': 'old', 'delete.tex': 'delete' }
    ctx.baseline = { ...ctx.base }
    ctx.local = { ...ctx.base, 'private.aux': 'private' }
    ctx.remote = { ...ctx.base }
    ctx.trees = { base: ctx.base, remote: ctx.remote }
    ctx.api = {
      getBranchHead: vi.fn().mockResolvedValue('base'),
      getPushPermission: vi.fn().mockResolvedValue(true),
      listBlobsAtCommit: vi.fn(async (_token, _repo, commit) => Object.entries(ctx.trees[commit]).map(([path, content]) => ({ path, sha: gitBlobHash(content) }))),
      getBlobStream: vi.fn(async (_token, _repo, commit, path) => Readable.from([Buffer.from(ctx.trees[commit][path])])),
      compareCommits: vi.fn().mockResolvedValue([]),
      uploadBlob: vi.fn(async (_token, _repo, content) => gitBlobHash(Buffer.from(content, 'base64'))),
      getCommitTree: vi.fn().mockResolvedValue('old-tree'),
      createTree: vi.fn().mockResolvedValue('tree'),
      createCommit: vi.fn().mockResolvedValue('published'),
      updateBranch: vi.fn().mockResolvedValue(),
      createBranch: vi.fn(), mergeBranch: vi.fn().mockResolvedValue('merged'), deleteBranch: vi.fn(),
      maxConcurrency: 3,
    }
    ctx.updateState = vi.fn(async (_id, changes) => Object.assign(ctx.state, changes))
    ctx.history = {
      latestVersion: vi.fn(async () => ctx.version),
      getProjectSnapshot: vi.fn(async (_id, version) => snapshot(version === 1 ? ctx.baseline : ctx.local)),
    }
    ctx.updater = { pauseProjectWrites: vi.fn(), resumeProjectWrites: vi.fn(), flushProjectToMongo: vi.fn() }
    ctx.editor = {
      deleteEntityWithPath: vi.fn(async (_id, path) => { delete ctx.local[path.slice(1)]; ctx.version++ }),
    }
    ctx.mergeUpdate = vi.fn(async (_user, _id, path, stream) => {
      const chunks = []
      for await (const chunk of stream) chunks.push(Buffer.from(chunk))
      ctx.local[path.slice(1)] = Buffer.concat(chunks).toString('utf8')
      ctx.version++
    })
    vi.doMock('../../app/src/GitHubApiClient.mjs', () => ({ default: ctx.api }))
    vi.doMock('../../app/src/HistoryManager.mjs', () => ({ default: ctx.history }))
    vi.doMock('../../app/src/SyncStateManager.mjs', () => ({ default: {
      getProjectState: vi.fn(async () => ({ ...ctx.state })), updateProjectState: ctx.updateState,
    } }))
    vi.doMock('../../app/src/TokenManager.mjs', () => ({ default: { getUserToken: vi.fn().mockResolvedValue('token') } }))
    vi.doMock('../../../../app/src/infrastructure/LockManager.mjs', () => ({ default: {
      withTimeout: () => ({ promises: { runWithLock: (_namespace, _id, run) => run() } }),
    } }))
    vi.doMock('../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({ default: {} }))
    vi.doMock('../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs', () => ({ default: { promises: ctx.updater } }))
    vi.doMock('../../../../app/src/Features/Editor/EditorRealTimeController.mjs', () => ({ default: { emitToRoom: vi.fn() } }))
    vi.doMock('../../../../app/src/Features/Editor/EditorController.mjs', () => ({ default: { promises: ctx.editor } }))
    vi.doMock('../../../../app/src/Features/Project/ProjectEntityHandler.mjs', () => ({ default: { promises: {
      getAllEntities: vi.fn().mockResolvedValue({ docs: [], files: [] }),
    } } }))
    vi.doMock('../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs', () => ({ default: { promises: { mergeUpdate: ctx.mergeUpdate } } }))
    ctx.sync = (await import('../../app/src/GitMerge.mjs')).doGitMerge
  })

  it('does not commit or change the editor for ignored-only edits', async ctx => {
    await ctx.sync('user', 'project', 'Sync')
    expect(ctx.api.createCommit).not.toHaveBeenCalled()
    expect(ctx.mergeUpdate).not.toHaveBeenCalled()
    expect(ctx.editor.deleteEntityWithPath).not.toHaveBeenCalled()
    expect(ctx.local['private.aux']).toBe('private')
    expect(ctx.state.unimportedPaths).toEqual([])
    expect(ctx.updater.resumeProjectWrites).toHaveBeenCalledOnce()
  })

  it('publishes tracked ignored files and genuine deletions, but not ignored additions', async ctx => {
    ctx.base['tracked.aux'] = 'old'
    ctx.baseline['tracked.aux'] = 'old'
    ctx.local['tracked.aux'] = 'new'
    delete ctx.local['delete.tex']
    await ctx.sync('user', 'project', 'Sync')
    expect(ctx.api.createTree.mock.calls[0][2]).toEqual([
      { path: 'delete.tex', sha: null }, { path: 'tracked.aux', sha: gitBlobHash('new') },
    ])
    expect(ctx.api.updateBranch).toHaveBeenCalledWith('token', 'owner/paper', 'main', 'published')
    expect(ctx.mergeUpdate).not.toHaveBeenCalled()
  })

  it('does not delete previously omitted remote files or publish content ignored by an omitted .gitignore', async ctx => {
    delete ctx.baseline['.gitignore']
    delete ctx.local['.gitignore']
    ctx.base['.hidden'] = 'keep'
    ctx.local['main.tex'] = 'new'
    await ctx.sync('user', 'project', 'Sync')
    expect(ctx.api.createTree.mock.calls[0][2]).toEqual([{ path: 'main.tex', sha: gitBlobHash('new') }])
    expect(ctx.state.unimportedPaths).toEqual(['.gitignore', '.hidden'])
    ctx.trees.published = { ...ctx.base, 'main.tex': 'new' }
    ctx.api.getBranchHead.mockResolvedValue('published')
    await ctx.sync('user', 'project', 'Sync again')
    expect(ctx.api.createTree).toHaveBeenCalledOnce()
    expect(ctx.state.unimportedPaths).toEqual(['.gitignore', '.hidden'])
  })

  it('retains ignored work through a two-way merge and removes the successful temporary branch', async ctx => {
    ctx.api.getBranchHead.mockResolvedValue('remote')
    ctx.local['new.tex'] = 'local addition'
    ctx.remote['main.tex'] = 'remote edit'
    ctx.trees.published = { ...ctx.base, 'new.tex': 'local addition' }
    ctx.trees.merged = { ...ctx.remote, 'new.tex': 'local addition' }
    await ctx.sync('user', 'project', 'Merge')
    expect(ctx.local).toEqual({ ...ctx.trees.merged, 'private.aux': 'private' })
    expect(ctx.api.createTree.mock.calls[0][2]).toEqual([{ path: 'new.tex', sha: gitBlobHash('local addition') }])
    expect(ctx.api.createBranch).toHaveBeenCalledOnce()
    expect(ctx.api.deleteBranch).toHaveBeenCalledOnce()
    expect(ctx.state.lastSyncCommit).toBe('merged')
  })

  it('keeps the temporary branch and all local files when the merge conflicts', async ctx => {
    const { GitConflictError } = await import('../../app/src/GitSyncErrors.mjs')
    ctx.api.getBranchHead.mockResolvedValue('remote')
    ctx.local['main.tex'] = 'local edit'
    ctx.remote['main.tex'] = 'remote edit'
    ctx.api.mergeBranch.mockRejectedValue(new GitConflictError())
    const before = { ...ctx.local }
    const result = await ctx.sync('user', 'project', 'Merge')
    expect(result.mergeStatus).toBe('conflict')
    expect(ctx.api.createBranch).toHaveBeenCalledOnce()
    expect(ctx.api.deleteBranch).not.toHaveBeenCalled()
    expect(ctx.mergeUpdate).not.toHaveBeenCalled()
    expect(ctx.local).toEqual(before)
  })

  it('retains ignored local files while applying remote edits and tracked deletions', async ctx => {
    ctx.api.getBranchHead.mockResolvedValue('remote')
    ctx.remote['main.tex'] = 'remote'
    delete ctx.remote['delete.tex']
    await ctx.sync('user', 'project', 'Sync')
    expect(ctx.local).toEqual({ '.gitignore': '*.aux', 'main.tex': 'remote', 'private.aux': 'private' })
    expect(ctx.api.createCommit).not.toHaveBeenCalled()
    expect(ctx.editor.deleteEntityWithPath).toHaveBeenCalledExactlyOnceWith('project', '/delete.tex', 'github', 'user')
  })

  it('keeps ignored work and an unpublished deletion through receive-only, then publishes only the deletion', async ctx => {
    ctx.api.getBranchHead.mockResolvedValue('remote')
    ctx.api.getPushPermission.mockResolvedValue(false)
    ctx.remote['main.tex'] = 'remote'
    delete ctx.local['delete.tex']
    await ctx.sync('user', 'project', 'Receive')
    expect(ctx.local).toEqual({ '.gitignore': '*.aux', 'main.tex': 'remote', 'private.aux': 'private' })
    expect(ctx.state.lastSyncCommit).toBe('remote')
    expect(ctx.api.createCommit).not.toHaveBeenCalled()
    expect(ctx.state.unimportedPaths).toEqual([])

    ctx.api.getPushPermission.mockResolvedValue(true)
    await ctx.sync('user', 'project', 'Publish')
    expect(ctx.api.createTree.mock.calls[0][2]).toEqual([{ path: 'delete.tex', sha: null }])
    expect(ctx.local['private.aux']).toBe('private')
  })

  it('stops before publication or editor changes when GitHub would overwrite ignored work', async ctx => {
    ctx.api.getBranchHead.mockResolvedValue('remote')
    ctx.remote['private.aux'] = 'different'
    ctx.local['main.tex'] = 'publish'
    await assert.rejects(ctx.sync('user', 'project', 'Sync'), { status: 409 })
    expect(ctx.api.createCommit).not.toHaveBeenCalled()
    expect(ctx.mergeUpdate).not.toHaveBeenCalled()
    expect(ctx.editor.deleteEntityWithPath).not.toHaveBeenCalled()
    expect(ctx.state.lastSyncCommit).toBe('base')
    expect(ctx.updater.resumeProjectWrites).toHaveBeenCalledOnce()
  })

  it('cannot bypass ignore policy through legacy rewritten-history publication', async ctx => {
    ctx.state.mergeStatus = 'diverged'
    await assert.rejects(ctx.sync('user', 'project', 'Sync'), { status: 409 })
    expect(ctx.api.createCommit).not.toHaveBeenCalled()
    expect(ctx.mergeUpdate).not.toHaveBeenCalled()
  })
})
