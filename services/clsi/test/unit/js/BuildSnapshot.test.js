import { beforeEach, afterEach, describe, it, expect } from 'vitest'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import Path from 'node:path'
import os from 'node:os'
import { createBuildSnapshot, collectBuildOutput } from '../../../app/js/BuildSnapshot.js'
import { createBuildPlan } from '../../../app/js/BuildPlan.js'

describe('isolated build snapshots and delivery', () => {
  beforeEach(async ctx => {
    ctx.root = await fs.mkdtemp(Path.join(os.tmpdir(), 'build-snapshot-test-'))
    ctx.resources = [{ path: 'main.tex', content: 'unpublished edits' },
      { path: 'vendor/lib/lib.sty', content: Buffer.from('pinned dependency') },
      { path: '.gitignore', content: '*' }, { path: 'Makefile', content: 'all:\n\ttrue\n' }]
    ctx.plan = createBuildPlan({ selectedFile: 'main.tex', configuration: {} })
  })
  afterEach(async ctx => fs.rm(ctx.root, { recursive: true, force: true }))

  it('materializes complete independent snapshots, including ignored and dependency files', async ctx => {
    const first = await createBuildSnapshot(ctx.root, ctx.resources, ctx.plan)
    const second = await createBuildSnapshot(ctx.root, ctx.resources, ctx.plan)
    expect(first.directory).not.toBe(second.directory)
    for (const { path, content } of ctx.resources) {
      expect(await fs.readFile(Path.join(first.source, path))).toEqual(Buffer.from(content))
    }
    await fs.writeFile(Path.join(first.source, 'main.tex'), 'build-local change')
    expect(await fs.readFile(Path.join(second.source, 'main.tex'), 'utf8')).toBe('unpublished edits')
    expect(ctx.resources[0].content).toBe('unpublished edits')
    expect(await fs.readdir(first.delivery)).toEqual([])
    await first.dispose()
    await assert.rejects(fs.stat(first.directory), { code: 'ENOENT' })
  })

  it('stores the script outside the project tree and preserves project files with similar names', async ctx => {
    const plan = createBuildPlan({ selectedFile: 'main.tex', configuration: {}, script: 'make "$1"' })
    const snapshot = await createBuildSnapshot(ctx.root, [...ctx.resources, { path: 'build.sh', content: 'project script' }], plan)
    expect(await fs.readFile(Path.join(snapshot.control, 'build.sh'), 'utf8')).toBe(plan.script)
    expect(await fs.readFile(Path.join(snapshot.source, 'build.sh'), 'utf8')).toBe('project script')
  })

  it('rejects an incomplete manifest and duplicate paths before creating a snapshot', async ctx => {
    for (const resources of [[], [...ctx.resources, ctx.resources[0]], [{ path: 'main.tex', url: 'https://example.invalid' }]]) {
      await assert.rejects(createBuildSnapshot(ctx.root, resources, ctx.plan))
      expect(await fs.readdir(ctx.root)).toEqual([])
    }
  })

  it('collects only explicitly named outputs and warns when SyncTeX is absent', async ctx => {
    const snapshot = await createBuildSnapshot(ctx.root, ctx.resources, ctx.plan)
    await fs.writeFile(Path.join(snapshot.source, 'output.pdf'), '%PDF-test')
    await fs.writeFile(Path.join(snapshot.source, 'unrelated.pdf'), 'not selected')
    const result = await collectBuildOutput(snapshot, ctx.plan)
    expect(result.files.map(file => file.path)).toEqual(['output.pdf'])
    expect(result.warnings).toEqual(['synctex-missing'])
  })

  it('does not accept an input PDF as a new standard build result', async ctx => {
    const snapshot = await createBuildSnapshot(ctx.root, [...ctx.resources, { path: 'output.pdf', content: 'old PDF' }], ctx.plan)
    await assert.rejects(collectBuildOutput(snapshot, ctx.plan), /input file/)
  })

  it('requires the custom script to deliver output.pdf, without selecting another PDF', async ctx => {
    const plan = createBuildPlan({ selectedFile: 'main.tex', configuration: {}, script: 'true' })
    const snapshot = await createBuildSnapshot(ctx.root, ctx.resources, plan)
    await fs.writeFile(Path.join(snapshot.source, 'output.pdf'), 'not delivered')
    await fs.writeFile(Path.join(snapshot.delivery, 'other.pdf'), 'not selected')
    await assert.rejects(collectBuildOutput(snapshot, plan), /output.pdf/)
    await fs.writeFile(Path.join(snapshot.delivery, 'output.pdf'), '%PDF-test')
    await fs.writeFile(Path.join(snapshot.delivery, 'output.synctex.gz'), 'archive bytes')
    const result = await collectBuildOutput(snapshot, plan)
    expect(result.files.map(file => file.path)).toEqual(['output.pdf', 'output.synctex.gz'])
    expect(result.warnings).toEqual([])
  })

  it('uses the configured standard directories and rejects empty PDF output', async ctx => {
    const plan = createBuildPlan({ selectedFile: 'main.tex', configuration: { outputdir: 'pdf', auxdir: 'aux' } })
    const snapshot = await createBuildSnapshot(ctx.root, ctx.resources, plan)
    await fs.mkdir(Path.join(snapshot.source, 'pdf'))
    await fs.mkdir(Path.join(snapshot.source, 'aux'))
    await fs.writeFile(Path.join(snapshot.source, 'pdf/output.pdf'), '')
    await assert.rejects(collectBuildOutput(snapshot, plan), /empty/)
    await fs.writeFile(Path.join(snapshot.source, 'pdf/output.pdf'), '%PDF-test')
    await fs.writeFile(Path.join(snapshot.source, 'aux/output.synctex.gz'), 'archive bytes')
    expect((await collectBuildOutput(snapshot, plan)).warnings).toEqual([])
  })

  it('enforces the output size bound before copying a result', async ctx => {
    const snapshot = await createBuildSnapshot(ctx.root, ctx.resources, ctx.plan)
    await fs.writeFile(Path.join(snapshot.source, 'output.pdf'), '%PDF-test')
    await assert.rejects(collectBuildOutput(snapshot, ctx.plan, 2), /size limit/)
    expect(await fs.readdir(snapshot.results)).toEqual([])
  })

  it('cleans a partially materialized snapshot when manifest paths conflict', async ctx => {
    await assert.rejects(createBuildSnapshot(ctx.root, [...ctx.resources, { path: 'main.tex/child', content: 'invalid' }], ctx.plan))
    expect(await fs.readdir(ctx.root)).toEqual([])
  })
})
