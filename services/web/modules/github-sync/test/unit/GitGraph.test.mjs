import { beforeEach, describe, expect, it, vi } from 'vitest'

const commit = (sha, parents, date = '2026-12-08T12:00:00Z') => ({
  sha,
  parents: parents.map(sha => ({ sha })),
  commit: {
    message: sha,
    author: { name: 'Author', date },
    committer: { date },
  },
})

describe('Read-only Git graph snapshot', () => {
  beforeEach(async ctx => {
    ctx.getUserToken = vi.fn().mockResolvedValue('viewer-token')
    ctx.state = {
      repositoryId: '42',
      repoFullName: 'old/paper',
      defaultBranchName: 'draft',
      lastSyncCommit: 'base',
    }
    ctx.getProjectState = vi.fn().mockResolvedValue(ctx.state)
    ctx.api = {
      getRepositoryById: vi
        .fn()
        .mockResolvedValue({ full_name: 'owner/paper' }),
      getBranchHead: vi.fn().mockResolvedValue('merge'),
      getGraphBranchHeads: vi.fn().mockResolvedValue({
        branches: [
          { name: 'draft', sha: 'merge' },
          { name: 'side', sha: 'side' },
        ],
        hasMore: false,
      }),
      getGraphCommits: vi
        .fn()
        .mockImplementation(async (_token, _repo, sha) => ({
          commits:
            sha === 'side'
              ? [
                  commit('side', ['base']),
                  commit('base', [], '2027-01-01T00:00:00Z'),
                ]
              : [
                  commit('merge', ['main', 'side']),
                  commit('main', ['base']),
                  commit('side', ['base']),
                  commit('base', [], '2027-01-01T00:00:00Z'),
                ],
          hasMore: false,
        })),
      getGraphCommitDetails: vi.fn().mockResolvedValue({
        commit: {
          ...commit('merge', ['main', 'side']),
          files: [
            {
              filename: 'new.tex',
              previous_filename: 'old.tex',
              status: 'renamed',
              additions: 2,
              deletions: 1,
              patch: 'not sent',
            },
          ],
        },
        hasMoreFiles: false,
      }),
    }
    vi.doMock('../../app/src/GitHubApiClient.mjs', () => ({ default: ctx.api }))
    vi.doMock('../../app/src/SyncStateManager.mjs', () => ({
      default: { getProjectState: ctx.getProjectState },
    }))
    vi.doMock('../../app/src/TokenManager.mjs', () => ({
      default: { getUserToken: ctx.getUserToken },
    }))
    ctx.graph = await import('../../app/src/GitGraph.mjs')
  })

  it('uses the viewer token and returns deduplicated child-before-parent merge history', async ctx => {
    const result = await ctx.graph.getGraph('viewer', 'project')
    expect(ctx.getUserToken).toHaveBeenCalledExactlyOnceWith('viewer')
    expect(ctx.api.getRepositoryById).toHaveBeenCalledWith('viewer-token', '42')
    expect(ctx.api.getGraphCommits).toHaveBeenCalledWith(
      'viewer-token',
      'owner/paper',
      'merge',
      100
    )
    expect(result.page.commits.map(c => c.oid)).toEqual([
      'merge',
      'main',
      'side',
      'base',
    ])
    expect(result.page.commits[0].parents).toEqual(['main', 'side'])
    expect(result.page.refs[0]).toEqual({
      name: 'refs/heads/draft',
      target: 'merge',
      kind: 'current',
    })
    expect(result.lastSyncCommit).toBe('base')
    expect(result.repoFullName).toBe('owner/paper')
    expect(JSON.stringify(result)).not.toContain('viewer-token')
  })

  it('always includes the current branch within the bounded branch snapshot', async ctx => {
    ctx.api.getGraphBranchHeads.mockResolvedValue({
      branches: Array.from({ length: 10 }, (_, n) => ({
        name: `branch-${n}`,
        sha: 'side',
      })),
      hasMore: true,
    })
    const result = await ctx.graph.getGraph('viewer', 'project')
    expect(result.page.refs).toHaveLength(10)
    expect(result.page.refs[0].name).toBe('refs/heads/draft')
    expect(ctx.api.getGraphCommits).toHaveBeenCalledTimes(10)
    expect(result.branchesTruncated).toBe(true)
  })

  it('keeps boundary parent IDs and declares a partial history', async ctx => {
    ctx.api.getGraphCommits.mockResolvedValue({
      commits: [commit('merge', ['outside'])],
      hasMore: true,
    })
    const result = await ctx.graph.getGraph('viewer', 'project')
    expect(result.historyTruncated).toBe(true)
    expect(result.page.commits[0].parents).toEqual(['outside'])
    expect(result.page.hasMore).toBe(false)
  })

  it('maps read-only commit details without returning file patches', async ctx => {
    const result = await ctx.graph.getCommitDetails(
      'viewer',
      'project',
      'merge'
    )
    expect(result.changes).toEqual([
      {
        path: 'new.tex',
        previousPath: 'old.tex',
        kind: 'rename',
        additions: 2,
        deletions: 1,
      },
    ])
    expect(result.commit.url).toBe(
      'https://github.com/owner/paper/commit/merge'
    )
    expect(JSON.stringify(result)).not.toContain('not sent')
  })
})
