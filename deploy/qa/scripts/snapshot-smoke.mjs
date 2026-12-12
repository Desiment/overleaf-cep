// Run as www-data, with cwd /overleaf/services/clsi, inside the QA app only.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import Path from 'node:path'
import crypto from 'node:crypto'
import { runSnapshotBuild } from '/overleaf/services/clsi/app/js/SnapshotBuildRunner.js'
import CompileManager from '/overleaf/services/clsi/app/js/CompileManager.js'
import Settings from '/overleaf/libraries/settings/index.js'

assert.equal(process.env.ENABLE_SNAPSHOT_BUILDS, 'true')
assert.equal(process.env.OVERLEAF_APP_NAME, 'Overleaf isolated QA', 'Refuse non-QA instances')
assert.notEqual(process.getuid(), 0)
const sources = [
  { path: 'main.tex', content: '\\documentclass{article}\n\\begin{document}\nQA snapshot text.\n\\input{chapters/one.tex}\n\\end{document}\n' },
  { path: 'chapters/one.tex', content: 'Unique chapter text for navigation.\n' },
]
const base = {
  resources: sources, selectedFile: 'main.tex',
  configuration: { compiler: 'pdflatex', rootFile: 'main.tex', outputdir: '.', auxdir: '.' },
  compileGroup: 'standard', timeout: 30000,
}
const reports = []
async function build(name, changes = {}) {
  const projectId = crypto.randomBytes(12).toString('hex')
  const userId = crypto.randomBytes(12).toString('hex')
  const buildId = `${Date.now().toString(16)}-${crypto.randomBytes(8).toString('hex')}`
  const directory = Path.join(Settings.path.outputDir, `${projectId}-${userId}`, 'generated-files', buildId)
  const result = await runSnapshotBuild({ ...base, ...changes }, async result => {
    await fs.mkdir(directory, { recursive: true })
    for (const file of result.files) await fs.copyFile(file.file, Path.join(directory, file.path))
    return { status: result.status, warnings: result.warnings, error: result.error?.message }
  })
  const stdout = await fs.readFile(Path.join(directory, 'output.stdout'), 'utf8')
  const stderr = await fs.readFile(Path.join(directory, 'output.stderr'), 'utf8')
  reports.push({ name, ...result, projectId, userId, buildId })
  console.log(JSON.stringify({ name, ...result }))
  if (result.status === 'failure') console.log(stdout.slice(-3000), stderr.slice(-3000))
  return { ...result, directory, projectId, userId, buildId, stdout, stderr }
}

try {
  const standard = await build('standard latexmk')
  assert.equal(standard.status, 'success')
  assert.deepEqual(standard.warnings, [])
  const opts = { buildId: standard.buildId, snapshotBuild: true }
  const forward = await CompileManager.promises.syncFromCode(standard.projectId, standard.userId, 'main.tex', 3, 0, opts)
  assert.ok(forward.codePositions.length, 'Real synctex view returned no positions')
  const position = forward.codePositions[0]
  const reverse = await CompileManager.promises.syncFromPdf(standard.projectId, standard.userId, position.page, position.h, position.v, opts)
  assert.ok(reverse.pdfPositions.some(item => item.file === 'main.tex'), 'Real synctex edit did not return main.tex')
  console.log('PASS: real forward/reverse SyncTeX after snapshot disposal')

  const nested = await build('root latexmkrc and nested output directories', {
    resources: [...sources, { path: 'latexmkrc', content: "$out_dir = 'pdf';\n$aux_dir = 'aux';\n" }],
    configuration: { ...base.configuration, outputdir: 'pdf', auxdir: 'aux' },
  })
  assert.equal(nested.status, 'success')
  assert.deepEqual(nested.warnings, [])

  const customScript = `set -eu
[ "$#" -eq 3 ]
[ "$1" = main.tex ]
python3 -c 'import json,sys; assert json.loads(sys.argv[1])["compiler"] == "pdflatex"' "$2"
[ "$3" = /output ]
[ "$(pwd)" = /compile ]
[ "$(id -u)" -ne 0 ]
[ ! -e /var/run/docker.sock ]
[ ! -e /etc/overleaf/settings.js ]
[ -z "\${QA_SERVER_SENTINEL-}" ]
[ "$(ls /sys/class/net)" = lo ]
[ "$(cat /sys/fs/cgroup/memory.max)" = 1073741824 ]
[ "$(cat /sys/fs/cgroup/pids.max)" = 128 ]
for tool in make just latexmk synctex; do command -v "$tool"; done
printf 'QA argv and isolation checks passed\\n'
pdflatex -interaction=nonstopmode -halt-on-error -synctex=1 -jobname=output -output-directory="$3" "/compile/$1"
`
  const custom = await build('custom argv, tools, isolation and PDF', { script: customScript })
  assert.equal(custom.status, 'success')
  assert.deepEqual(custom.warnings, [])
  assert.match(custom.stdout, /QA argv and isolation checks passed/)

  const cwd = await build('custom cwd and nested source path', {
    resources: [{ path: 'chapters/main.tex', content: '\\documentclass{article}\n\\begin{document}\nNested source.\n\\end{document}\n' }],
    selectedFile: 'chapters/main.tex',
    configuration: { ...base.configuration, rootFile: 'chapters/main.tex' },
    script: 'set -eu\ncd chapters\npdflatex -interaction=nonstopmode -halt-on-error -synctex=1 -jobname=output -output-directory="$3" ./main.tex\n',
  })
  assert.equal(cwd.status, 'success')
  assert.deepEqual(cwd.warnings, [])
  const cwdForward = await CompileManager.promises.syncFromCode(cwd.projectId, cwd.userId, 'chapters/main.tex', 3, 0, { buildId: cwd.buildId, snapshotBuild: true })
  assert.ok(cwdForward.codePositions.length, 'Custom cwd source navigation is missing')

  const missing = await build('successful PDF without SyncTeX', { script: customScript.replace('-synctex=1', '-synctex=0') })
  assert.equal(missing.status, 'success')
  assert.ok(missing.warnings.includes('synctex-missing'))
  const failure = await build('nonzero exit after PDF', { script: `${customScript}\nexit 7\n` })
  assert.equal(failure.status, 'failure')
  await assert.rejects(fs.stat(Path.join(failure.directory, 'output.pdf')), { code: 'ENOENT' })

  const timeout = await build('process timeout', { script: 'sleep 30', timeout: 1000 })
  assert.equal(timeout.status, 'timeout')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(Object.assign(new Error('QA stop'), { terminated: true })), 1500)
  try {
    const stopped = await build('Stop', { script: 'sleep 30', signal: controller.signal })
    assert.equal(stopped.status, 'terminated')
  } finally { clearTimeout(timer) }
  console.log('PASS: snapshot smoke matrix')
  process.exitCode = 0
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  // This CLI uses service modules with long-lived timers; do not keep the QA
  // process alive after its awaited builds and writes have completed.
  console.log(JSON.stringify({ reports }))
  process.exit(process.exitCode || 0)
}
