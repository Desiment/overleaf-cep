import { beforeEach, describe, expect, it, vi } from 'vitest'
import mongoose from 'mongoose'
import assert from 'node:assert/strict'

const { ObjectId } = mongoose.Types

describe('Independent GitHub branch projects', () => {
  beforeEach(async ctx => {
    ctx.ownerId = new ObjectId().toString()
    ctx.rootProjectId = new ObjectId()
    ctx.repository = { id: 42, full_name: 'owner/paper' }
    ctx.groups = new Map()
    ctx.states = new Map()
    ctx.importProjectAtCommit = vi.fn().mockImplementation(async () => ({
      projectId: new ObjectId(),
      lastSyncVersion: 1,
    }))
    ctx.api = {
      getRepositoryById: vi.fn().mockResolvedValue(ctx.repository),
      getBranchHead: vi.fn().mockResolvedValue('branch-b-commit'),
    }
    ctx.getUserToken = vi.fn().mockResolvedValue('test-token')
    ctx.canRead = vi.fn().mockResolvedValue(true)
    ctx.canWrite = vi.fn().mockResolvedValue(true)
    vi.doMock(
      '../../../../app/src/Features/Authorization/AuthorizationManager.mjs',
      () => ({
        default: { promises: { canUserReadProject: ctx.canRead, canUserWriteProjectContent: ctx.canWrite } },
      })
    )
    ctx.getProject = vi.fn().mockResolvedValue({
      _id: ctx.rootProjectId,
      owner_ref: ctx.ownerId,
      name: 'Paper',
    })
    let tail = Promise.resolve()
    ctx.runWithLock = vi.fn((_namespace, _id, run) => {
      const result = tail.then(run)
      tail = result.catch(() => {})
      return result
    })

    vi.doMock('../../../../app/src/infrastructure/Mongoose.mjs', () => ({
      default: mongoose,
    }))
    vi.doMock('../../../../app/src/infrastructure/LockManager.mjs', () => ({
      default: {
        withTimeout: () => ({
          promises: { runWithLock: ctx.runWithLock },
        }),
      },
    }))
    vi.doMock('../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({
      default: { promises: { getProject: ctx.getProject } },
    }))
    vi.doMock('../../app/src/GitHubProjectImporter.mjs', () => ({
      importProjectAtCommit: ctx.importProjectAtCommit,
    }))
    vi.doMock('../../app/src/TokenManager.mjs', () => ({
      default: { getUserToken: ctx.getUserToken },
    }))
    vi.doMock('../../app/src/GitHubApiClient.mjs', () => ({
      default: ctx.api,
    }))

    const { GitHubSyncProjectGroups: Groups } =
      await import('../../app/models/githubSyncProjectGroups.mjs')
    const { GitHubSyncProjectStates: States } =
      await import('../../app/models/githubSyncProjectStates.mjs')
    ctx.Groups = Groups
    ctx.States = States
    // Use real schemas (including casting and validation), with isolated
    // in-memory persistence. No running MongoDB or GitHub account is needed.
    vi.spyOn(Groups, 'create').mockImplementation(async data => {
      const group = new Groups(data)
      await group.validate()
      ctx.groups.set(group._id.toString(), group.toObject())
      return group
    })
    vi.spyOn(Groups, 'findById').mockImplementation(id => ({
      lean: async () => ctx.groups.get(id.toString()),
    }))
    vi.spyOn(Groups, 'updateOne').mockImplementation(async (query, update) => {
      Object.assign(ctx.groups.get(query._id.toString()), update.$set)
    })
    const matches = (state, query) =>
      Object.entries(query).every(
        ([key, value]) => String(state[key]) === String(value)
      )
    vi.spyOn(States, 'create').mockImplementation(async data => {
      const state = new States(data)
      await state.validate()
      ctx.states.set(state.projectId.toString(), state.toObject())
      return state
    })
    vi.spyOn(States, 'findOne').mockImplementation(query => ({
      lean: async () =>
        [...ctx.states.values()].find(state => matches(state, query)) || null,
    }))
    vi.spyOn(States, 'find').mockImplementation(query => ({
      lean: async () =>
        [...ctx.states.values()].filter(state => matches(state, query)),
    }))
    vi.spyOn(States, 'updateOne').mockImplementation(async (query, update) => {
      Object.assign(ctx.states.get(query.projectId.toString()), update.$set)
    })
    ctx.manager = (
      await import('../../app/src/BranchProjectManager.mjs')
    ).default
    ctx.sync = (await import('../../app/src/SyncStateManager.mjs')).default
    ctx.group = await ctx.manager.createGroup(
      ctx.rootProjectId,
      ctx.repository,
      'main',
      {
        lastSyncCommit: 'main-commit',
        lastSyncVersion: 5,
      },
      ctx.ownerId
    )
  })

  it('stores the repository once and keeps the first project as the root branch', async ctx => {
    const state = await ctx.sync.getProjectState(ctx.rootProjectId)
    expect(state).toMatchObject({
      projectId: ctx.rootProjectId,
      rootProjectId: ctx.rootProjectId,
      groupId: ctx.group._id,
      repositoryId: '42',
      repoFullName: 'owner/paper',
      defaultBranchName: 'main',
      lastSyncCommit: 'main-commit',
      lastSyncVersion: 5,
    })
    expect(ctx.states.get(ctx.rootProjectId.toString())).not.toHaveProperty(
      'repoFullName'
    )
    expect(ctx.groups.size).toBe(1)
  })

  it('imports B into a fresh project without reading or changing the dirty state of A', async ctx => {
    await ctx.sync.updateProjectState(ctx.rootProjectId, {
      mergeStatus: 'conflict',
    })
    const before = structuredClone(ctx.states.get(ctx.rootProjectId.toString()))
    const branchId = await ctx.manager.getOrImportBranch(
      ctx.ownerId,
      ctx.rootProjectId,
      'feature/B'
    )
    expect(branchId.toString()).not.toBe(ctx.rootProjectId.toString())
    expect(ctx.importProjectAtCommit).toHaveBeenCalledExactlyOnceWith({
      token: 'test-token',
      ownerId: ctx.ownerId,
      projectName: 'Paper',
      repoFullName: 'owner/paper',
      commit: 'branch-b-commit',
      rootProjectId: ctx.rootProjectId,
    })
    expect(
      structuredClone(ctx.states.get(ctx.rootProjectId.toString()))
    ).toEqual(before)
    expect(await ctx.sync.getProjectState(branchId)).toMatchObject({
      groupId: ctx.group._id,
      defaultBranchName: 'feature/B',
      lastSyncCommit: 'branch-b-commit',
      lastSyncVersion: 1,
    })
  })

  it('reopens A and B using the same project IDs without GitHub or another import', async ctx => {
    const branchId = await ctx.manager.getOrImportBranch(
      ctx.ownerId,
      ctx.rootProjectId,
      'B'
    )
    await ctx.sync.updateProjectState(branchId, { lastSyncVersion: 9 })
    vi.clearAllMocks()
    expect(
      await ctx.manager.getOrImportBranch(ctx.ownerId, branchId, 'main')
    ).toEqual(ctx.rootProjectId)
    expect(
      await ctx.manager.getOrImportBranch(ctx.ownerId, ctx.rootProjectId, 'B')
    ).toEqual(branchId)
    expect(ctx.importProjectAtCommit).not.toHaveBeenCalled()
    expect(ctx.getUserToken).not.toHaveBeenCalled()
    expect(ctx.api.getRepositoryById).not.toHaveBeenCalled()
    expect(ctx.api.getBranchHead).not.toHaveBeenCalled()
    expect((await ctx.sync.getProjectState(branchId)).lastSyncVersion).toBe(9)
  })

  it('updates only the selected branch sync state', async ctx => {
    const branchId = await ctx.manager.getOrImportBranch(
      ctx.ownerId,
      ctx.rootProjectId,
      'B'
    )
    await ctx.sync.updateProjectState(branchId, {
      lastSyncVersion: 12,
      lastSyncCommit: 'new-b',
    })
    expect(await ctx.sync.getProjectState(ctx.rootProjectId)).toMatchObject({
      lastSyncVersion: 5,
      lastSyncCommit: 'main-commit',
    })
    expect(await ctx.sync.getProjectState(branchId)).toMatchObject({
      lastSyncVersion: 12,
      lastSyncCommit: 'new-b',
    })
  })

  it('lists materialized branches locally, including from an internal project', async ctx => {
    const branchId = await ctx.manager.getOrImportBranch(
      ctx.ownerId,
      ctx.rootProjectId,
      'B'
    )
    vi.clearAllMocks()
    const branches = await ctx.manager.listBranches(branchId)
    expect(branches.map(branch => branch.defaultBranchName)).toEqual([
      'main',
      'B',
    ])
    expect(ctx.api.getRepositoryById).not.toHaveBeenCalled()
  })

  it('uses the repository ID after a rename and updates the shared name', async ctx => {
    ctx.api.getRepositoryById.mockResolvedValue({
      id: 42,
      full_name: 'new-owner/new-paper',
    })
    const branchId = await ctx.manager.getOrImportBranch(
      ctx.ownerId,
      ctx.rootProjectId,
      'B'
    )
    expect(ctx.api.getRepositoryById).toHaveBeenCalledWith('test-token', '42')
    expect(ctx.api.getBranchHead).toHaveBeenCalledWith(
      'test-token',
      'new-owner/new-paper',
      'B'
    )
    for (const id of [branchId, ctx.rootProjectId]) {
      expect((await ctx.sync.getProjectState(id)).repoFullName).toBe(
        'new-owner/new-paper'
      )
    }
    expect(ctx.groups.size).toBe(1)
  })

  it('serializes first imports and reuses the already created branch', async ctx => {
    const ids = await Promise.all([
      ctx.manager.getOrImportBranch(ctx.ownerId, ctx.rootProjectId, 'B'),
      ctx.manager.getOrImportBranch(ctx.ownerId, ctx.rootProjectId, 'B'),
    ])
    expect(ids[0]).toEqual(ids[1])
    expect(ctx.importProjectAtCommit).toHaveBeenCalledTimes(1)
    expect(ctx.runWithLock).toHaveBeenCalledWith(
      'githubBranchImport',
      ctx.group._id.toString(),
      expect.any(Function)
    )
  })

  it('does not publish branch state when the import fails', async ctx => {
    ctx.importProjectAtCommit.mockRejectedValue(new Error('Import failed'))
    await assert.rejects(
      ctx.manager.getOrImportBranch(ctx.ownerId, ctx.rootProjectId, 'B'),
      /Import failed/
    )
    expect(ctx.states.size).toBe(1)
  })

  it('does not use the owner credentials for a non-member', async ctx => {
    ctx.canRead.mockResolvedValue(false)
    await assert.rejects(
      ctx.manager.getOrImportBranch(
        new ObjectId().toString(),
        ctx.rootProjectId,
        'B'
      ),
      { status: 403 }
    )
    expect(ctx.getUserToken).not.toHaveBeenCalled()
    expect(ctx.importProjectAtCommit).not.toHaveBeenCalled()
  })

  it('does not silently migrate a legacy connection', async ctx => {
    const legacyId = new ObjectId()
    await ctx.sync.createProjectState(legacyId, {
      repoFullName: 'owner/legacy',
      defaultBranchName: 'main',
    })
    await assert.rejects(
      ctx.manager.getOrImportBranch(ctx.ownerId, legacyId, 'B'),
      { status: 409 }
    )
    expect(ctx.groups.size).toBe(1)
    expect(ctx.importProjectAtCommit).not.toHaveBeenCalled()
  })

  it('prevents retargeting a grouped project while allowing legacy branch updates', async ctx => {
    await assert.rejects(
      ctx.sync.updateProjectState(ctx.rootProjectId, {
        defaultBranchName: 'B',
      }),
      /Cannot retarget/
    )
    await assert.rejects(
      ctx.sync.updateProjectState(ctx.rootProjectId, {
        groupId: new ObjectId(),
      }),
      /Cannot change the identity/
    )
    const legacyId = new ObjectId()
    await ctx.sync.createProjectState(legacyId, {
      repoFullName: 'owner/legacy',
      defaultBranchName: 'main',
    })
    await ctx.sync.updateProjectState(legacyId, { defaultBranchName: 'B' })
    expect((await ctx.sync.getProjectState(legacyId)).defaultBranchName).toBe(
      'B'
    )
  })

  it('lets an invited member without GitHub import with the explicit owner read grant', async ctx => {
    const collaborator = new ObjectId().toString()
    const branchId = await ctx.manager.getOrImportBranch(
      collaborator,
      ctx.rootProjectId,
      'B'
    )
    expect(branchId.toString()).not.toBe(ctx.rootProjectId.toString())
    expect(ctx.getUserToken).toHaveBeenCalledExactlyOnceWith(ctx.ownerId)
    expect(ctx.canRead).toHaveBeenCalledWith(collaborator, ctx.rootProjectId)
  })

  it('requires the read grant for new imports, but not for reopening', async ctx => {
    delete ctx.groups.get(ctx.group._id.toString()).importUserId
    expect(
      await ctx.manager.getOrImportBranch(
        ctx.ownerId,
        ctx.rootProjectId,
        'main'
      )
    ).toEqual(ctx.rootProjectId)
    await assert.rejects(
      ctx.manager.getOrImportBranch(ctx.ownerId, ctx.rootProjectId, 'B'),
      { status: 409 }
    )
    expect(ctx.getUserToken).not.toHaveBeenCalled()
  })

  it('lists local branches when GitHub is unavailable without importing or syncing', async ctx => {
    ctx.api.getRepositoryById.mockRejectedValue(new Error('offline'))
    const result = await ctx.manager.getBranchesForUser(
      ctx.ownerId,
      ctx.rootProjectId
    )
    expect(result).toEqual({
      linked: true,
      canSync: true,
      canUnlink: true,
      currentBranch: 'main',
      branches: ['main'],
      remoteUnavailable: true,
    })
    expect(ctx.importProjectAtCommit).not.toHaveBeenCalled()
    expect(ctx.api.getBranchHead).not.toHaveBeenCalled()
  })

  it('includes unopened GitHub branches without copying their files', async ctx => {
    ctx.api.listRepoBranches = vi.fn().mockResolvedValue(['main', 'B'])
    const result = await ctx.manager.getBranchesForUser(
      ctx.ownerId,
      ctx.rootProjectId
    )
    expect(result).toEqual({
      linked: true,
      canSync: true,
      canUnlink: true,
      currentBranch: 'main',
      branches: ['B', 'main'],
      remoteUnavailable: false,
    })
    expect(ctx.importProjectAtCommit).not.toHaveBeenCalled()
    expect(ctx.states.size).toBe(1)
  })

  it('refuses discovery to a non-member before using the owner read grant', async ctx => {
    ctx.canRead.mockResolvedValue(false)
    await assert.rejects(
      ctx.manager.getBranchesForUser('stranger', ctx.rootProjectId),
      { status: 403 }
    )
    expect(ctx.getUserToken).not.toHaveBeenCalled()
    expect(ctx.api.getRepositoryById).not.toHaveBeenCalled()
  })

  it('keeps read-only navigation available without offering Global Sync', async ctx => {
    ctx.canWrite.mockResolvedValue(false)
    ctx.api.listRepoBranches = vi.fn().mockResolvedValue(['main'])
    expect(await ctx.manager.getBranchesForUser('reader', ctx.rootProjectId)).toMatchObject({ linked: true, canSync: false })
    expect(ctx.importProjectAtCommit).not.toHaveBeenCalled()
  })

  it('rechecks access after waiting for the import lock, even when reopening', async ctx => {
    ctx.canRead.mockResolvedValueOnce(true).mockResolvedValue(false)
    await assert.rejects(
      ctx.manager.getOrImportBranch(ctx.ownerId, ctx.rootProjectId, 'main'),
      { status: 403 }
    )
    expect(ctx.getUserToken).not.toHaveBeenCalled()
  })

  it('refuses to return a branch after access is revoked during import', async ctx => {
    ctx.importProjectAtCommit.mockImplementation(async () => {
      ctx.canRead.mockResolvedValue(false)
      return { projectId: new ObjectId(), lastSyncVersion: 1 }
    })
    await assert.rejects(
      ctx.manager.getOrImportBranch(ctx.ownerId, ctx.rootProjectId, 'B'),
      { status: 403 }
    )
    // Imported work is retained but remains behind root-derived authorization.
    expect(ctx.states.size).toBe(2)
  })

  it('does not reuse the previous owner read grant after an ownership transfer', async ctx => {
    ctx.getProject.mockResolvedValue({ owner_ref: new ObjectId() })
    await assert.rejects(
      ctx.manager.getOrImportBranch(ctx.ownerId, ctx.rootProjectId, 'B'),
      { status: 409 }
    )
    expect(ctx.getUserToken).not.toHaveBeenCalled()
  })

  it('declares unique branch identity only for grouped connections', ctx => {
    expect(ctx.States.schema.indexes()).toContainEqual([
      { groupId: 1, defaultBranchName: 1 },
      expect.objectContaining({
        unique: true,
        partialFilterExpression: { groupId: { $type: 'objectId' } },
      }),
    ])
    expect(ctx.Groups.schema.path('rootProjectId').options.unique).toBe(true)
    expect(ctx.Groups.schema.path('repositoryId').options.unique).not.toBe(true)
  })

  it('requires a branch and complete initial sync marker for grouped states', ctx => {
    const state = new ctx.States({
      projectId: new ObjectId(),
      groupId: ctx.group._id,
    })
    const error = state.validateSync()
    expect(Object.keys(error.errors).sort()).toEqual([
      'defaultBranchName',
      'lastSyncCommit',
      'lastSyncVersion',
    ])
  })

  it('does not silently detach or delete one member of a multi-branch group', async ctx => {
    await ctx.manager.getOrImportBranch(ctx.ownerId, ctx.rootProjectId, 'B')
    vi.spyOn(ctx.States, 'countDocuments').mockResolvedValue(2)
    vi.spyOn(ctx.States, 'deleteMany').mockResolvedValue({
      deletedCount: 0,
    })
    vi.spyOn(ctx.Groups, 'deleteOne').mockResolvedValue({
      deletedCount: 0,
    })
    await assert.rejects(ctx.sync.removeProjectState(ctx.rootProjectId), {
      status: 409,
    })
    expect(ctx.States.deleteMany).not.toHaveBeenCalled()
    expect(ctx.Groups.deleteOne).not.toHaveBeenCalled()
  })

  it('removes a single-branch connection without touching project content', async ctx => {
    vi.spyOn(ctx.States, 'countDocuments').mockResolvedValue(1)
    vi.spyOn(ctx.States, 'deleteMany').mockResolvedValue({
      deletedCount: 1,
    })
    vi.spyOn(ctx.Groups, 'deleteOne').mockResolvedValue({
      deletedCount: 1,
    })
    await ctx.sync.removeProjectState(ctx.rootProjectId)
    expect(ctx.Groups.deleteOne).toHaveBeenCalledWith({
      _id: ctx.group._id,
    })
    expect(ctx.States.deleteMany).toHaveBeenCalledWith({
      projectId: ctx.rootProjectId,
    })
    expect(ctx.importProjectAtCommit).not.toHaveBeenCalled()
  })
})
