import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import Path from 'node:path'
import { gitBlobHash } from '../../app/src/SnapshotFiles.mjs'

describe('GitHubSyncHandler grouped imports and exports', () => {
  beforeEach(async ctx => {
    ctx.directory = await fs.mkdtemp(Path.join(process.cwd(), '.export-handler-test-'))
    vi.doMock('@overleaf/settings', () => ({ default: {
      path: { dumpFolder: ctx.directory }, maxEntitiesPerProject: 100, maxUploadSize: 1024 * 1024,
    } }))
    ctx.repository = {
      id: 42,
      full_name: 'owner/paper',
      default_branch: 'main',
    }
    ctx.api = {
      getRepository: vi.fn().mockResolvedValue(ctx.repository),
      getBranchHead: vi.fn().mockResolvedValue('import-commit'),
      getBranch: vi.fn().mockResolvedValue({ commit: { sha: 'import-commit' }, protected: false }),
      createRepo: vi.fn().mockResolvedValue(ctx.repository),
      createTree: vi.fn().mockResolvedValue('tree'),
      createCommit: vi.fn().mockResolvedValue('export-commit'),
      updateBranch: vi.fn().mockResolvedValue(),
      uploadBlob: vi.fn().mockResolvedValue('blob'),
      listBlobsAtCommit: vi.fn().mockResolvedValue([]),
      listNewCommitsWithStatus: vi.fn().mockResolvedValue({ commits: [] }),
      maxConcurrency: 5,
    }
    ctx.createGroup = vi.fn().mockResolvedValue({ _id: 'group' })
    ctx.getProjectState = vi.fn().mockResolvedValue(null)
    ctx.importProjectAtCommit = vi
      .fn()
      .mockResolvedValue({ projectId: 'project', lastSyncVersion: 7 })
    ctx.getUserToken = vi.fn().mockResolvedValue('test-token')
    ctx.history = {
      latestVersion: vi.fn().mockResolvedValue(9),
      getPathsAtVersion: vi.fn().mockResolvedValue({ paths: [] }),
      getProjectSnapshot: vi.fn().mockResolvedValue({}),
      getProjectFileBuffer: vi.fn(),
    }
    ctx.flushProjectToMongo = vi.fn().mockResolvedValue()
    ctx.getProject = vi.fn().mockResolvedValue({ owner_ref: 'user' })
    ctx.mergeUpdate = vi.fn()
    vi.doMock('../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs', () => ({
      default: { promises: { mergeUpdate: ctx.mergeUpdate } },
    }))

    vi.doMock('../../app/src/GitHubApiClient.mjs', () => ({
      default: ctx.api,
    }))
    vi.doMock('../../app/src/BranchProjectManager.mjs', () => ({
      default: { createGroup: ctx.createGroup },
    }))
    vi.doMock('../../app/src/GitHubProjectImporter.mjs', () => ({
      importProjectAtCommit: ctx.importProjectAtCommit,
    }))
    vi.doMock('../../app/src/TokenManager.mjs', () => ({
      default: { getUserToken: ctx.getUserToken },
    }))
    vi.doMock('../../app/src/SyncStateManager.mjs', () => ({
      default: { getProjectState: ctx.getProjectState },
    }))
    vi.doMock('../../app/models/githubSyncProjectStates.mjs', () => ({
      GitHubSyncProjectStates: { countDocuments: vi.fn().mockResolvedValue(1) },
    }))
    vi.doMock('../../app/src/HistoryManager.mjs', () => ({
      default: ctx.history,
    }))
    vi.doMock('../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({
      default: { promises: { getProject: ctx.getProject } },
    }))
    vi.doMock('../../../../app/src/Features/User/UserGetter.mjs', () => ({
      default: {},
    }))
    vi.doMock(
      '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs',
      () => ({
        default: {
          promises: { flushProjectToMongo: ctx.flushProjectToMongo },
        },
      })
    )
    ctx.handler = (await import('../../app/src/GitHubSyncHandler.mjs')).default
  })
  afterEach(async ctx => fs.rm(ctx.directory, { recursive: true, force: true }))

  it.for([
    ['MissingTokenError', 'token_missing'],
    ['TokenDecryptionError', 'token_decryption_failed'],
    ['InvalidTokenError', 'token_rejected'],
  ])('keeps Link available for %s and logs only a safe reason', async ([name, reason], ctx) => {
    const errors = await import('../../app/src/GitSyncErrors.mjs')
    ctx.getUserToken.mockRejectedValue(new errors[name]('sensitive-token-details'))
    expect(await ctx.handler.getGitConnState('user')).toBe(false)
    expect(ctx.logger.info).toHaveBeenCalledWith(
      { userId: 'user', reason }, 'GitHub account is not connected'
    )
    expect(JSON.stringify(ctx.logger.info.mock.calls)).not.toContain('sensitive-token-details')
  })

  it('creates a shared repository connection for a new import', async ctx => {
    expect(
      await ctx.handler.importRepo('user', 'Paper', 'old-owner/paper', 'draft')
    ).toBe('project')
    expect(ctx.getUserToken).toHaveBeenCalledWith('user')
    expect(ctx.api.getBranchHead).toHaveBeenCalledWith(
      'test-token',
      'owner/paper',
      'draft'
    )
    expect(ctx.importProjectAtCommit).toHaveBeenCalledWith({
      token: 'test-token',
      ownerId: 'user',
      projectName: 'Paper',
      repoFullName: 'owner/paper',
      commit: 'import-commit',
    })
    expect(ctx.createGroup).toHaveBeenCalledWith(
      'project',
      ctx.repository,
      'draft',
      {
        lastSyncCommit: 'import-commit',
        lastSyncVersion: 7,
      },
      'user'
    )
  })

  it('still displays rewritten history when local-change diagnostics cannot read the old Git baseline', async ctx => {
    const { NotFoundError } = await import('../../app/src/GitSyncErrors.mjs')
    ctx.getProjectState.mockResolvedValue({ repoFullName: 'owner/paper', defaultBranchName: 'main', lastSyncCommit: 'gone', lastSyncVersion: 1 })
    ctx.api.listNewCommitsWithStatus.mockRejectedValue(new NotFoundError())
    ctx.api.listBlobsAtCommit.mockRejectedValue(new NotFoundError())
    expect(await ctx.handler.getMergeOverview('user', 'project')).toMatchObject({ mergeStatus: 'diverged', diverged: true, isProjectUpdated: null })
    expect(ctx.api.createCommit).not.toHaveBeenCalled()
    expect(ctx.flushProjectToMongo).not.toHaveBeenCalled()
  })

  it('does not report success when the branch state could not be saved', async ctx => {
    ctx.createGroup.mockRejectedValue(new Error('State write failed'))
    await assert.rejects(
      ctx.handler.importRepo('user', 'Paper', 'owner/paper', 'main'),
      /State write failed/
    )
  })

  it('keeps the existing project ID when exporting and links its initial branch', async ctx => {
    await ctx.handler.exportProject('user', 'existing-project', {
      name: 'paper',
    })
    expect(ctx.flushProjectToMongo).toHaveBeenCalledWith('existing-project')
    expect(ctx.importProjectAtCommit).not.toHaveBeenCalled()
    expect(ctx.createGroup).toHaveBeenCalledWith(
      'existing-project',
      ctx.repository,
      'main',
      {
        lastSyncCommit: 'export-commit',
        lastSyncVersion: 9,
      },
      'user'
    )
  })

  it('does not overwrite an existing connection on export', async ctx => {
    ctx.getProjectState.mockResolvedValue({ groupId: 'existing-group' })
    await assert.rejects(
      ctx.handler.exportProject('user', 'project', { name: 'paper' }),
      /already linked/
    )
    expect(ctx.api.createRepo).not.toHaveBeenCalled()
    expect(ctx.createGroup).not.toHaveBeenCalled()
  })

  it('does not flatten copied dependency files into a new GitHub repository', async ctx => {
    ctx.getProject.mockResolvedValue({ owner_ref: 'user', rootFolder: [{ folders: [{
      fileRefs: [{ linkedFileData: { provider: 'github_submodule' } }],
    }] }] })
    await assert.rejects(ctx.handler.exportProject('user', 'copy', { name: 'paper' }), { status: 409 })
    expect(ctx.getUserToken).not.toHaveBeenCalled()
    expect(ctx.api.createRepo).not.toHaveBeenCalled()
    expect(ctx.api.uploadBlob).not.toHaveBeenCalled()
  })

  it('does not publish retained dependency roots as ordinary files after unlink, even when empty', async ctx => {
    ctx.getProject.mockResolvedValue({ owner_ref: 'user', rootFolder: [], readOnlyDependencyPaths: ['vendor/empty'] })
    await assert.rejects(ctx.handler.exportProject('user', 'standalone', { name: 'paper' }), { status: 409 })
    expect(ctx.getUserToken).not.toHaveBeenCalled()
    expect(ctx.api.createRepo).not.toHaveBeenCalled()
  })

  describe('exporting a dependency-aware copy or unlinked project', () => {
    beforeEach(ctx => {
      ctx.dependency = { path: 'vendor/lib', repo: 'original/lib', commit: 'a'.repeat(40), parentRepo: 'original/paper' }
      ctx.getProject.mockResolvedValue({ owner_ref: 'user', rootFolder: [],
        readOnlyDependencyPaths: ['vendor/lib'], readOnlyDependencies: [ctx.dependency],
      })
      ctx.files = {
        '.gitmodules': '[submodule "lib"]\npath = vendor/lib\nurl = ../lib.git\n',
        '.gitignore': 'vendor/\n.gitmodules\n*.aux\n',
        'main.tex': 'unpublished copy edits', 'local.aux': 'ignored local work',
        'vendor/lib/private.sty': 'private dependency content',
        'vendor/lib/.gitignore': '*',
      }
      ctx.history.getPathsAtVersion.mockImplementation(async () => ({ paths: Object.keys(ctx.files) }))
      ctx.history.getProjectFileBuffer.mockImplementation(async (_project, _version, path) => Buffer.from(ctx.files[path]).toString('base64'))
      ctx.api.uploadBlob.mockImplementation(async (_token, _repo, content) => gitBlobHash(Buffer.from(content, 'base64')))
      ctx.mergeUpdate.mockImplementation(async (_user, _project, path, stream) => {
        const chunks = []
        for await (const chunk of stream) chunks.push(Buffer.from(chunk))
        ctx.files[path.slice(1)] = Buffer.concat(chunks).toString()
        ctx.history.latestVersion.mockResolvedValue(10)
      })
    })

    it('publishes gitlinks and .gitmodules, never dependency bytes, despite ignore rules', async ctx => {
      await ctx.handler.exportProject('user', 'copy', { name: 'paper' })
      const entries = ctx.api.createTree.mock.calls[0][2]
      expect(entries.map(entry => entry.path)).toEqual(['.gitmodules', '.gitignore', 'main.tex', 'vendor/lib'])
      expect(entries.at(-1)).toEqual({ path: 'vendor/lib', sha: ctx.dependency.commit, type: 'commit', mode: '160000' })
      expect(ctx.api.uploadBlob).toHaveBeenCalledTimes(3)
      expect(ctx.history.getProjectFileBuffer.mock.calls.every(args => !args[2].startsWith('vendor/'))).toBe(true)
      expect(ctx.getUserToken).toHaveBeenCalledExactlyOnceWith('user')
      expect(ctx.api.listBlobsAtCommit).toHaveBeenCalledExactlyOnceWith('test-token', 'original/lib', ctx.dependency.commit, true)
      expect(ctx.api.listBlobsAtCommit.mock.invocationCallOrder[0]).toBeLessThan(ctx.api.createRepo.mock.invocationCallOrder[0])
      expect(ctx.api.uploadBlob.mock.calls.every(args => args[0] === 'test-token')).toBe(true)
    })

    it('normalizes only the copy configuration via editor operations and records the resulting baseline', async ctx => {
      await ctx.handler.exportProject('user', 'copy', { name: 'paper' })
      expect(ctx.mergeUpdate).toHaveBeenCalledExactlyOnceWith('user', 'copy', '/.gitmodules', expect.anything(), 'github')
      expect(ctx.files['.gitmodules']).toContain('https://github.com/original/lib.git')
      expect(ctx.files['main.tex']).toBe('unpublished copy edits')
      expect(ctx.createGroup).toHaveBeenCalledWith('copy', ctx.repository, 'main', {
        lastSyncCommit: 'export-commit', lastSyncVersion: 10, submodulePaths: ['vendor/lib'],
      }, 'user')
    })

    it('can export an empty dependency without any materialized leaf files', async ctx => {
      delete ctx.files['vendor/lib/private.sty']
      delete ctx.files['vendor/lib/.gitignore']
      ctx.files['.gitmodules'] = ctx.files['.gitmodules'].replace('../lib.git', 'https://github.com/original/lib.git')
      await ctx.handler.exportProject('user', 'copy', { name: 'paper' })
      expect(ctx.api.createTree.mock.calls[0][2].at(-1)).toMatchObject({ type: 'commit', sha: ctx.dependency.commit })
      expect(ctx.mergeUpdate).not.toHaveBeenCalled()
    })

    it('leaves a clean first-Sync comparison after URL normalization, with ignored work still local', async ctx => {
      await ctx.handler.exportProject('user', 'copy', { name: 'paper' })
      const { buildFilePolicy } = await import('../../app/src/SyncFilePolicy.mjs')
      const base = Object.fromEntries(ctx.api.createTree.mock.calls[0][2].map(entry => [
        entry.path, entry.type === 'commit' ? `gitlink:${entry.sha}` : entry.sha,
      ]))
      const snapshot = Object.fromEntries(Object.entries(ctx.files).map(([path, content]) => [path, { data: { content } }]))
      const policy = await buildFilePolicy({ snapshot, baseline: snapshot, base,
        submodulePaths: ['vendor/lib'], readLocal: path => Buffer.from(ctx.files[path]),
      })
      expect(policy.hashes).toEqual(base)
      expect(policy.preserved).toEqual({ 'local.aux': gitBlobHash('ignored local work') })
    })

    it('does not publish if the normal editor update of .gitmodules fails', async ctx => {
      ctx.mergeUpdate.mockRejectedValue(new Error('editor update failed'))
      await assert.rejects(ctx.handler.exportProject('user', 'copy', { name: 'paper' }), /editor update failed/)
      expect(ctx.api.createRepo).not.toHaveBeenCalled()
      expect(ctx.createGroup).not.toHaveBeenCalled()
    })

    it('does not create a repository or edit the copy if a pinned dependency is inaccessible', async ctx => {
      ctx.api.listBlobsAtCommit.mockRejectedValue(new Error('Owner cannot read dependency'))
      await assert.rejects(ctx.handler.exportProject('user', 'copy', { name: 'paper' }), /Owner cannot read/)
      expect(ctx.api.createRepo).not.toHaveBeenCalled()
      expect(ctx.api.uploadBlob).not.toHaveBeenCalled()
      expect(ctx.mergeUpdate).not.toHaveBeenCalled()
      expect(ctx.createGroup).not.toHaveBeenCalled()
    })

    it('rejects a missing .gitmodules before repository creation', async ctx => {
      delete ctx.files['.gitmodules']
      await assert.rejects(ctx.handler.exportProject('user', 'copy', { name: 'paper' }), { status: 409 })
      expect(ctx.api.createRepo).not.toHaveBeenCalled()
    })

    it('rejects non-owners before reading dependencies or publishing', async ctx => {
      await assert.rejects(ctx.handler.exportProject('collaborator', 'copy', { name: 'paper' }), { status: 403 })
      expect(ctx.getUserToken).not.toHaveBeenCalled()
      expect(ctx.api.createRepo).not.toHaveBeenCalled()
    })
  })

  it('passes dependency roots from import into branch-local sync state', async ctx => {
    ctx.importProjectAtCommit.mockResolvedValue({ projectId: 'project', lastSyncVersion: 7, submodulePaths: ['vendor/lib'] })
    await ctx.handler.importRepo('user', 'Paper', 'owner/paper', 'main')
    expect(ctx.createGroup).toHaveBeenCalledWith('project', ctx.repository, 'main', {
      lastSyncCommit: 'import-commit', lastSyncVersion: 7, submodulePaths: ['vendor/lib'],
    }, 'user')
  })

  it('filters initial publication with root and nested ignore rules', async ctx => {
    const files = {
      '.gitignore': '*.aux', 'main.tex': 'main', 'main.aux': 'ignored',
      'chapters/.gitignore': '!keep.aux', 'chapters/keep.aux': 'keep',
      'chapters/other.aux': 'ignored',
    }
    ctx.history.getPathsAtVersion.mockResolvedValue({ paths: Object.keys(files) })
    ctx.history.getProjectFileBuffer.mockImplementation(async (_project, _version, path) => Buffer.from(files[path]).toString('base64'))
    await ctx.handler.exportProject('user', 'project', { name: 'paper' })
    expect(ctx.api.createTree.mock.calls[0][2].map(entry => entry.path)).toEqual([
      '.gitignore', 'main.tex', 'chapters/.gitignore', 'chapters/keep.aux',
    ])
    expect(ctx.api.uploadBlob).toHaveBeenCalledTimes(4)
  })

  it('does not show ignored additions or old import omissions as pending publication', async ctx => {
    const { gitBlobHash } = await import('../../app/src/SnapshotFiles.mjs')
    ctx.getProjectState.mockResolvedValue({
      repoFullName: 'owner/paper', defaultBranchName: 'main',
      lastSyncCommit: 'base', lastSyncVersion: 7, mergeStatus: 'clean',
    })
    const entries = { '.gitignore': { data: { content: '*.aux' } } }
    ctx.history.getProjectSnapshot.mockImplementation(async (_project, version) => version === 7 ? entries : {
      ...entries, 'local.aux': { data: { content: 'private' } },
    })
    ctx.api.listBlobsAtCommit.mockResolvedValue([
      { path: '.gitignore', sha: gitBlobHash('*.aux') },
      { path: '.hidden', sha: 'omitted' },
    ])
    expect(await ctx.handler.getMergeOverview('user', 'project')).toMatchObject({ commits: [], isProjectUpdated: false, mergeStatus: 'clean', deleted: false, protected: false })
  })
})
