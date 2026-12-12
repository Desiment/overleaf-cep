import { chromium } from 'playwright'
import fs from 'node:fs/promises'
import assert from 'node:assert/strict'

const baseURL = process.env.QA_BASE_URL || 'http://overleaf.test'
const browser = await chromium.launch({ channel: 'chromium', headless: true, chromiumSandbox: true })
const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 1000 } })
const page = await context.newPage()
const errors = []
page.on('pageerror', error => errors.push(error.message))
try {
  const response = await page.goto('/login', { waitUntil: 'networkidle' })
  assert.equal(response.status(), 200)
  assert.ok(await page.locator('input[type="password"]').count(), 'Login password field is missing')
  await page.screenshot({ path: '/artifacts/login.png', fullPage: true })
  await page.goto('chrome://sandbox')
  const sandbox = await page.locator('body').innerText()
  assert.match(sandbox, /Seccomp-BPF sandbox\s+Yes/)
  assert.match(sandbox, /Layer 1 Sandbox\s+Namespace/)
  assert.match(sandbox, /PID namespaces\s+Yes/)
  assert.match(sandbox, /Network namespaces\s+Yes/)
  await fs.writeFile('/artifacts/browser-smoke.json', JSON.stringify({
    browser: browser.version(), login: 'passed', sandbox, pageErrors: errors,
  }, null, 2))
  assert.deepEqual(errors, [])
  console.log('PASS: real login page, screenshot, Chromium namespace and seccomp sandboxes')
} finally {
  await browser.close()
}
