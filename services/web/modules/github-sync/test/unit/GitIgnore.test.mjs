import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createGitIgnore } from '../../app/src/GitIgnore.mjs'

describe('Git ignore rules', () => {
  it('distinguishes directories from files without changing file matching', async () => {
    const ignores = await createGitIgnore(['.gitignore'], async () => 'build/\n')
    expect(ignores('build')).toBe(false)
    expect(ignores('build', true)).toBe(true)
    expect(ignores('build/main.tex')).toBe(true)
  })
  it('matches Git for nested rules, negations, directory exclusions, escaping and case', async () => {
    const rules = {
      '.gitignore': '*.aux\n/build/\ncache/\n!cache/keep.tex\n*.tmp\n/only-root.tex\n\\#draft\n\\!draft\nspace\\ \n*.LOG\n',
      'chapters/.gitignore': '!keep.aux\n/local.tex\n!reopen.tmp/\n',
      'chapters/reopen.tmp/.gitignore': '*.tex\n!keep.tex\n',
      'cache/.gitignore': '!keep.tex\n',
    }
    const paths = [
      '.gitignore', 'main.tex', 'main.aux', 'a.LOG', 'a.log',
      'build/main.tex', 'chapters/build/main.tex', 'cache/keep.tex',
      'only-root.tex', 'chapters/only-root.tex', 'chapters/local.tex',
      'chapters/deep/local.tex', 'chapters/keep.aux', 'chapters/deep/keep.aux',
      'chapters/drop.aux', 'chapters/reopen.tmp/drop.tex',
      'chapters/reopen.tmp/keep.tex', 'chapters/reopen.tmp/main.md',
      'other.tmp/main.tex', '#draft', '!draft', 'space ',
    ]
    const ignores = await createGitIgnore(Object.keys(rules), async file => Buffer.from(rules[file]))
    const directory = await fs.mkdtemp(path.join(process.cwd(), '.gitignore-test-'))
    try {
      execFileSync('git', ['init', '-q', directory])
      for (const [file, text] of Object.entries(rules)) {
        await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true })
        await fs.writeFile(path.join(directory, file), text)
      }
      await fs.writeFile(path.join(directory, '.git/empty-excludes'), '')
      const output = execFileSync('git', [
        '-c', 'core.excludesFile=.git/empty-excludes', '-c', 'core.ignoreCase=false',
        'check-ignore', '--no-index', '--stdin', '-z',
      ], { cwd: directory, input: paths.join('\0') + '\0', encoding: 'utf8' })
      const expected = new Set(output.split('\0').filter(Boolean))
      for (const file of paths) expect(ignores(file), file).toBe(expected.has(file))
      // Cache and traversal order must not affect the answer.
      for (const file of paths.toReversed()) expect(ignores(file), file).toBe(expected.has(file))
    } finally {
      await fs.rm(directory, { recursive: true, force: true })
    }
  })
})
