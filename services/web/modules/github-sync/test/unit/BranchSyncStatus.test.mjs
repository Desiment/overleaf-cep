import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import assert from 'node:assert/strict'
let NotFoundError

describe('Branch status and protection', () => {
  beforeEach(async ctx => {
    ;({ NotFoundError } = await import('../../app/src/GitSyncErrors.mjs'))
    vi.stubEnv('GITHUB_SYNC_ENABLED', 'true')
    ctx.state = { projectId: 'project', repoFullName: 'owner/paper', defaultBranchName: 'main', lastSyncCommit: 'base', mergeStatus: 'clean' }
    ctx.api = {
      getRepository: vi.fn().mockResolvedValue({}),
      getBranch: vi.fn().mockResolvedValue({ commit: { sha: 'remote' }, protected: false }),
      listNewCommitsWithStatus: vi.fn().mockResolvedValue({ diverged: false, commits: [] }),
    }
    ctx.getState = vi.fn(async () => ctx.state)
    ctx.getToken = vi.fn().mockResolvedValue('owner-token')
    vi.doMock('../../app/src/GitHubApiClient.mjs', () => ({ default: ctx.api }))
    vi.doMock('../../app/src/SyncStateManager.mjs', () => ({ default: { getProjectState: ctx.getState } }))
    vi.doMock('../../app/src/TokenManager.mjs', () => ({ default: { getUserToken: ctx.getToken } }))
    vi.doMock('../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({ default: { promises: { getProject: async () => ({ owner_ref: 'owner' }) } } }))
    ctx.status = await import('../../app/src/BranchSyncStatus.mjs')
    ctx.policy = await import('../../app/src/BranchWritePolicy.mjs')
  })
  afterEach(() => vi.unstubAllEnvs())

  it('distinguishes a deleted branch from a missing/private repository', async ctx => {
    ctx.api.getBranch.mockRejectedValue(new NotFoundError())
    expect(await ctx.status.inspectBranch('token', ctx.state)).toMatchObject({ deleted: true, mergeStatus: 'deleted', diverged: false })
    ctx.api.getRepository.mockRejectedValue(new NotFoundError())
    await assert.rejects(ctx.status.inspectBranch('token', ctx.state), NotFoundError)
  })

  it('classifies a missing old comparison as rewritten only after verifying the branch exists', async ctx => {
    ctx.api.listNewCommitsWithStatus.mockRejectedValue(new NotFoundError())
    expect(await ctx.status.inspectBranch('token', ctx.state)).toMatchObject({ deleted: false, mergeStatus: 'diverged', head: 'remote' })
  })

  it('recomputes stale diverged status and retains unresolved conflict status', async ctx => {
    ctx.state.mergeStatus = 'diverged'
    expect((await ctx.status.inspectBranch('token', ctx.state)).mergeStatus).toBe('clean')
    ctx.state.mergeStatus = 'conflict'
    expect((await ctx.status.inspectBranch('token', ctx.state)).mergeStatus).toBe('conflict')
  })

  it('rejects publication after protection or head changes', async ctx => {
    ctx.api.getBranch.mockResolvedValue({ commit: { sha: 'remote' }, protected: true })
    await assert.rejects(ctx.status.assertPublishable('token', ctx.state, 'remote'), { code: 'GITHUB_BRANCH_PROTECTED' })
    ctx.api.getBranch.mockResolvedValue({ commit: { sha: 'newer' }, protected: false })
    await assert.rejects(ctx.status.assertPublishable('token', ctx.state, 'remote'), { code: 'GITHUB_BRANCH_CHANGED' })
  })

  it('uses owner credentials for protection and immediately rechecks removal', async ctx => {
    ctx.api.getBranch.mockResolvedValue({ commit: { sha: 'remote' }, protected: true })
    await assert.rejects(ctx.policy.assertBranchWritable('project'), { code: 'GITHUB_BRANCH_PROTECTED', status: 403 })
    expect(ctx.getToken).toHaveBeenCalledWith('owner')
    expect(ctx.api.getBranch).toHaveBeenCalledWith('owner-token', 'owner/paper', 'main')
    ctx.api.getBranch.mockResolvedValue({ commit: { sha: 'remote' }, protected: false })
    await ctx.policy.assertBranchWritable('project')
  })

  it('does not contact GitHub for standalone projects or when disabled', async ctx => {
    ctx.state = null
    expect(await ctx.policy.getWritePolicy('project')).toEqual({ linked: false, protected: false })
    vi.stubEnv('GITHUB_SYNC_ENABLED', 'false')
    await ctx.policy.assertBranchWritable('project')
    expect(ctx.getToken).not.toHaveBeenCalled()
  })
})
