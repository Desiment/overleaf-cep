import { beforeEach, describe, expect, it, vi } from 'vitest'

describe('GitHub branch indexes migration', () => {
  beforeEach(async ctx => {
    ctx.addIndexes = vi.fn().mockResolvedValue()
    ctx.dropIndexes = vi.fn().mockResolvedValue()
    ctx.db = {
      projects: {},
      githubSyncProjectGroups: {},
      githubSyncProjectStates: {},
    }
    vi.doMock('../../../../../../tools/migrations/lib/helpers.mjs', () => ({
      default: {
        addIndexesToCollection: ctx.addIndexes,
        dropIndexesFromCollection: ctx.dropIndexes,
      },
    }))
    ctx.migration = (
      await import('../../../../../../tools/migrations/20261208000000_create_githubSyncProjectGroups_indexes.mjs')
    ).default
  })

  it('adds root and branch uniqueness without rewriting existing records', async ctx => {
    await ctx.migration.migrate({ db: ctx.db })
    expect(ctx.migration.tags).toEqual(['server-ce', 'server-pro'])
    expect(ctx.addIndexes).toHaveBeenCalledWith(ctx.db.projects, [
      {
        key: { githubSyncRootProjectId: 1 },
        name: 'githubSyncRootProjectId_1',
        sparse: true,
      },
    ])
    expect(ctx.addIndexes).toHaveBeenCalledWith(
      ctx.db.githubSyncProjectGroups,
      [
        {
          key: { rootProjectId: 1 },
          name: 'rootProjectId_1',
          unique: true,
        },
      ]
    )
    expect(ctx.addIndexes).toHaveBeenCalledWith(
      ctx.db.githubSyncProjectStates,
      [
        {
          key: { projectId: 1 },
          name: 'github_branch_project_id_unique',
          unique: true,
          partialFilterExpression: { groupId: { $type: 'objectId' } },
        },
        {
          key: { groupId: 1, defaultBranchName: 1 },
          name: 'groupId_1_defaultBranchName_1',
          unique: true,
          partialFilterExpression: { groupId: { $type: 'objectId' } },
        },
      ]
    )
  })

  it('rolls back indexes only, not project or sync data', async ctx => {
    await ctx.migration.rollback({ db: ctx.db })
    expect(ctx.dropIndexes).toHaveBeenCalledTimes(3)
    expect(ctx.addIndexes).not.toHaveBeenCalled()
  })
})
