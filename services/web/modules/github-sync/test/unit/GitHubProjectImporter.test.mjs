import { beforeEach, describe, expect, it, vi } from 'vitest'
import assert from 'node:assert/strict'

describe('GitHubProjectImporter', () => {
  beforeEach(async ctx => {
    ctx.api = {
      listBlobsAtCommit: vi
        .fn()
        .mockResolvedValue([{ path: 'main.tex', sha: 'blob' }]),
      getRepoZipball: vi.fn().mockResolvedValue('archive-stream'),
    }
    ctx.createProject = vi
      .fn()
      .mockResolvedValue({ project: { _id: 'fresh-project' } })
    ctx.latestVersion = vi.fn().mockResolvedValue(7)
    ctx.pipeline = vi.fn().mockResolvedValue()
    ctx.fs = {
      createWriteStream: vi.fn().mockReturnValue('file-stream'),
      promises: { rm: vi.fn().mockResolvedValue(), writeFile: vi.fn().mockResolvedValue() },
    }
    ctx.resolve = vi.fn()
    ctx.getToken = vi.fn().mockResolvedValue('owner-token')
    ctx.writeFile = vi.fn().mockResolvedValue()
    vi.doMock('node:fs/promises', () => ({ default: ctx.fs.promises }))
    vi.doMock('../../app/src/SubmoduleTree.mjs', async importOriginal => ({
      ...await importOriginal(), resolveSubmoduleTree: ctx.resolve,
    }))
    vi.doMock('../../app/src/TokenManager.mjs', () => ({ default: { getUserToken: ctx.getToken } }))
    vi.doMock('../../../../app/src/Features/Editor/EditorController.mjs', () => ({
      default: { promises: { upsertFileWithPath: ctx.writeFile } },
    }))
    vi.doMock('node:fs', () => ({ default: ctx.fs }))
    vi.doMock('node:stream/promises', () => ({ pipeline: ctx.pipeline }))
    vi.doMock('@overleaf/settings', () => ({
      default: { path: { dumpFolder: '/unused-test-dump' } },
    }))
    vi.doMock('../../app/src/GitHubApiClient.mjs', () => ({
      default: ctx.api,
    }))
    vi.doMock('../../app/src/HistoryManager.mjs', () => ({
      default: { latestVersion: ctx.latestVersion },
    }))
    vi.doMock(
      '../../../../app/src/Features/Uploads/ProjectUploadManager.mjs',
      () => ({
        default: {
          promises: {
            createProjectFromZipArchiveWithName: ctx.createProject,
          },
        },
      })
    )
    ctx.importProject = (
      await import('../../app/src/GitHubProjectImporter.mjs')
    ).importProjectAtCommit
    ctx.options = {
      token: 'test-token',
      ownerId: 'owner',
      projectName: 'Paper',
      repoFullName: 'owner/paper',
      commit: 'fixed-commit',
    }
  })

  it('creates a new project from an exact commit and records its own history version', async ctx => {
    expect(await ctx.importProject(ctx.options)).toEqual({
      projectId: 'fresh-project',
      lastSyncVersion: 7,
    })
    expect(ctx.api.getRepoZipball).toHaveBeenCalledWith(
      'test-token',
      'owner/paper',
      'fixed-commit'
    )
    expect(ctx.createProject).toHaveBeenCalledWith(
      'owner',
      'Paper',
      expect.any(String),
      {}
    )
    expect(ctx.latestVersion).toHaveBeenCalledExactlyOnceWith('fresh-project')
    expect(ctx.fs.promises.rm).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      { force: true }
    )
  })

  it('marks additional projects as internal without copying IDs, history or access from the root', async ctx => {
    await ctx.importProject({
      ...ctx.options,
      rootProjectId: 'root-project',
    })
    expect(ctx.createProject).toHaveBeenCalledWith(
      'owner',
      'Paper',
      expect.any(String),
      { githubSyncRootProjectId: 'root-project' }
    )
  })

  it('rejects unsupported trees before creating any files or project', async ctx => {
    ctx.api.listBlobsAtCommit.mockRejectedValue(
      new Error('Submodules unsupported')
    )
    await assert.rejects(
      ctx.importProject(ctx.options),
      /Submodules unsupported/
    )
    expect(ctx.api.getRepoZipball).not.toHaveBeenCalled()
    expect(ctx.createProject).not.toHaveBeenCalled()
    expect(ctx.fs.createWriteStream).not.toHaveBeenCalled()
  })

  it('cleans up the temporary archive when project creation fails', async ctx => {
    ctx.createProject.mockRejectedValue(new Error('Import failed'))
    await assert.rejects(ctx.importProject(ctx.options), /Import failed/)
    expect(ctx.fs.promises.rm).toHaveBeenCalledTimes(1)
    expect(ctx.latestVersion).not.toHaveBeenCalled()
  })

  it('rejects inaccessible pinned dependencies with owner credentials before creating an archive or project', async ctx => {
    ctx.api.listBlobsAtCommit.mockResolvedValue([{ path: 'vendor/lib', type: 'commit', sha: 'b'.repeat(40) }])
    ctx.resolve.mockImplementation(async ({ tokenFor }) => {
      expect(await tokenFor('owner/lib', 'b'.repeat(40))).toBe('owner-token')
      throw new Error('Owner cannot read dependency')
    })
    await assert.rejects(ctx.importProject(ctx.options), /Owner cannot read dependency/)
    expect(ctx.getToken).toHaveBeenCalledExactlyOnceWith('owner')
    expect(ctx.api.getRepoZipball).not.toHaveBeenCalled()
    expect(ctx.fs.createWriteStream).not.toHaveBeenCalled()
    expect(ctx.createProject).not.toHaveBeenCalled()
    expect(ctx.latestVersion).not.toHaveBeenCalled()
  })

  it('materializes the prefetched linked files before recording the imported history version', async ctx => {
    const linkedFileData = { provider: 'github_submodule', repo: 'owner/lib', commit: 'b'.repeat(40), path: 'lib.sty', submodulePath: 'vendor/lib' }
    ctx.api.listBlobsAtCommit.mockResolvedValue([{ path: 'vendor/lib', type: 'commit', sha: 'b'.repeat(40) }])
    ctx.resolve.mockResolvedValue({ roots: ['vendor/lib'], modules: [
      { path: 'vendor/lib', repo: 'owner/lib', commit: 'b'.repeat(40), parentRepo: 'owner/paper' },
    ], files: new Map([
      ['vendor/lib/lib.sty', { content: Buffer.from('library'), linkedFileData }],
    ]) })
    const result = await ctx.importProject(ctx.options)
    expect(result).toEqual({ projectId: 'fresh-project', lastSyncVersion: 7, submodulePaths: ['vendor/lib'] })
    expect(ctx.writeFile).toHaveBeenCalledWith('fresh-project', '/vendor/lib/lib.sty', expect.any(String), linkedFileData, 'github', 'owner')
    expect(ctx.createProject.mock.calls[0][3]).toEqual({
      readOnlyDependencyPaths: ['vendor/lib'],
      readOnlyDependencies: [{ path: 'vendor/lib', repo: 'owner/lib', commit: 'b'.repeat(40), parentRepo: 'owner/paper' }],
    })
    expect(ctx.resolve.mock.invocationCallOrder[0]).toBeLessThan(ctx.createProject.mock.invocationCallOrder[0])
    expect(ctx.writeFile.mock.invocationCallOrder[0]).toBeLessThan(ctx.latestVersion.mock.invocationCallOrder[0])
  })
})
