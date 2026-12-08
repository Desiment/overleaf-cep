import { beforeEach, describe, expect, it, vi } from 'vitest'
import assert from 'node:assert/strict'

describe('GitHub branch import API', () => {
  beforeEach(async ctx => {
    ctx.fetchJson = vi.fn()
    vi.doMock('@overleaf/settings', () => ({ default: {} }))
    vi.doMock('@overleaf/fetch-utils', () => ({
      fetchJson: ctx.fetchJson,
      fetchJsonWithResponse: vi.fn(),
      fetchStreamWithResponse: vi.fn(),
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
  })
})
