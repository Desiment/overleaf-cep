// Explicit opt-in: imports one agreed repository into QA; never pushes to GitHub.
// No traces or screenshots: the account now has access to real repositories.
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'

const repository = process.env.QA_GITHUB_REPO
assert.ok(repository && /^[^/\s]+\/[^/\s]+$/.test(repository), 'Set QA_GITHUB_REPO to the agreed repository')
const branch = process.env.QA_GITHUB_BRANCH || 'main'
const recordPath = '/artifacts/github-import.json'
let previous
try { previous = JSON.parse(await fs.readFile(recordPath, 'utf8')) } catch (error) {
  if (error.code !== 'ENOENT') throw error
}
assert.ok(!previous?.projectId, 'An import is already recorded; reuse that project instead of importing again')
const { owner } = JSON.parse(await fs.readFile('/qa/accounts.json', 'utf8'))
const browser = await chromium.launch({ channel: 'chromium', headless: true, chromiumSandbox: true })
try {
  const context = await browser.newContext({ baseURL: 'http://overleaf.test', viewport: { width: 1440, height: 1000 } })
  const page = await context.newPage()
  page.setDefaultTimeout(30000)
  await page.goto('/login')
  await page.locator('input[name="email"]').fill(owner.email)
  await page.locator('input[name="password"]').fill(owner.password)
  await page.locator('button[type="submit"]').click()
  await page.waitForURL(/\/project$/)
  const connection = await context.request.get('/user/github-sync/status')
  assert.equal(connection.status(), 200)
  assert.equal(await connection.json(), true, 'Connect GitHub using the QA owner account first')
  console.log('PASS: QA owner GitHub connection')

  await page.getByRole('button', { name: /New project/i }).click()
  await page.getByText('Import from GitHub', { exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('#github-sync-repository').selectOption(repository)
  await dialog.locator('#github-sync-branch').selectOption(branch)
  const remoteBranches = await dialog.locator('#github-sync-branch option').evaluateAll(options => options.map(option => option.value).filter(Boolean))
  const pendingImport = page.waitForResponse(response => new URL(response.url()).pathname === '/project/new/github-sync' && response.request().method() === 'POST', { timeout: 240000 })
  await dialog.getByRole('button', { name: 'Import to Overleaf', exact: true }).click()
  const response = await pendingImport
  if (response.status() !== 200) {
    const body = await response.json().catch(() => ({}))
    throw new Error(`Import failed (HTTP ${response.status()}): ${body.message || 'no message'}`)
  }
  // The UI navigates as soon as it consumes the import response. Chromium can
  // discard that response body on navigation, so use the resulting editor URL.
  await page.waitForURL(/\/project\/[a-f0-9]{24}$/, { timeout: 60000 })
  const projectId = new URL(page.url()).pathname.split('/').pop()
  assert.match(projectId, /^[a-f0-9]{24}$/)
  const report = { repository, branch, projectId, remoteBranches, importedAt: new Date().toISOString() }
  // Persist the ID immediately: later UI failures must not cause duplicate imports.
  await fs.writeFile(recordPath, JSON.stringify(report, null, 2), { mode: 0o600 })
  console.log(`PASS: imported ${repository} (${branch}); project ${projectId}`)
  await page.locator('.cm-content').first().waitFor({ timeout: 60000 })
  const branchesResponse = await context.request.get(`/project/${projectId}/github-sync/branches`)
  assert.equal(branchesResponse.status(), 200)
  const branches = await branchesResponse.json()
  assert.equal(branches.linked, true)
  assert.equal(branches.currentBranch, branch)
  assert.ok(branches.branches.includes(branch))
  const stateResponse = await context.request.get(`/project/${projectId}/github-sync/state`)
  assert.equal(stateResponse.status(), 200)
  const state = await stateResponse.json()
  assert.equal(state.repoFullName, repository)
  assert.equal(state.hasIndependentBranches, true)
  assert.ok(state.lastSyncCommit)
  await fs.writeFile(recordPath, JSON.stringify({ ...report, baseline: state.lastSyncCommit, editorLoaded: true, branches: branches.branches }, null, 2), { mode: 0o600 })
  console.log(`PASS: editor, linked state, ${branches.branches.length} discoverable branches; baseline ${state.lastSyncCommit}`)
} finally {
  await browser.close()
}
