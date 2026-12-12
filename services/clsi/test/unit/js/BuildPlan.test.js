import { describe, it, expect } from 'vitest'
import assert from 'node:assert/strict'
import { createBuildPlan } from '../../../app/js/BuildPlan.js'

const options = {
  selectedFile: 'chapters/with spaces.tex',
  configuration: { compiler: 'xelatex', rootFile: 'main.tex', outputdir: 'pdf', auxdir: 'aux' },
}

describe('isolated build command contract', () => {
  it('passes exactly three script arguments without modifying their contents', () => {
    const plan = createBuildPlan({ ...options, script: 'make "$1"\n' })
    expect(plan.command).toEqual(['/bin/sh', '/runner/build.sh', options.selectedFile,
      JSON.stringify(options.configuration), '/output'])
    expect(plan.script).toBe('make "$1"\n')
    expect(plan.cwd).toBe('/compile')
  })

  it('preserves literal placeholder text in user values', () => {
    const plan = createBuildPlan({ ...options, selectedFile: '$COMPILE_DIR.tex', script: 'just "$1"' })
    expect(plan.command[2]).toBe('$COMPILE_DIR.tex')
  })

  it('sets default standard output directories only without a root config', () => {
    const plan = createBuildPlan(options)
    expect(plan.command).toContain('-outdir=pdf')
    expect(plan.command).toContain('-auxdir=aux')
    expect(plan.command).toContain('-xelatex')
    expect(plan.command.at(-1)).toBe('./chapters/with spaces.tex')
    expect(plan.command).not.toContain('-cd')
    expect(plan.command).toContain('-jobname=output')
  })

  it.each(['latexmkrc', '.latexmkrc'])('does not override %s directory settings', config => {
    const plan = createBuildPlan({ ...options, resourcePaths: [config] })
    expect(plan.command.some(arg => /^-(outdir|auxdir)=/.test(arg))).toBe(false)
  })

  it('does not interpret a nested config as a root config', () => {
    expect(createBuildPlan({ ...options, resourcePaths: ['nested/latexmkrc'] }).command).toContain('-outdir=pdf')
  })

  it('only serializes build configuration, not unrelated project fields', () => {
    const plan = createBuildPlan({ ...options, script: 'true', configuration: {
      ...options.configuration, owner: 'not-build-configuration', tokens: { value: 'not-forwarded' },
    } })
    expect(JSON.parse(plan.command[3])).toEqual(options.configuration)
  })

  it('rejects invalid paths, compiler names and empty script definitions', () => {
    for (const selectedFile of ['', '/main.tex', '../main.tex', 'a/../main.tex', 'a\\b', 'a\0b']) {
      assert.throws(() => createBuildPlan({ ...options, selectedFile }))
    }
    assert.throws(() => createBuildPlan({ ...options, configuration: { ...options.configuration, compiler: 'other' } }))
    assert.throws(() => createBuildPlan({ ...options, configuration: { ...options.configuration, auxdir: '/tmp' } }))
    assert.throws(() => createBuildPlan({ ...options, script: '' }))
  })
})
