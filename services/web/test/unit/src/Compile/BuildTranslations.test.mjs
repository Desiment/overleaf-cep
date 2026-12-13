import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import translationsLoader from '../../../../frontend/translations-loader.js'

const localePath = locale => fileURLToPath(new URL(`../../../../locales/${locale}.json`, import.meta.url))
const english = JSON.parse(readFileSync(localePath('en'), 'utf8'))
const keys = Object.keys(english).filter(key => /^build_(scenarios|warning|command_failed)/.test(key))

describe('build scenario browser translations', () => {
  it.each(['en', 'ru'])('retains scenario labels and warnings in the %s bundle', async locale => {
    const bundle = await new Promise((resolve, reject) => {
      translationsLoader.call({
        resourcePath: localePath(locale),
        addDependency() {},
        async() {
          return (error, json) => error ? reject(error) : resolve(JSON.parse(json))
        },
      })
    })
    const translated = JSON.parse(readFileSync(localePath(locale), 'utf8'))
    expect(keys).toContain('build_scenarios_add')
    expect(keys).toContain('build_warning_synctex_missing')
    for (const key of keys) expect(bundle[key]).toBe(translated[key] || english[key])
  })
})
