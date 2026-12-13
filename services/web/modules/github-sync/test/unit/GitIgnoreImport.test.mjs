import { beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import archiver from 'archiver'
import Settings from '@overleaf/settings'
import assert from 'node:assert/strict'

async function withArchive(files, run) {
  const directory = await fs.mkdtemp(path.join(process.cwd(), '.gitignore-import-test-'))
  try {
    const source = path.join(directory, 'repo.zip')
    const destination = path.join(directory, 'extracted')
    const archive = archiver('zip')
    const written = pipeline(archive, createWriteStream(source))
    for (const [name, content] of Object.entries(files)) archive.append(content, { name })
    await archive.finalize()
    await written
    await run(source, destination)
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
}

describe('Git ignore files in project archives', () => {
  beforeEach(async ctx => {
    vi.doMock('@overleaf/settings', () => ({ default: {
      ...Settings, maxUploadSize: 20, maxEntitiesPerProject: 20,
    } }))
    ctx.archive = (await import('../../../../app/src/Features/Uploads/ArchiveManager.mjs')).default
    ctx.fileTypes = (await import('../../../../app/src/Features/Uploads/FileTypeManager.mjs')).default
  })

  it('extracts root/nested rules as editable files while retaining other archive filters', async ctx => {
    await withArchive({
      'repo/.gitignore': '*.aux', 'repo/chapters/.gitignore': '!keep.aux',
      'repo/main.tex': 'main', 'repo/main.aux': 'skip', 'repo/.git/config': 'skip',
      'repo/.gitmodules': '[submodule "lib"]\npath = vendor/lib\nurl = ../lib.git',
    }, async (source, destination) => {
      expect(await ctx.archive._isZipTooLarge(source)).toBe(false)
      await ctx.archive.promises.extractZipArchive(source, destination)
      for (const [name, content] of [['.gitignore', '*.aux'], ['chapters/.gitignore', '!keep.aux']]) {
        const file = path.join(destination, 'repo', name)
        expect(await fs.readFile(file, 'utf8')).toBe(content)
        expect((await ctx.fileTypes.promises.getType(name, file, null)).binary).toBe(false)
      }
      await assert.rejects(fs.stat(path.join(destination, 'repo/main.aux')), { code: 'ENOENT' })
      await assert.rejects(fs.stat(path.join(destination, 'repo/.git/config')), { code: 'ENOENT' })
      const modules = path.join(destination, 'repo/.gitmodules')
      expect(await fs.readFile(modules, 'utf8')).toContain('[submodule "lib"]')
      expect((await ctx.fileTypes.promises.getType('.gitmodules', modules, null)).binary).toBe(false)
    })
  })

  it('counts preserved ignore files toward the normal archive size limit', async ctx => {
    await withArchive({ 'repo/.gitignore': 'x'.repeat(121) }, async (source, destination) => {
      expect(await ctx.archive._isZipTooLarge(source)).toBe(true)
      await assert.rejects(ctx.archive.promises.extractZipArchive(source, destination), { message: 'zip_contents_too_large' })
    })
  })

  it('counts nested ignore files toward the normal archive entity limit', async ctx => {
    const files = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`repo/d${i}/.gitignore`, '']))
    await withArchive(files, async source => {
      expect(await ctx.archive._isZipTooLarge(source)).toBe(true)
    })
  })
})
