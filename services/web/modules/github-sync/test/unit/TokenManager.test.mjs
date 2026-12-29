import { beforeEach, describe, expect, it, vi } from 'vitest'
import assert from 'node:assert/strict'

describe('GitHub token storage failures', () => {
  beforeEach(async ctx => {
    ctx.credentials = { findOne: vi.fn(), findOneAndUpdate: vi.fn(), deleteOne: vi.fn() }
    ctx.encryptor = { decryptToJson: vi.fn(), encryptJson: vi.fn() }
    vi.doMock('../../app/models/githubSyncUserCredentials.mjs', () => ({ GitHubSyncUserCredentials: ctx.credentials }))
    vi.doMock('../../app/src/AccessTokenEncryptorHelper.mjs', () => ({ AccessTokenEncryptor: ctx.encryptor }))
    vi.doMock('../../../../app/src/Features/Helpers/Mongo.mjs', () => ({ default: { normalizeQuery: query => query } }))
    ctx.errors = await import('../../app/src/GitSyncErrors.mjs')
    ctx.manager = (await import('../../app/src/TokenManager.mjs')).default
  })

  it('distinguishes missing credentials without deleting or replacing them', async ctx => {
    ctx.credentials.findOne.mockResolvedValue(null)
    await assert.rejects(ctx.manager.getUserToken('user'), ctx.errors.MissingTokenError)
    expect(ctx.encryptor.decryptToJson).not.toHaveBeenCalled()
    expect(ctx.credentials.deleteOne).not.toHaveBeenCalled()
    expect(ctx.credentials.findOneAndUpdate).not.toHaveBeenCalled()
  })

  it('distinguishes unreadable credentials and does not expose the original error', async ctx => {
    ctx.credentials.findOne.mockResolvedValue({ github: 'synthetic-ciphertext' })
    ctx.encryptor.decryptToJson.mockRejectedValue(new Error('sensitive-parser-details'))
    let error
    try { await ctx.manager.getUserToken('user') } catch (caught) { error = caught }
    expect(error).toBeInstanceOf(ctx.errors.TokenDecryptionError)
    expect(error).toBeInstanceOf(ctx.errors.InvalidTokenError)
    expect(ctx.errors.githubFailureReason(error)).toBe('token_decryption_failed')
    expect(JSON.stringify(error)).not.toContain('sensitive-parser-details')
    expect(ctx.credentials.deleteOne).not.toHaveBeenCalled()
    expect(ctx.credentials.findOneAndUpdate).not.toHaveBeenCalled()
  })

  it('returns a saved token without changing the credentials', async ctx => {
    ctx.credentials.findOne.mockResolvedValue({ github: 'synthetic-ciphertext' })
    ctx.encryptor.decryptToJson.mockResolvedValue('synthetic-token')
    expect(await ctx.manager.getUserToken('user')).toBe('synthetic-token')
    expect(ctx.credentials.findOneAndUpdate).not.toHaveBeenCalled()
  })

  it('persists an explicitly relinked token through the current encryptor', async ctx => {
    ctx.encryptor.encryptJson.mockResolvedValue('new-synthetic-ciphertext')
    await ctx.manager.saveUserToken('user', 'new-synthetic-token')
    expect(ctx.credentials.findOneAndUpdate).toHaveBeenCalledWith(
      { userId: 'user' }, { $set: { github: 'new-synthetic-ciphertext' } }, { upsert: true }
    )
  })

  it('does not mistake database failures for missing or rejected credentials', async ctx => {
    const error = new Error('database unavailable')
    ctx.credentials.findOne.mockRejectedValue(error)
    await assert.rejects(ctx.manager.getUserToken('user'), caught => caught === error)
    expect(ctx.errors.githubFailureReason(error)).toBe('unknown')
  })
})
