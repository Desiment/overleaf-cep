import { beforeEach, afterEach, describe, it, expect } from 'vitest'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import Path from 'node:path'
import os from 'node:os'
import { gzipSync } from 'node:zlib'
import { mapInputs, inputForFile, fileForInput, writeSnapshotMetadata, readSnapshotMetadata, SNAPSHOT_METADATA } from '../../../app/js/SnapshotSynctex.js'
import SynctexOutputParser from '../../../app/js/SynctexOutputParser.js'

const archive = inputs => `SyncTeX Version:1\n${inputs.map((input, i) => `Input:${i + 1}:${input}`).join('\n')}\nOutput:pdf\nContent:\n!123\nPostamble:\nCount:0\n`

describe('snapshot SyncTeX mapping', () => {
  beforeEach(async ctx => { ctx.dir = await fs.mkdtemp(Path.join(os.tmpdir(), 'snapshot-synctex-')) })
  afterEach(async ctx => { await fs.rm(ctx.dir, { recursive: true, force: true }) })

  it('maps standard root-relative, absolute, dotted and dependency inputs without changing the archive', () => {
    const mapping = mapInputs(archive(['./main.tex', '/compile/chapters/./one.tex', '/compile/vendor/lib.tex', '/texlive/article.cls']), ['main.tex', 'chapters/one.tex', 'vendor/lib.tex'], false)
    expect(mapping.unmapped).toBe(false)
    expect(mapping.inputs).toEqual([
      { input: './main.tex', file: 'main.tex' },
      { input: '/compile/chapters/./one.tex', file: 'chapters/one.tex' },
      { input: '/compile/vendor/lib.tex', file: 'vendor/lib.tex' },
    ])
    expect(inputForFile(mapping, 'chapters/./one.tex')).toBe('/compile/chapters/./one.tex')
    expect(fileForInput(mapping, '/compile/chapters/one.tex')).toBe('chapters/one.tex')
    expect(fileForInput(mapping, '/compile/main.tex')).toBe('main.tex')
    expect(inputForFile(mapping, '../main.tex')).toBeUndefined()
  })

  it('resolves a unique custom subdirectory input but never chooses between duplicate basenames', () => {
    const mapping = mapInputs(archive(['./main.tex', './unique.tex', '/compile/main.tex']), ['main.tex', 'chapter/main.tex', 'chapter/unique.tex'], true)
    expect(mapping.unmapped).toBe(true)
    expect(mapping.inputs).toEqual([
      { input: './unique.tex', file: 'chapter/unique.tex' },
      { input: '/compile/main.tex', file: 'main.tex' },
    ])
    expect(inputForFile(mapping, 'chapter/main.tex')).toBeUndefined()
    expect(fileForInput(mapping, 'unrecorded/main.tex')).toBeUndefined()
  })

  it('does not navigate to external or generated files absent from the source snapshot', () => {
    const mapping = mapInputs(archive(['/compile/main.tex', '/compile/generated.tex', '/compile/../outside.tex']), ['main.tex'], false)
    const output = 'Output:output.pdf\nInput:/compile/main.tex\nLine:8\nColumn:2\nOutput:output.pdf\nInput:/compile/../outside.tex\nLine:1\n'
    expect(SynctexOutputParser.parseEditOutput(output, '/compile', input => fileForInput(mapping, input)))
      .toEqual([{ file: 'main.tex', line: 8, column: 2 }])
  })

  it('includes source declarations added after the content header', () => {
    const text = archive(['/compile/main.tex']) + 'Input:2:/compile/later.tex\n'
    expect(mapInputs(text, ['main.tex', 'later.tex'], false).inputs).toHaveLength(2)
  })

  it('ignores generated auxiliary bookkeeping recorded by real TeX, without hiding unmapped sources', () => {
    for (const custom of [false, true]) {
      const inputs = ['/compile/./main.tex', '/compile/./output.aux', './output.aux', '/compile/tracked.aux']
      const mapping = mapInputs(archive(inputs), ['main.tex', 'tracked.aux'], custom)
      expect(mapping.unmapped).toBe(false)
      expect(mapping.inputs.map(entry => entry.file)).toEqual(['main.tex', 'tracked.aux'])
      expect(fileForInput(mapping, '/compile/output.aux')).toBeUndefined()
      expect(mapInputs(archive([...inputs, '/compile/generated.tex']), ['main.tex', 'tracked.aux'], custom).unmapped).toBe(true)
    }
  })

  it('ignores generated Memoize and XSIM bookkeeping but still maps supplied files', () => {
    for (const custom of [false, true]) {
      const inputs = ['/compile/main.tex', '/compile/build/main.mmz.log', './build/main.xsim', '/compile/tracked.xsim', '/compile/tracked.mmz.log']
      const sources = ['main.tex', 'tracked.xsim', 'tracked.mmz.log']
      const mapping = mapInputs(archive(inputs), sources, custom)
      expect(mapping.unmapped).toBe(false)
      expect(mapping.inputs.map(entry => entry.file)).toEqual(sources)
      expect(fileForInput(mapping, '/compile/build/main.mmz.log')).toBeUndefined()
      expect(fileForInput(mapping, './build/main.xsim')).toBeUndefined()
      expect(mapInputs(archive([...inputs, '/compile/generated.tex']), sources, custom).unmapped).toBe(true)
    }
    expect(mapInputs(archive(['./main.xsim', '/compile/main.tex']), ['main.tex', 'a/main.xsim', 'b/main.xsim'], true).unmapped).toBe(true)
  })

  it('persists and reloads the mapping alongside immutable artifacts', async ctx => {
    const bytes = gzipSync(archive(['/compile/main.tex']))
    const file = Path.join(ctx.dir, 'output.synctex.gz')
    await fs.writeFile(file, bytes)
    const result = { files: [{ path: 'output.synctex.gz', file }], warnings: [] }
    await writeSnapshotMetadata(result, ['main.tex'], true)
    const mapping = await readSnapshotMetadata(ctx.dir)
    expect(inputForFile(mapping, 'main.tex')).toBe('/compile/main.tex')
    expect(await fs.readFile(file)).toEqual(bytes)
    expect(result.warnings).toEqual([])
    expect(result.files[1].path).toBe(SNAPSHOT_METADATA)
  })

  it('retains a build marker and warns instead of failing a PDF with malformed SyncTeX', async ctx => {
    const file = Path.join(ctx.dir, 'output.synctex.gz')
    await fs.writeFile(file, 'not a gzip archive')
    const result = { files: [{ path: 'output.synctex.gz', file }], warnings: [] }
    await writeSnapshotMetadata(result, ['main.tex'], false)
    expect(result.warnings).toEqual(['synctex-unavailable'])
    expect((await readSnapshotMetadata(ctx.dir)).inputs).toEqual([])
  })

  it('treats a missing sidecar as legacy but rejects corrupt metadata', async ctx => {
    expect(await readSnapshotMetadata(ctx.dir)).toBeNull()
    await fs.writeFile(Path.join(ctx.dir, SNAPSHOT_METADATA), JSON.stringify({ version: 1, sourceRoot: '/compile', inputs: [{ input: 'main.tex', file: '../other/main.tex' }] }))
    await assert.rejects(readSnapshotMetadata(ctx.dir), /Invalid snapshot metadata/)
  })

  it('bounds decompression without turning a successful PDF into a failed build', async ctx => {
    const file = Path.join(ctx.dir, 'output.synctex.gz')
    await fs.writeFile(file, gzipSync(Buffer.alloc(16 * 1024 * 1024 + 1, 'x')))
    const result = { status: 'success', files: [{ path: 'output.synctex.gz', file }], warnings: [] }
    await writeSnapshotMetadata(result, ['main.tex'], false)
    expect(result.status).toBe('success')
    expect(result.warnings).toEqual(['synctex-unavailable'])
    expect((await readSnapshotMetadata(ctx.dir)).inputs).toEqual([])
  })
})
