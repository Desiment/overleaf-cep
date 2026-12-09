import { beforeEach, describe, expect, it, vi } from 'vitest'
import assert from 'node:assert/strict'

describe('Legacy GitHub branch switch', () => {
  beforeEach(async ctx => {
    ctx.getProjectState = vi
      .fn()
      .mockResolvedValue({ groupId: 'group', defaultBranchName: 'main' })
    ctx.getProject = vi.fn()
    ctx.getUserToken = vi.fn()
    ctx.updateProjectState = vi.fn()
    vi.doMock('../../app/src/SyncStateManager.mjs', () => ({
      default: {
        getProjectState: ctx.getProjectState,
        updateProjectState: ctx.updateProjectState,
      },
    }))
    vi.doMock('../../app/src/GitHubApiClient.mjs', () => ({ default: {} }))
    vi.doMock('../../app/src/HistoryManager.mjs', () => ({ default: {} }))
    vi.doMock('../../app/src/TokenManager.mjs', () => ({
      default: { getUserToken: ctx.getUserToken },
    }))
    vi.doMock('../../../../app/src/infrastructure/mongodb.mjs', () => ({
      ObjectId: vi.fn(),
    }))
    vi.doMock('../../../../app/src/infrastructure/LockManager.mjs', () => ({
      default: {
        withTimeout: () => ({
          promises: { runWithLock: (_namespace, _id, run) => run() },
        }),
      },
    }))
    vi.doMock('../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({
      default: { promises: { getProject: ctx.getProject } },
    }))
    vi.doMock(
      '../../../../app/src/Features/Project/ProjectEntityHandler.mjs',
      () => ({ default: {} })
    )
    vi.doMock(
      '../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs',
      () => ({ default: {} })
    )
    vi.doMock(
      '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs',
      () => ({ default: {} })
    )
    ctx.switchBranch = (
      await import('../../app/src/GitMerge.mjs')
    ).switchProjectBranch
  })

  it('cannot replace the contents of a branch-local project with another branch', async ctx => {
    await assert.rejects(ctx.switchBranch('user', 'project', 'B'), {
      status: 409,
    })
    expect(ctx.getProject).not.toHaveBeenCalled()
    expect(ctx.getUserToken).not.toHaveBeenCalled()
    expect(ctx.updateProjectState).not.toHaveBeenCalled()
  })
})
