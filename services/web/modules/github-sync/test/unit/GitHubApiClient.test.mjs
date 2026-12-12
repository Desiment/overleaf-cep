import { beforeEach, describe, expect, it, vi } from 'vitest'
import assert from 'node:assert/strict'

describe('GitHub branch import API', () => {
  beforeEach(async ctx => {
    ctx.fetchJson = vi.fn()
    ctx.fetchJsonWithResponse = vi.fn()
    ctx.fetchStreamWithResponse = vi.fn()
    vi.doMock('@overleaf/settings', () => ({ default: {} }))
    vi.doMock('@overleaf/fetch-utils', () => ({
      fetchJson: ctx.fetchJson,
      fetchJsonWithResponse: ctx.fetchJsonWithResponse,
      fetchStreamWithResponse: ctx.fetchStreamWithResponse,
      fetchNothing: vi.fn(),
      fetchStream: vi.fn(),
      RequestFailedError: class extends Error {},
    }))
    ctx.api = (await import('../../app/src/GitHubApiClient.mjs')).default
  })

  it('retrieves the stable ID and canonical name on first import', async ctx => {
    ctx.fetchJson.mockResolvedValue({ id: 42, full_name: 'owner/paper' })
    expect(await ctx.api.getRepository('token', 'owner/paper')).toEqual({
      id: 42,
      full_name: 'owner/paper',
    })
    expect(ctx.fetchJson).toHaveBeenCalledWith(
      'https://api.github.com/repos/owner/paper',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer token',
        }),
      })
    )
  })

  it('creates real gitlinks without changing ordinary blob or deletion entries', async ctx => {
    ctx.fetchJson.mockResolvedValue({ sha: 'tree' })
    await ctx.api.createTree('owner-token', 'new-owner/copy', [
      { path: '.gitmodules', sha: 'config' },
      { path: 'vendor/lib', sha: 'a'.repeat(40), type: 'commit', mode: '160000' },
      { path: 'gone.tex', sha: null },
    ], 'base-tree')
    expect(ctx.fetchJson).toHaveBeenCalledWith('https://api.github.com/repos/new-owner/copy/git/trees', expect.objectContaining({
      json: { base_tree: 'base-tree', tree: [
        { path: '.gitmodules', sha: 'config', type: 'blob', mode: '100644' },
        { path: 'vendor/lib', sha: 'a'.repeat(40), type: 'commit', mode: '160000' },
        { path: 'gone.tex', sha: null, type: 'blob', mode: '100644' },
      ] },
    }))
  })

  it('handles both a merged commit and GitHub no-content merge responses', async ctx => {
    ctx.fetchStreamWithResponse.mockResolvedValue({ response: new Response(JSON.stringify({ sha: 'merged' }), { status: 201 }) })
    expect(await ctx.api.mergeBranch('token', 'owner/paper', 'temporary', 'remote')).toBe('merged')
    ctx.fetchStreamWithResponse.mockResolvedValue({ response: new Response(null, { status: 204 }) })
    expect(await ctx.api.mergeBranch('token', 'owner/paper', 'temporary', 'ancestor')).toBeNull()
  })

  it('reads bounded graph history without dropping merge parent metadata', async ctx => {
    const commits = [{ sha: 'merge', parents: [{ sha: 'a' }, { sha: 'b' }] }]
    ctx.fetchJsonWithResponse.mockResolvedValue({
      json: commits,
      response: { headers: new Headers({ link: '<next>; rel="next"' }) },
    })
    expect(
      await ctx.api.getGraphCommits('token', 'owner/paper', 'merge', 100)
    ).toEqual({ commits, hasMore: true })
    expect(ctx.fetchJsonWithResponse).toHaveBeenCalledWith(
      'https://api.github.com/repos/owner/paper/commits?sha=merge&per_page=100',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer token' }),
      })
    )
  })

  it('looks up a renamed repository by its stable ID', async ctx => {
    ctx.fetchJson.mockResolvedValue({ id: 42, full_name: 'renamed/paper' })
    expect(await ctx.api.getRepositoryById('token', '42')).toEqual({
      id: 42,
      full_name: 'renamed/paper',
    })
    expect(ctx.fetchJson).toHaveBeenCalledWith(
      'https://api.github.com/repositories/42',
      expect.any(Object)
    )
  })

  it('keeps ordinary blobs and omits directory entries', async ctx => {
    ctx.fetchJson.mockResolvedValue({
      tree: [
        { type: 'tree', path: 'chapters' },
        { type: 'blob', path: 'chapters/a.tex', sha: 'a' },
      ],
    })
    expect(
      await ctx.api.listBlobsAtCommit('token', 'owner/paper', 'commit')
    ).toEqual([{ path: 'chapters/a.tex', sha: 'a' }])
  })

  it('rejects submodules rather than silently dropping them from the snapshot', async ctx => {
    ctx.fetchJson.mockResolvedValue({
      tree: [
        {
          type: 'commit',
          mode: '160000',
          path: 'dependency',
          sha: 'submodule',
        },
      ],
    })
    await assert.rejects(
      ctx.api.listBlobsAtCommit('token', 'owner/paper', 'commit'),
      { status: 422 }
    )
  })

  it('rejects truncated trees rather than treating missing entries as deleted files', async ctx => {
    ctx.fetchJson.mockResolvedValue({ tree: [], truncated: true })
    await assert.rejects(
      ctx.api.listBlobsAtCommit('token', 'owner/paper', 'commit'),
      { status: 422 }
    )
    await assert.rejects(
      ctx.api.listBlobsAtCommit('token', 'owner/paper', 'commit', true),
      { status: 422 }
    )
  })

  it('preserves gitlinks, modes and sizes for dependency-aware callers', async ctx => {
    const tree = [
      { type: 'tree', path: 'vendor', sha: 'tree' },
      { type: 'commit', path: 'vendor/lib', sha: 'b'.repeat(40), mode: '160000' },
      { type: 'blob', path: '.gitmodules', sha: 'config', mode: '100644', size: 60 },
    ]
    ctx.fetchJson.mockResolvedValue({ tree })
    expect(await ctx.api.listBlobsAtCommit('owner-token', 'owner/paper', 'commit', true)).toEqual(tree)
  })
})
