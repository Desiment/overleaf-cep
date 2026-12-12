import { beforeEach, describe, expect, it, vi } from 'vitest'
import assert from 'node:assert/strict'

describe('GitHubSyncHandler grouped imports and exports', () => {
  beforeEach(async ctx => {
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
