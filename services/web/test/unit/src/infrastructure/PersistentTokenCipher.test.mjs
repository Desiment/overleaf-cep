import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import Path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import AccessTokenEncryptor from '@overleaf/access-token-encryptor'
import { loadOrCreateTokenCipherData } from '../../../../app/src/infrastructure/PersistentTokenCipher.mjs'

const label = 'test-v3'

describe('persistent token cipher file', () => {
  beforeEach(ctx => {
    ctx.directory = fs.mkdtempSync(Path.join(process.cwd(), '.token-cipher-test-'))
    ctx.file = Path.join(ctx.directory, 'data', 'key.json')
  })
  afterEach(ctx => {
    vi.restoreAllMocks()
    fs.rmSync(ctx.directory, { recursive: true, force: true })
  })

  it('creates a private file and preserves tokens on subsequent loads', async ctx => {
    const data = loadOrCreateTokenCipherData(ctx.file, label)
    const encrypted = await new AccessTokenEncryptor(data).promises.encryptJson('synthetic-token')
    const before = fs.readFileSync(ctx.file)
    const reloaded = loadOrCreateTokenCipherData(ctx.file, 'different-v3')
    expect(await new AccessTokenEncryptor(reloaded).promises.decryptToJson(encrypted)).toBe('synthetic-token')
    expect(fs.readFileSync(ctx.file)).toEqual(before)
    expect(fs.statSync(ctx.file).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(Path.dirname(ctx.file))).toEqual(['key.json'])
  })

  it('preserves existing key rings including older labels', ctx => {
    fs.mkdirSync(Path.dirname(ctx.file))
    const data = { cipherLabel: label, cipherPasswords: {
      [label]: 'synthetic-current-password', 'old-v3': 'synthetic-old-password',
    } }
    fs.writeFileSync(ctx.file, JSON.stringify(data))
    expect(loadOrCreateTokenCipherData(ctx.file, label)).toEqual(data)
  })

  it('never replaces a malformed existing file', ctx => {
    fs.mkdirSync(Path.dirname(ctx.file))
    fs.writeFileSync(ctx.file, '{broken-json')
    expect(() => loadOrCreateTokenCipherData(ctx.file, label)).toThrow()
    expect(fs.readFileSync(ctx.file, 'utf8')).toBe('{broken-json')
    expect(fs.readdirSync(Path.dirname(ctx.file))).toEqual(['key.json'])
  })

  it('does not generate a key when reading fails for a reason other than absence', ctx => {
    const error = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => { throw error })
    const mkdir = vi.spyOn(fs, 'mkdirSync')
    expect(() => loadOrCreateTokenCipherData(ctx.file, label)).toThrow(error)
    expect(mkdir).not.toHaveBeenCalled()
  })

  it('publishes only a complete private file and reads a concurrent winner', ctx => {
    const winner = { cipherLabel: label, cipherPasswords: { [label]: 'synthetic-winning-password' } }
    vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
      expect(JSON.parse(fs.readFileSync(source, 'utf8')).cipherLabel).toBe(label)
      expect(fs.statSync(source).mode & 0o777).toBe(0o600)
      fs.writeFileSync(destination, JSON.stringify(winner), { flag: 'wx', mode: 0o600 })
      throw Object.assign(new Error('exists'), { code: 'EEXIST' })
    })
    expect(loadOrCreateTokenCipherData(ctx.file, label)).toEqual(winner)
    expect(fs.readdirSync(Path.dirname(ctx.file))).toEqual(['key.json'])
  })

  it('cleans up without publishing when writing the temporary file fails', ctx => {
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    })
    expect(() => loadOrCreateTokenCipherData(ctx.file, label)).toThrow('disk full')
    expect(fs.existsSync(ctx.file)).toBe(false)
    expect(fs.readdirSync(Path.dirname(ctx.file))).toEqual([])
  })

  it('fails closed and cleans up if atomic publication is not supported', ctx => {
    vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' })
    })
    expect(() => loadOrCreateTokenCipherData(ctx.file, label)).toThrow('unsupported')
    expect(fs.existsSync(ctx.file)).toBe(false)
    expect(fs.readdirSync(Path.dirname(ctx.file))).toEqual([])
  })

  it('concurrent independent runtimes use the same persisted key', async ctx => {
    const barrier = new SharedArrayBuffer(4)
    const moduleUrl = pathToFileURL(Path.resolve('app/src/infrastructure/PersistentTokenCipher.mjs')).href
    const fixture = pathToFileURL(Path.resolve('test/unit/src/infrastructure/fixtures/token-cipher-worker.mjs'))
    const workers = []
    const run = () => new Promise((resolve, reject) => {
      const worker = new Worker(fixture, { workerData: { file: ctx.file, label, barrier, moduleUrl } })
      workers.push(worker)
      let data
      worker.on('message', value => { data = value })
      worker.on('error', reject)
      worker.on('exit', code => code === 0 ? resolve(data) : reject(new Error(`Worker exit ${code}`)))
    })
    try {
      const [first, second] = await Promise.all([run(), run()])
      expect(first).toEqual(second)
      const reopened = new AccessTokenEncryptor(loadOrCreateTokenCipherData(ctx.file, label))
      for (const data of [first, second]) {
        const token = await new AccessTokenEncryptor(data).promises.encryptJson('synthetic-token')
        expect(await reopened.promises.decryptToJson(token)).toBe('synthetic-token')
      }
      expect(fs.readdirSync(Path.dirname(ctx.file))).toEqual(['key.json'])
    } finally {
      await Promise.all(workers.map(worker => worker.terminate()))
    }
  }, 20000)
})
