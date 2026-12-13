import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'

const accounts = JSON.parse(await fs.readFile('/qa/accounts.json', 'utf8'))
const browser = await chromium.launch({ channel: 'chromium', headless: true, chromiumSandbox: true })
const context = await browser.newContext({ baseURL: process.env.QA_BASE_URL || 'http://overleaf.test', viewport: { width: 1440, height: 1000 } })
const page = await context.newPage()
page.setDefaultTimeout(30000)
const errors = []
const compileResults = []
page.on('pageerror', error => errors.push(error.message))
page.on('response', async response => {
  if (/\/project\/[a-f0-9]+\/compile$/.test(new URL(response.url()).pathname) && response.request().method() === 'POST') {
    try { compileResults.push(await response.json()) } catch { /* Report missing results below. */ }
  }
})

try {
  await page.goto('/login')
  await page.locator('input[name="email"]').fill(accounts.owner.email)
  await page.locator('input[name="password"]').fill(accounts.owner.password)
  await page.locator('button[type="submit"]').click()
  await page.waitForURL(/\/project$/)
  // Traces are private QA artifacts; never trace the password entry itself.
  await context.tracing.start({ screenshots: true, snapshots: true })
  await page.getByRole('button', { name: /New project/i }).click()
  await page.getByText('Blank project', { exact: true }).click()
  const createDialog = page.getByRole('dialog')
  await createDialog.locator('input[type="text"]').fill(`QA builds ${Date.now()}`)
  await createDialog.getByRole('button', { name: 'Create', exact: true }).click()
  await page.waitForURL(/\/project\/[a-f0-9]+$/)
  await page.locator('.cm-content[contenteditable="true"]').waitFor()
  const compileButton = page.getByRole('button', { name: /Recompile|Compile$/ }).first()
  await compileButton.waitFor()
  await page.screenshot({ path: '/artifacts/editor-initial.png', fullPage: true })
  const initialUrl = page.url()
  const projectId = initialUrl.split('/').pop()
  await compileButton.click({ button: 'right' })
  const dialog = page.getByRole('dialog')
  await dialog.locator('#build-scenario-selection').waitFor()
  assert.equal(await dialog.locator('#build-scenario-selection').inputValue(), 'standard')
  await page.screenshot({ path: '/artifacts/scenarios.png', fullPage: true })
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  const responsePromise = page.waitForResponse(response => new URL(response.url()).pathname === `/project/${projectId}/compile` && response.request().method() === 'POST', { timeout: 90000 })
  await compileButton.click()
  const result = await (await responsePromise).json()
  assert.equal(result.status, 'success', JSON.stringify(result))
  assert.equal(result.snapshotBuild, true)
  assert.ok(result.outputFiles.some(file => file.path === 'output.pdf'))
  await page.locator('div[data-page-number] canvas').first().waitFor({ timeout: 30000 })
  await page.screenshot({ path: '/artifacts/editor-pdf.png', fullPage: true })
  await fs.writeFile('/artifacts/build-ui.json', JSON.stringify({
    projectId, status: 'passed', compileCount: compileResults.length,
    snapshotBuild: result.snapshotBuild, warnings: result.warnings, pageErrors: errors,
  }, null, 2))
  assert.deepEqual(errors, [])
  console.log('PASS: UI login, create project, right-click scenarios, real snapshot compile and PDF')
} catch (error) {
  await page.screenshot({ path: '/artifacts/build-ui-failure.png', fullPage: true }).catch(() => {})
  await fs.writeFile('/artifacts/build-ui-failure.txt', `${error.stack}\n${errors.join('\n')}`)
  throw error
} finally {
  await context.tracing.stop({ path: '/artifacts/build-ui-trace.zip' }).catch(() => {})
  await browser.close()
}
