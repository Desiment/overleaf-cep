import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import Path from 'node:path'
import { Readable } from 'node:stream'
import { gitBlobHash } from '../../app/src/SnapshotFiles.mjs'

const rootSha = 'a'.repeat(40), dependencySha = 'b'.repeat(40), nestedSha = 'c'.repeat(40)
const blob = (path, content) => ({ path, sha: gitBlobHash(content), size: Buffer.byteLength(content), type: 'blob', mode: '100644' })
const link = (path, sha) => ({ path, sha, type: 'commit', mode: '160000' })

describe('Pinned GitHub dependency graph', () => {
  beforeEach(async ctx => {
    ctx.directory = await fs.mkdtemp(Path.join(process.cwd(), '.submodule-test-'))
    ctx.config = '[submodule "package"]\n path = vendor/package\n url = ../private-package.git\n'
    ctx.contents = {
      'owner/main': { '.gitmodules': ctx.config },
      'owner/private-package': { 'package.sty': 'package bytes', '.gitignore': '*.aux' },
    }
    ctx.trees = {
      'owner/main': [blob('.gitmodules', ctx.config), link('vendor/package', dependencySha)],
      'owner/private-package': Object.entries(ctx.contents['owner/private-package']).map(([p,c]) => blob(p,c)),
    }
    ctx.api = {
      listBlobsAtCommit: vi.fn(async (_token, repo) => ctx.trees[repo]),
      getBlobStream: vi.fn(async (_token, repo, _sha, path) => Readable.from([Buffer.from(ctx.contents[repo][path])])),
    }
    vi.doMock('../../app/src/GitHubApiClient.mjs', () => ({ default: ctx.api }))
    ctx.module = await import('../../app/src/SubmoduleTree.mjs')
    ctx.tokenFor = vi.fn().mockResolvedValue('owner-token')
    ctx.resolve = overrides => ctx.module.resolveSubmoduleTree({
      token: 'initiator-token', repo: 'owner/main', commit: rootSha,
      entries: ctx.trees['owner/main'], tokenFor: ctx.tokenFor,
      tempRoot: ctx.directory, maxFiles: 50, maxBytes: 10000, ...overrides,
    })
  })
  afterEach(async ctx => fs.rm(ctx.directory, { recursive: true, force: true }))

  it('uses the pinned commit and owner credential, keeping linked-file provenance', async ctx => {
    const plan = await ctx.resolve()
    expect(plan.roots).toEqual(['vendor/package'])
    expect(ctx.tokenFor).toHaveBeenCalledWith('owner/private-package', dependencySha)
    expect(ctx.api.listBlobsAtCommit).toHaveBeenCalledWith('owner-token', 'owner/private-package', dependencySha, true)
    expect(plan.files.get('vendor/package/package.sty')).toEqual({
      hash: gitBlobHash('package bytes'), content: Buffer.from('package bytes'),
      linkedFileData: { provider: 'github_submodule', repo: 'owner/private-package', commit: dependencySha,
        path: 'package.sty', submodulePath: 'vendor/package' },
    })
    expect(plan.files.has('vendor/package/.gitignore')).toBe(true)
  })

  it('recursively resolves nested GitHub dependencies relative to their own repository', async ctx => {
    const config = '[submodule "nested"]\npath = nested\nurl = ../shared.git\n'
    ctx.contents['owner/private-package']['.gitmodules'] = config
    ctx.trees['owner/private-package'].push(blob('.gitmodules', config), link('nested', nestedSha))
    ctx.contents['owner/shared'] = { 'shared.tex': 'shared' }
    ctx.trees['owner/shared'] = [blob('shared.tex', 'shared')]
    const plan = await ctx.resolve()
    expect(plan.modules.map(m => m.path)).toEqual(['vendor/package', 'vendor/package/nested'])
    expect(plan.files.get('vendor/package/nested/shared.tex').linkedFileData.commit).toBe(nestedSha)
  })

  it('fails the whole plan when a pinned dependency cannot be read', async ctx => {
    ctx.api.listBlobsAtCommit.mockRejectedValue(new Error('Owner has no access'))
    await assert.rejects(ctx.resolve(), /Owner has no access/)
  })

  it('rejects cycles and depth, entity and byte limits', async ctx => {
    await assert.rejects(ctx.resolve({ maxDepth: 1 }), /deeply nested/)
    await assert.rejects(ctx.resolve({ maxFiles: 2 }), /limit/)
    await assert.rejects(ctx.resolve({ maxBytes: 1 }), /limit/)
    const config = '[submodule "back"]\npath = back\nurl = ../main.git\n'
    ctx.contents['owner/private-package']['.gitmodules'] = config
    ctx.trees['owner/private-package'].push(blob('.gitmodules', config), link('back', rootSha))
    await assert.rejects(ctx.resolve(), /Cyclic/)
  })

  it('does not silently accept symlinks or bytes that differ from the pinned tree', async ctx => {
    ctx.trees['owner/private-package'][0].mode = '120000'
    await assert.rejects(ctx.resolve(), /Symlinks/)
    ctx.trees['owner/private-package'][0].mode = '100644'
    ctx.contents['owner/private-package']['package.sty'] = 'changed bytes'
    await assert.rejects(ctx.resolve(), /size changed|does not match/)
  })

  it('supports GitHub HTTPS, SSH and relative addresses without using Git transports', ctx => {
    for (const url of ['https://github.com/org/library.git', 'git@github.com:org/library.git', 'ssh://git@github.com/org/library.git']) {
      expect(ctx.module.resolveSubmoduleRepo(url, 'owner/main')).toBe('org/library')
    }
    expect(ctx.module.resolveSubmoduleRepo('../library.git', 'owner/main')).toBe('owner/library')
    expect(() => ctx.module.resolveSubmoduleRepo('https://example.invalid/org/library', 'owner/main')).toThrow(/Only GitHub/)
  })

  it('delegates quoted subsection syntax to Git and rejects duplicate module paths', async ctx => {
    const parsed = await ctx.module.parseGitmodules('[submodule "with spaces"]\npath = "vendor/with spaces"\nurl = ../lib.git\n', ctx.directory)
    expect(parsed.get('vendor/with spaces')).toBe('../lib.git')
    await assert.rejects(ctx.module.parseGitmodules(ctx.config + '[submodule "other"]\npath = vendor/package\nurl = ../other.git\n', ctx.directory), /duplicate submodule path/)
  })
})
