import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import Path from 'node:path'
import { gitBlobHash } from '../../app/src/SnapshotFiles.mjs'

const snapshot = files => Object.fromEntries(Object.entries(files).map(([path, content]) => [path, { data: { content } }]))

describe('GitHub Sync with ignored local work', () => {
  beforeEach(async ctx => {
    ctx.directory = await fs.mkdtemp(Path.join(process.cwd(), '.submodule-sync-test-'))
    ctx.dependencies = {}
    ctx.linkedData = {}
    ctx.folders = []
    const treeEntries = files => Object.entries(files).map(([path, content]) => typeof content === 'object'
      ? { path, ...content } : { path, sha: gitBlobHash(content), type: 'blob', mode: '100644', size: Buffer.byteLength(content) })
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
      listBlobsAtCommit: vi.fn(async (_token, repo, commit) => {
        const files = repo === 'owner/paper' ? ctx.trees[commit] : ctx.dependencies[commit]
        if (!files) throw new Error('Owner cannot read dependency')
        return treeEntries(files)
      }),
      getBlobStream: vi.fn(async (_token, repo, commit, path) => Readable.from([Buffer.from((repo === 'owner/paper' ? ctx.trees[commit] : ctx.dependencies[commit])[path])])),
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
      deleteEntityWithPath: vi.fn(async (_id, path) => {
        const relative = path.slice(1)
        for (const entry of Object.keys(ctx.local)) {
          if (entry === relative || entry.startsWith(relative + '/')) {
            delete ctx.local[entry]
            delete ctx.linkedData[entry]
          }
        }
        ctx.version++
      }),
      upsertFileWithPath: vi.fn(async (_id, path, temporary, linkedFileData) => {
        ctx.local[path.slice(1)] = await fs.readFile(temporary, 'utf8')
        ctx.linkedData[path.slice(1)] = linkedFileData
        ctx.version++
      }),
    }
    ctx.mergeUpdate = vi.fn(async (_user, _id, path, stream) => {
      const chunks = []
      for await (const chunk of stream) chunks.push(Buffer.from(chunk))
      ctx.local[path.slice(1)] = Buffer.concat(chunks).toString('utf8')
      ctx.version++
    })
    vi.doMock('../../app/src/GitHubApiClient.mjs', () => ({ default: ctx.api }))
    vi.doMock('@overleaf/settings', () => ({ default: { path: { dumpFolder: ctx.directory }, maxEntitiesPerProject: 100, maxUploadSize: 1024 * 1024 } }))
    vi.doMock('../../app/src/HistoryManager.mjs', () => ({ default: ctx.history }))
    vi.doMock('../../app/src/SyncStateManager.mjs', () => ({ default: {
      getProjectState: vi.fn(async () => ({ ...ctx.state })), updateProjectState: ctx.updateState,
    } }))
    ctx.getUserToken = vi.fn(async user => user === 'owner' ? 'owner-token' : 'token')
    vi.doMock('../../app/src/TokenManager.mjs', () => ({ default: { getUserToken: ctx.getUserToken } }))
    vi.doMock('../../app/models/githubSyncProjectGroups.mjs', () => ({ GitHubSyncProjectGroups: { findById: () => ({ lean: async () => ({ rootProjectId: 'project' }) }) } }))
    vi.doMock('../../../../app/src/infrastructure/LockManager.mjs', () => ({ default: {
      withTimeout: () => ({ promises: { runWithLock: (_namespace, _id, run) => run() } }),
    } }))
    vi.doMock('../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({ default: { promises: { getProject: async () => ({ owner_ref: 'owner' }) } } }))
    vi.doMock('../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs', () => ({ default: { promises: ctx.updater } }))
    vi.doMock('../../../../app/src/Features/Editor/EditorRealTimeController.mjs', () => ({ default: { emitToRoom: vi.fn() } }))
    vi.doMock('../../../../app/src/Features/Editor/EditorController.mjs', () => ({ default: { promises: ctx.editor } }))
    vi.doMock('../../../../app/src/Features/Project/ProjectEntityHandler.mjs', () => ({ default: { promises: {
      getAllEntities: vi.fn(async () => ({ docs: [], folders: ctx.folders, files: Object.entries(ctx.linkedData).map(([path, linkedFileData]) => ({ path: '/' + path, file: { linkedFileData } })) })),
    } } }))
    vi.doMock('../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs', () => ({ default: { promises: { mergeUpdate: ctx.mergeUpdate } } }))
    ctx.sync = (await import('../../app/src/GitMerge.mjs')).doGitMerge
  })
  afterEach(async ctx => fs.rm(ctx.directory, { recursive: true, force: true }))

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
    const temporary = ctx.api.createBranch.mock.calls[0][2]
    expect(ctx.api.mergeBranch).toHaveBeenCalledWith('token', 'owner/paper', temporary, 'remote')
    expect(ctx.api.updateBranch).toHaveBeenCalledWith('token', 'owner/paper', 'main', 'merged')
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

  const firstSha = 'b'.repeat(40), secondSha = 'c'.repeat(40)
  const config = '[submodule "library"]\npath = vendor/lib\nurl = ../library.git\n'
  function existingSubmodule(ctx) {
    ctx.state.groupId = 'group'
    ctx.state.submodulePaths = ['vendor/lib']
    for (const files of [ctx.base, ctx.baseline, ctx.local, ctx.remote]) files['.gitmodules'] = config
    ctx.base['vendor/lib'] = ctx.remote['vendor/lib'] = { type: 'commit', mode: '160000', sha: firstSha }
    ctx.baseline['vendor/lib/lib.sty'] = ctx.local['vendor/lib/lib.sty'] = 'old library'
    ctx.dependencies[firstSha] = { 'lib.sty': 'old library' }
    ctx.linkedData['vendor/lib/lib.sty'] = { provider: 'github_submodule', repo: 'owner/library', commit: firstSha, path: 'lib.sty', submodulePath: 'vendor/lib' }
  }

  it('updates pinned linked files with owner access, including for a receive-only initiator', async ctx => {
    existingSubmodule(ctx)
    ctx.remote['vendor/lib'] = { type: 'commit', mode: '160000', sha: secondSha }
    ctx.dependencies[secondSha] = { 'lib.sty': 'new library', 'extra.tex': 'extra' }
    ctx.api.getBranchHead.mockResolvedValue('remote')
    ctx.api.getPushPermission.mockResolvedValue(false)
    ctx.local['main.tex'] = 'unpublished local edit'
    await ctx.sync('user', 'project', 'Receive')
    expect(ctx.getUserToken).toHaveBeenCalledWith('owner')
    expect(ctx.api.listBlobsAtCommit).toHaveBeenCalledWith('owner-token', 'owner/library', secondSha, true)
    expect(ctx.local['vendor/lib/lib.sty']).toBe('new library')
    expect(ctx.local['vendor/lib/extra.tex']).toBe('extra')
    expect(ctx.local['main.tex']).toBe('unpublished local edit')
    expect(ctx.linkedData['vendor/lib/lib.sty'].commit).toBe(secondSha)
    expect(ctx.api.createCommit).not.toHaveBeenCalled()
    expect(ctx.state.lastSyncCommit).toBe('remote')
  })

  it('publishes only parent files with the initiating user token, never flattened dependency sources', async ctx => {
    existingSubmodule(ctx)
    ctx.local['main.tex'] = 'new parent'
    await ctx.sync('user', 'project', 'Publish')
    expect(ctx.api.createTree.mock.calls[0][2]).toEqual([{ path: 'main.tex', sha: gitBlobHash('new parent') }])
    expect(ctx.api.createCommit.mock.calls[0][0]).toBe('token')
    expect(ctx.api.getCommitTree).toHaveBeenCalledWith('token', 'owner/paper', 'base')
    expect(ctx.api.updateBranch).toHaveBeenCalledWith('token', 'owner/paper', 'main', 'published')
    expect(ctx.editor.upsertFileWithPath).not.toHaveBeenCalled()
  })

  it('checks owner access even on no-op Sync and fails before writes if any dependency is inaccessible', async ctx => {
    existingSubmodule(ctx)
    delete ctx.dependencies[firstSha]
    await assert.rejects(ctx.sync('user', 'project', 'Sync'), /Owner cannot read/)
    expect(ctx.api.createCommit).not.toHaveBeenCalled()
    expect(ctx.mergeUpdate).not.toHaveBeenCalled()
    expect(ctx.editor.upsertFileWithPath).not.toHaveBeenCalled()
    expect(ctx.updateState).not.toHaveBeenCalled()
    expect(ctx.updater.resumeProjectWrites).toHaveBeenCalledOnce()
  })

  it('materializes a newly added submodule and removes its files when the gitlink is removed', async ctx => {
    ctx.state.groupId = 'group'
    ctx.remote['.gitmodules'] = config
    ctx.remote['vendor/lib'] = { type: 'commit', mode: '160000', sha: firstSha }
    ctx.dependencies[firstSha] = { 'lib.sty': 'library' }
    ctx.api.getBranchHead.mockResolvedValue('remote')
    await ctx.sync('user', 'project', 'Receive')
    expect(ctx.state.submodulePaths).toEqual(['vendor/lib'])
    expect(ctx.local['vendor/lib/lib.sty']).toBe('library')
    ctx.trees.withoutSubmodule = { ...ctx.base }
    ctx.api.getBranchHead.mockResolvedValue('withoutSubmodule')
    await ctx.sync('user', 'project', 'Receive again')
    expect(ctx.local['vendor/lib/lib.sty']).toBeUndefined()
    expect(ctx.state.submodulePaths).toEqual([])
    expect(ctx.api.createCommit).not.toHaveBeenCalled()
  })

  it('does not replace local files when a new submodule claims their directory', async ctx => {
    ctx.state.groupId = 'group'
    ctx.local['vendor/lib/local.tex'] = 'keep'
    ctx.remote['.gitmodules'] = config
    ctx.remote['vendor/lib'] = { type: 'commit', mode: '160000', sha: firstSha }
    ctx.dependencies[firstSha] = { 'lib.sty': 'library' }
    ctx.api.getBranchHead.mockResolvedValue('remote')
    await assert.rejects(ctx.sync('user', 'project', 'Receive'), /Move local files/)
    expect(ctx.local['vendor/lib/local.tex']).toBe('keep')
    expect(ctx.api.createCommit).not.toHaveBeenCalled()
    expect(ctx.editor.upsertFileWithPath).not.toHaveBeenCalled()
  })

  it('validates the temporary merge result before publishing the parent branch', async ctx => {
    existingSubmodule(ctx)
    ctx.local['main.tex'] = 'local edit'
    ctx.remote['remote.tex'] = 'remote addition'
    ctx.api.getBranchHead.mockResolvedValue('remote')
    ctx.trees.published = { ...ctx.base, 'main.tex': 'local edit' }
    ctx.trees.merged = { ...ctx.remote, 'main.tex': 'local edit', 'vendor/lib': { type: 'commit', mode: '160000', sha: secondSha } }
    // The prospective merged graph must also be readable by the owner.
    await assert.rejects(ctx.sync('user', 'project', 'Merge'), /Owner cannot read dependency/)
    expect(ctx.api.mergeBranch).toHaveBeenCalledOnce()
    expect(ctx.api.updateBranch).not.toHaveBeenCalled()
    expect(ctx.mergeUpdate).not.toHaveBeenCalled()
    expect(ctx.editor.upsertFileWithPath).not.toHaveBeenCalled()
    expect(ctx.state.lastSyncCommit).toBe('base')
  })

  it('handles dependency file-to-directory transitions before installing new files', async ctx => {
    existingSubmodule(ctx)
    ctx.remote['vendor/lib'] = { type: 'commit', mode: '160000', sha: secondSha }
    ctx.dependencies[secondSha] = { 'lib.sty/child.tex': 'nested' }
    ctx.api.getBranchHead.mockResolvedValue('remote')
    await ctx.sync('user', 'project', 'Receive')
    expect(ctx.local['vendor/lib/lib.sty']).toBeUndefined()
    expect(ctx.local['vendor/lib/lib.sty/child.tex']).toBe('nested')
    expect(ctx.editor.deleteEntityWithPath.mock.invocationCallOrder[0]).toBeLessThan(ctx.editor.upsertFileWithPath.mock.invocationCallOrder[0])
  })

  it('removes old dependency folders when a gitlink is replaced by a parent file', async ctx => {
    existingSubmodule(ctx)
    ctx.folders = [{ path: '/vendor/lib', folder: { _id: 'folder' } }]
    ctx.remote['vendor/lib'] = 'ordinary parent file'
    delete ctx.remote['.gitmodules']
    ctx.api.getBranchHead.mockResolvedValue('remote')
    await ctx.sync('user', 'project', 'Receive')
    expect(ctx.editor.deleteEntityWithPath).toHaveBeenCalledWith('project', '/vendor/lib', 'github', 'user')
    expect(ctx.local['vendor/lib']).toBe('ordinary parent file')
    expect(ctx.local['vendor/lib/lib.sty']).toBeUndefined()
    expect(ctx.state.submodulePaths).toEqual([])
  })

  it('clears linked-file identity even if a dependency becomes an ordinary file with identical bytes', async ctx => {
    existingSubmodule(ctx)
    delete ctx.remote['vendor/lib']
    delete ctx.remote['.gitmodules']
    ctx.remote['vendor/lib/lib.sty'] = 'old library'
    ctx.api.getBranchHead.mockResolvedValue('remote')
    await ctx.sync('user', 'project', 'Receive')
    expect(ctx.local['vendor/lib/lib.sty']).toBe('old library')
    expect(ctx.linkedData['vendor/lib/lib.sty']).toBeUndefined()
    expect(ctx.mergeUpdate).toHaveBeenCalledWith('user', 'project', '/vendor/lib/lib.sty', expect.anything(), 'github')
    expect(ctx.state.submodulePaths).toEqual([])
  })
})
