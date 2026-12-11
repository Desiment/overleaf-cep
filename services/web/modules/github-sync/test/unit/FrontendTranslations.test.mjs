import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import translationsLoader from '../../../../frontend/translations-loader.js'

const webRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const readLocale = locale =>
  JSON.parse(
    readFileSync(path.join(webRoot, 'locales', `${locale}.json`), 'utf8')
  )

function readSources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const filename = path.join(directory, entry.name)
    if (entry.isDirectory()) return readSources(filename)
    return /\.[jt]sx?$/.test(filename) ? [readFileSync(filename, 'utf8')] : []
  })
}

const english = readLocale('en')
const sources = readSources(
  path.join(webRoot, 'modules/github-sync/frontend/js')
)
sources.push(...readSources(path.join(webRoot, 'frontend/js/features/file-view')))
// Match module-specific locale literals, including both arms of conditional
// t() arguments. The ordinary JSDOM bootstrap loads unfiltered locale JSON.
const keys = Object.keys(english).filter(
  key =>
    key.includes('github') &&
    sources.some(
      source => source.includes(`'${key}'`) || source.includes(`"${key}"`)
    )
)

function loadBrowserLocale(locale) {
  return new Promise((resolve, reject) => {
    translationsLoader.call({
      resourcePath: path.join(webRoot, 'locales', `${locale}.json`),
      addDependency() {},
      async() {
        return (error, json) =>
          error ? reject(error) : resolve(JSON.parse(json))
      },
    })
  })
}

describe('GitHub frontend translation bundle', () => {
  it.each(['en', 'ru', 'de'])(
    'includes module keys in the %s browser dictionary',
    async locale => {
      expect(keys).toEqual(
        expect.arrayContaining([
          'github_branch',
          'github_branch_navigation_description',
          'github_receive_only',
          'github_graph_auth',
          'github_graph_unavailable',
          'github_submodule_imported',
          'github_submodule_readonly',
        ])
      )
      const bundle = await loadBrowserLocale(locale)
      expect(keys.filter(key => !Object.hasOwn(bundle, key))).toEqual([])
      const translated = readLocale(locale)
      for (const key of keys) {
        expect(bundle[key], `${locale}: ${key}`).toBe(
          translated[key] || english[key]
        )
      }
    }
  )
})
