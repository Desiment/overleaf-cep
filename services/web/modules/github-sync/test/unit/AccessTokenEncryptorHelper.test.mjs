import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import Path from 'node:path'

const helpers = {
  GITHUB: () => import('../../app/src/AccessTokenEncryptorHelper.mjs'),
  ZOTERO: () => import('../../../../modules/zotero/app/src/AccessTokenEncryptorHelper.mjs'),
}

describe('GitHub and Zotero token cipher configuration', () => {
  beforeEach(ctx => {
    vi.doUnmock('../../app/src/AccessTokenEncryptorHelper.mjs')
    vi.doUnmock('../../../../modules/zotero/app/src/AccessTokenEncryptorHelper.mjs')
    ctx.directory = fs.mkdtempSync(Path.join(process.cwd(), '.token-config-test-'))
    ctx.file = Path.join(ctx.directory, 'shared.json')
    for (const prefix of ['', 'GITHUB_', 'ZOTERO_']) {
      for (const key of ['PASSWORD', 'LABEL', 'FILE']) {
        vi.stubEnv(`${prefix}TOKEN_CIPHER_${key}`, '')
      }
    }
    vi.stubEnv('TOKEN_CIPHER_FILE', ctx.file)
  })
  afterEach(ctx => {
    vi.unstubAllEnvs()
    fs.rmSync(ctx.directory, { recursive: true, force: true })
  })

  it('shares the persisted key across both integrations and fresh module instances', async ctx => {
    const github = (await helpers.GITHUB()).AccessTokenEncryptor
    const zotero = (await helpers.ZOTERO()).AccessTokenEncryptor
    const token = await github.encryptJson('synthetic-github-token')
    const zoteroToken = await zotero.encryptJson({ token: 'synthetic-zotero-token' })
    const original = fs.readFileSync(ctx.file)
    vi.resetModules()
    expect(await (await helpers.GITHUB()).AccessTokenEncryptor.decryptToJson(token)).toBe('synthetic-github-token')
    expect(await (await helpers.ZOTERO()).AccessTokenEncryptor.decryptToJson(zoteroToken)).toEqual({ token: 'synthetic-zotero-token' })
    expect(fs.readFileSync(ctx.file)).toEqual(original)
  })

  it.for(['GITHUB', 'ZOTERO'])('%s keeps service password/label precedence without creating a file', async (prefix, ctx) => {
    vi.stubEnv('TOKEN_CIPHER_PASSWORD', 'synthetic-common-password')
    vi.stubEnv('TOKEN_CIPHER_LABEL', 'common-v3')
    vi.stubEnv(`${prefix}_TOKEN_CIPHER_PASSWORD`, 'synthetic-service-password')
    vi.stubEnv(`${prefix}_TOKEN_CIPHER_LABEL`, 'service-v3')
    const encryptor = (await helpers[prefix]()).AccessTokenEncryptor
    const token = await encryptor.encryptJson('synthetic-token')
    expect(token.startsWith('service-v3:')).toBe(true)
    expect(fs.existsSync(ctx.file)).toBe(false)
    vi.resetModules()
    vi.stubEnv('TOKEN_CIPHER_PASSWORD', 'changed-common-password')
    expect(await (await helpers[prefix]()).AccessTokenEncryptor.decryptToJson(token)).toBe('synthetic-token')
  })

  it.for(['GITHUB', 'ZOTERO'])('%s supports the shared environment password without a file', async (prefix, ctx) => {
    vi.stubEnv('TOKEN_CIPHER_PASSWORD', 'synthetic-common-password')
    vi.stubEnv('TOKEN_CIPHER_LABEL', 'common-v3')
    const encryptor = (await helpers[prefix]()).AccessTokenEncryptor
    const token = await encryptor.encryptJson('synthetic-token')
    expect(token.startsWith('common-v3:')).toBe(true)
    expect(await encryptor.decryptToJson(token)).toBe('synthetic-token')
    expect(fs.existsSync(ctx.file)).toBe(false)
  })

  it.for(['GITHUB', 'ZOTERO'])('%s keeps the service file override', async (prefix, ctx) => {
    const file = Path.join(ctx.directory, `${prefix}.json`)
    vi.stubEnv(`${prefix}_TOKEN_CIPHER_FILE`, file)
    await (await helpers[prefix]()).AccessTokenEncryptor.encryptJson('synthetic-token')
    expect(fs.existsSync(file)).toBe(true)
    expect(fs.existsSync(ctx.file)).toBe(false)
  })

  it.for(['GITHUB', 'ZOTERO'])('%s does not leak malformed key contents or silently replace them', async (prefix, ctx) => {
    const contents = 'synthetic-sensitive-content-not-json'
    fs.writeFileSync(ctx.file, contents)
    const encryptor = (await helpers[prefix]()).AccessTokenEncryptor
    await assert.rejects(encryptor.encryptJson('synthetic-token'), error => {
      expect(error.message).toBe('Cannot load or create token cipher file')
      expect(JSON.stringify(error)).not.toContain(contents)
      return true
    })
    expect(JSON.stringify(ctx.logger.error.mock.calls)).not.toContain(contents)
    expect(fs.readFileSync(ctx.file, 'utf8')).toBe(contents)
  })
})
