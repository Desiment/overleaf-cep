import { beforeEach, describe, expect, it, vi } from 'vitest'
import assert from 'node:assert/strict'

describe('Explicit Global Sync', () => {
  beforeEach(async ctx => {
    ctx.group = { _id: 'group', rootProjectId: 'root', repositoryId: '42' }
    ctx.states = new Map([
      ['root', { groupId: 'group', defaultBranchName: 'main', lastSyncCommit: 'base' }],
      ['gone', { groupId: 'group', defaultBranchName: 'gone', lastSyncCommit: 'saved' }],
    ])
    ctx.canWrite = vi.fn().mockResolvedValue(true)
    ctx.getToken = vi.fn(async user => `${user}-token`)
    ctx.getProject = vi.fn().mockResolvedValue({ owner_ref: 'owner' })
    ctx.api = {
      getRepositoryById: vi.fn().mockResolvedValue({ id: 42, full_name: 'owner/paper' }),
      listRepoBranches: vi.fn().mockResolvedValue(['main', 'week-10', 'week-2', 'overleaf-temp']),
      getBranchHead: vi.fn().mockResolvedValue('head'),
    }
    ctx.groups = { findById: vi.fn(() => ({ lean: async () => ctx.group })), updateOne: vi.fn().mockResolvedValue() }
    ctx.manager = {
      listBranches: vi.fn(async () => [...ctx.states].map(([projectId, state]) => ({ projectId, ...state }))),
      getOrImportBranch: vi.fn(async (_user, _project, name) => {
        const existing = [...ctx.states].find(([, state]) => state.defaultBranchName === name)
        if (existing) return existing[0]
        ctx.states.set(name, { groupId: 'group', defaultBranchName: name, lastSyncCommit: 'head' })
        return name
      }),
    }
    ctx.merge = vi.fn().mockResolvedValue({ mergeStatus: 'clean', canPush: true })
    ctx.remove = vi.fn().mockResolvedValue({ rootProjectId: 'root' })
    vi.doMock('../../../../app/src/Features/Authorization/AuthorizationManager.mjs', () => ({ default: { promises: { canUserWriteProjectContent: ctx.canWrite } } }))
    vi.doMock('../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({ default: { promises: { getProject: ctx.getProject } } }))
    vi.doMock('../../app/models/githubSyncProjectGroups.mjs', () => ({ GitHubSyncProjectGroups: ctx.groups }))
    vi.doMock('../../app/src/BranchProjectManager.mjs', () => ({ default: ctx.manager }))
    vi.doMock('../../app/src/SyncStateManager.mjs', () => ({ default: { getProjectState: vi.fn(async id => ({ ...ctx.states.get(id) })) } }))
    vi.doMock('../../app/src/TokenManager.mjs', () => ({ default: { getUserToken: ctx.getToken } }))
    vi.doMock('../../app/src/GitHubApiClient.mjs', () => ({ default: ctx.api }))
    vi.doMock('../../app/src/GitMerge.mjs', () => ({ doGitMerge: ctx.merge }))
    vi.doMock('../../app/src/GroupLifecycle.mjs', () => ({ deleteRemovedBranch: ctx.remove }))
    ctx.global = await import('../../app/src/GlobalSync.mjs')
  })

  it('plans all remote branches, including unopened/week/temporary branches, without changing branch contents', async ctx => {
    const result = await ctx.global.plan('owner', 'root')
    expect(result).toEqual({ rootProjectId: 'root', canDelete: true, branches: [
      { branchName: 'main', projectId: 'root', status: 'pending' },
      { branchName: 'week-10', status: 'pending' },
      { branchName: 'week-2', status: 'pending' },
      { branchName: 'overleaf-temp', status: 'pending' },
      { branchName: 'gone', projectId: 'gone', status: 'deleted' },
    ] })
    expect(ctx.manager.getOrImportBranch).not.toHaveBeenCalled()
    expect(ctx.merge).not.toHaveBeenCalled()
    expect(ctx.remove).not.toHaveBeenCalled()
    expect(ctx.api.listRepoBranches).toHaveBeenCalledWith('owner-token', 'owner/paper')
  })

  it('does not offer deletion to collaborators', async ctx => {
    expect((await ctx.global.plan('member', 'root')).canDelete).toBe(false)
  })

  it('imports an unopened branch through the existing owner-authorized importer, then syncs as the initiating user', async ctx => {
    const result = await ctx.global.syncBranch('member', 'root', 'week-2')
    expect(ctx.api.getBranchHead).toHaveBeenCalledWith('member-token', 'owner/paper', 'week-2')
    expect(ctx.manager.getOrImportBranch).toHaveBeenCalledWith('member', 'root', 'week-2')
    expect(ctx.merge).toHaveBeenCalledExactlyOnceWith('member', 'week-2', 'Updates from Overleaf', false)
    expect(result).toMatchObject({ projectId: 'week-2', status: 'synced' })
    expect(ctx.states.get('root').lastSyncCommit).toBe('base')
  })

  it('reports unchanged content and uses ordinary Sync without history acceptance', async ctx => {
    expect(await ctx.global.syncBranch('member', 'root', 'main', 'Message')).toMatchObject({ status: 'unchanged' })
    expect(ctx.merge).toHaveBeenCalledExactlyOnceWith('member', 'root', 'Message', false)
  })

  it('reports a completed receive-only Sync without claiming publication', async ctx => {
    ctx.merge.mockImplementation(async () => {
      ctx.states.set('root', { ...ctx.states.get('root'), lastSyncCommit: 'received' })
      return { mergeStatus: 'clean', canPush: false }
    })
    expect(await ctx.global.syncBranch('member', 'root', 'main')).toMatchObject({ status: 'synced', receiveOnly: true })
  })

  it('preserves conflicts for the separate manual continuation flow', async ctx => {
    ctx.merge.mockResolvedValue({ mergeStatus: 'conflict' })
    expect(await ctx.global.syncBranch('owner', 'root', 'main')).toMatchObject({ status: 'conflict' })
    expect(ctx.merge.mock.calls[0]).toHaveLength(4)
    expect(ctx.merge.mock.calls[0][3]).toBe(false)
  })

  for (const [code, status] of [
    ['GITHUB_HISTORY_REWRITTEN', 'history-required'], ['GITHUB_BRANCH_DELETED', 'deleted'],
  ]) it(`reports ${code} without retrying or accepting history`, async ctx => {
    ctx.merge.mockRejectedValue(Object.assign(new Error('needs attention'), { code }))
    expect(await ctx.global.syncBranch('owner', 'root', 'main')).toMatchObject({ projectId: 'root', status })
    expect(ctx.merge).toHaveBeenCalledOnce()
    expect(ctx.remove).not.toHaveBeenCalled()
  })

  it('rejects read-only access before contacting GitHub or importing', async ctx => {
    ctx.canWrite.mockResolvedValue(false)
    await assert.rejects(ctx.global.plan('reader', 'root'), { status: 403 })
    await assert.rejects(ctx.global.syncBranch('reader', 'root', 'main'), { status: 403 })
    expect(ctx.getToken).not.toHaveBeenCalled()
    expect(ctx.manager.getOrImportBranch).not.toHaveBeenCalled()
  })

  it('rechecks target authorization before syncing it', async ctx => {
    ctx.canWrite.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    await assert.rejects(ctx.global.syncBranch('owner', 'root', 'main'), { status: 403 })
    expect(ctx.merge).not.toHaveBeenCalled()
  })

  it('does not use owner credentials when the initiating user cannot read GitHub', async ctx => {
    ctx.api.getRepositoryById.mockRejectedValue(new Error('no repository access'))
    await assert.rejects(ctx.global.syncBranch('member', 'root', 'new'), /no repository access/)
    expect(ctx.manager.getOrImportBranch).not.toHaveBeenCalled()
    expect(ctx.getToken).toHaveBeenCalledExactlyOnceWith('member')
  })

  it('rejects an incorrect repository identity', async ctx => {
    ctx.api.getRepositoryById.mockResolvedValue({ id: 99, full_name: 'other/repo' })
    await assert.rejects(ctx.global.plan('owner', 'root'), /identity mismatch/)
    expect(ctx.api.listRepoBranches).not.toHaveBeenCalled()
  })

  it('never treats a failed listing as evidence that local branches were deleted', async ctx => {
    ctx.api.listRepoBranches.mockRejectedValue(new Error('GitHub unavailable'))
    await assert.rejects(ctx.global.plan('owner', 'root'), /unavailable/)
    await assert.rejects(ctx.global.deleteBranch('owner', 'root', 'gone', 'gone', {}), /unavailable/)
    expect(ctx.remove).not.toHaveBeenCalled()
  })

  it('requires ownership and matching target group/name before deleting', async ctx => {
    await assert.rejects(ctx.global.deleteBranch('member', 'root', 'gone', 'gone', {}), { status: 403 })
    await assert.rejects(ctx.global.deleteBranch('owner', 'root', 'gone', 'different', {}), { status: 409 })
    ctx.states.set('gone', { groupId: 'other', defaultBranchName: 'gone' })
    await assert.rejects(ctx.global.deleteBranch('owner', 'root', 'gone', 'gone', {}), { status: 409 })
    expect(ctx.remove).not.toHaveBeenCalled()
  })

  it('refuses deletion if the branch now exists on GitHub', async ctx => {
    await assert.rejects(ctx.global.deleteBranch('owner', 'root', 'root', 'main', {}), { code: 'GITHUB_BRANCH_EXISTS' })
    expect(ctx.remove).not.toHaveBeenCalled()
  })

  it('delegates only the confirmed missing representation to the standalone-deletion lifecycle', async ctx => {
    const options = { deleterUser: { _id: 'owner' } }
    await ctx.global.deleteBranch('owner', 'root', 'gone', 'gone', options)
    expect(ctx.remove).toHaveBeenCalledExactlyOnceWith('gone', 'group', 'owner', options)
    expect(ctx.merge).not.toHaveBeenCalled()
  })
})
