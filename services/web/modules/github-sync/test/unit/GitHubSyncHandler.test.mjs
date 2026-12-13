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
      createRepo: vi.fn().mockResolvedValue(ctx.repository),
      createTree: vi.fn().mockResolvedValue('tree'),
      createCommit: vi.fn().mockResolvedValue('export-commit'),
      updateBranch: vi.fn().mockResolvedValue(),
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
})
