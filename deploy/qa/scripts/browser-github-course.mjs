// Reuse the recorded course import. Navigate two branches and compile one file.
// This does not publish to GitHub. Never record traces of this real-repository QA.
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'

const reportPath = '/artifacts/github-import.json'
const report = JSON.parse(await fs.readFile(reportPath, 'utf8'))
const { owner } = JSON.parse(await fs.readFile('/qa/accounts.json', 'utf8'))
assert.equal(report.repository, process.env.QA_GITHUB_REPO, 'Explicitly confirm the recorded repository')
const branches = (process.env.QA_GITHUB_BRANCHES || 'week-08,week-09').split(',')
const source = process.env.QA_COURSE_SOURCE || 'src/seminars/seminar-01.tex'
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
  // Select an image before opening the editor: reloading it mid-build leaves
  // its automatic initial compile running and can race the manual compile.
  if (process.env.QA_TEX_IMAGE) {
    const projectId = report.materialized?.[branches.at(-1)]?.projectId
    assert.ok(projectId, 'Import the target branch before changing its QA image')
    const csrf = await page.locator('meta[name="ol-csrfToken"]').getAttribute('content')
    const response = await context.request.post(`/project/${projectId}/settings`, {
      headers: { 'X-Csrf-Token': csrf },
      data: { imageName: process.env.QA_TEX_IMAGE },
    })
    assert.equal(response.status(), 204, 'QA TeX image selection should save')
  }
  await page.goto(`/project/${report.projectId}`)
  report.materialized ||= { main: { projectId: report.projectId, baseline: report.baseline } }
  for (const branch of branches) {
    if (!await page.locator('#github-project-branch').isVisible()) {
      await page.getByRole('tab', { name: 'Integrations', exact: true }).click()
    }
    await page.locator('#github-project-branch').selectOption(branch)
    const previousUrl = page.url()
    await page.getByRole('button', { name: 'Change branch', exact: true }).click()
    await page.waitForURL(url => url.href !== previousUrl && /\/project\/[a-f0-9]{24}$/.test(url.pathname), { timeout: 240000 })
    const projectId = new URL(page.url()).pathname.split('/').pop()
    if (report.materialized[branch]) {
      assert.equal(projectId, report.materialized[branch].projectId, 'Navigation must reuse the existing branch project')
    }
    const response = await context.request.get(`/project/${projectId}/github-sync/state`)
    assert.equal(response.status(), 200)
    const state = await response.json()
    assert.equal(state.defaultBranchName, branch)
    assert.equal(state.repoFullName, report.repository)
    report.materialized[branch] = { projectId, baseline: state.lastSyncCommit }
    await fs.writeFile(reportPath, JSON.stringify(report, null, 2), { mode: 0o600 })
    await page.locator('.cm-content').first().waitFor({ timeout: 60000 })
    console.log(`PASS: branch navigation/import ${branch}; project ${projectId}`)
  }

  // Open the target through the ordinary file tree.
  if (!await page.locator('.entity-name').getByText(source.split('/')[0], { exact: true }).isVisible()) {
    await page.getByRole('tab', { name: 'File tree', exact: true }).click()
  }
  const parts = source.split('/')
  for (const name of parts.slice(0, -1)) {
    const folder = page.getByRole('treeitem', { name, exact: true })
    if (await folder.getAttribute('aria-expanded') === 'false') {
      await folder.locator('.entity-name').getByText(name, { exact: true }).click()
    }
  }
  for (const name of parts.slice(-1)) {
    await page.locator('.entity-name').getByText(name, { exact: true }).click()
  }
  await page.locator('.cm-content[contenteditable="true"]').waitFor()
  const projectId = new URL(page.url()).pathname.split('/').pop()
  const compileButton = page.getByRole('button', { name: /Recompile|Compile$/ }).first()
  await compileButton.waitFor({ timeout: 180000 })
  const settingsRequest = page.waitForResponse(r => new URL(r.url()).pathname === `/project/${projectId}/build-scenarios` && r.request().method() === 'GET')
  await compileButton.click({ button: 'right' })
  const settingsResponse = await settingsRequest
  assert.equal(settingsResponse.status(), 200, 'Build scenario settings should load')
  assert.equal((await settingsResponse.json()).canEdit, true, 'Owner should be able to edit shared scenarios')
  const dialog = page.getByRole('dialog')
  await dialog.locator('#build-scenario-selection').waitFor()
  await dialog.getByRole('button', { name: 'Add scenario', exact: true }).waitFor()
  assert.equal(await dialog.getByText(/^build_scenarios_/).count(), 0, 'Build scenario labels should be translated')
  const name = 'Course just build (no solutions)'
  const existing = dialog.locator('#build-scenario-edit option').filter({ hasText: name })
  if (await existing.count()) {
    await dialog.locator('#build-scenario-edit').selectOption(await existing.getAttribute('value'))
  } else {
    await dialog.getByRole('button', { name: 'Add scenario', exact: true }).click()
  }
  await dialog.locator('#build-scenario-name').fill(name)
  await dialog.locator('#build-scenario-script').fill(`set -eu
chmod u+x scripts/tex-target.sh
# LuaTeX 1.18 records PGF fading forms as duplicate page 1 entries in SyncTeX.
# Disable preamble recording in this disposable snapshot only. Do not add a
# newline: the editor's source line numbers must remain unchanged.
python3 - "$1" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1])
p.write_bytes(b'\\\\synctex=0\\\\AtBeginDocument{\\\\synctex=1}' + p.read_bytes())
PY
just build "$1" --no-solutions -interaction=nonstopmode -halt-on-error -synctex=1
base=$(basename "$1" .tex)
cp "project/build/$base.pdf" "$3/output.pdf"
if [ -f "project/build/$base.synctex.gz" ]; then
  cp "project/build/$base.synctex.gz" "$3/output.synctex.gz"
fi
`)
  const scenarioId = await dialog.locator('#build-scenario-edit').inputValue()
  const saveButton = dialog.getByRole('button', { name: 'Save', exact: true })
  if (await saveButton.isEnabled()) {
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/project/${projectId}/build-scenarios` && r.request().method() === 'PUT')
    await saveButton.click()
    assert.equal((await saved).status(), 200)
  }
  if (await dialog.locator('#build-scenario-selection').inputValue() !== scenarioId) {
    const selected = page.waitForResponse(r => new URL(r.url()).pathname === `/project/${projectId}/build-scenarios/selection` && r.request().method() === 'POST')
    await dialog.locator('#build-scenario-selection').selectOption(scenarioId)
    assert.equal((await selected).status(), 200)
  }
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  const compiled = page.waitForResponse(r => new URL(r.url()).pathname === `/project/${projectId}/compile` && !new URL(r.url()).searchParams.has('auto_compile') && r.request().method() === 'POST', { timeout: 180000 })
  await compileButton.click()
  const response = await compiled
  const result = await response.json()
  await fs.writeFile('/artifacts/github-course-build.json', JSON.stringify(result, null, 2), { mode: 0o600 })
  console.log(JSON.stringify({ status: result.status, snapshotBuild: result.snapshotBuild, warnings: result.warnings, files: result.outputFiles?.map(f => f.path) }))
  if (result.status !== 'success') {
    for (const file of (result.outputFiles || []).filter(file => /^output\.(stdout|stderr)$/.test(file.path))) {
      const output = await context.request.get(file.url)
      const text = await output.text()
      await fs.writeFile(`/artifacts/course-${file.path}`, text, { mode: 0o600 })
      console.log(`${file.path}:\n${text.slice(-3500)}`)
    }
  }
  assert.equal(result.status, 'success', 'See private github-course-build.json and compile output for details')
  assert.equal(result.snapshotBuild, true)
  assert.deepEqual(result.warnings, [], 'Course build should have usable SyncTeX without bookkeeping warnings')
  await page.locator('div[data-page-number] canvas').first().waitFor({ timeout: 30000 })
  console.log('PASS: course custom scenario and rendered PDF')
  const pdf = result.outputFiles.find(file => file.path === 'output.pdf')
  assert.ok(pdf?.build)
  const editorId = response.request().postDataJSON().editorId
  assert.ok(editorId)
  const common = { buildId: pdf.build, editorId, snapshotBuild: 'true' }
  if (result.clsiServerId) common.clsiserverid = result.clsiServerId
  const forwardParams = new URLSearchParams({ ...common, file: source, line: '30', column: '0' })
  const forward = await context.request.get(`/project/${projectId}/sync/code?${forwardParams}`)
  assert.equal(forward.status(), 200)
  const positions = (await forward.json()).pdf
  assert.ok(positions.length, 'Forward SyncTeX should locate the course source')
  const position = positions[0]
  const reverseParams = new URLSearchParams({
    ...common, page: String(position.page),
    h: String(position.h + Math.min(position.width / 2, 80)),
    v: String(position.v - position.height / 2),
  })
  const reverse = await context.request.get(`/project/${projectId}/sync/pdf?${reverseParams}`)
  assert.equal(reverse.status(), 200)
  const code = (await reverse.json()).code
  assert.ok(code.some(item => item.file === source && item.line > 0), 'Reverse SyncTeX must return the course source, not a PGF library')
  console.log(`PASS: course forward/reverse SyncTeX; ${JSON.stringify(code)}`)
} finally {
  await browser.close()
}
