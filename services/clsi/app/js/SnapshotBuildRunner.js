import fs from 'node:fs/promises'
import Path from 'node:path'
import Settings from '@overleaf/settings'
import { createBuildPlan } from './BuildPlan.js'
import { createBuildSnapshot, collectBuildOutput, collectBuildLog } from './BuildSnapshot.js'
import { buildSandboxOptions, runBuildSandbox } from './BuildSandbox.js'
import { writeSnapshotMetadata } from './SnapshotSynctex.js'

// Used by the gated snapshot compile adapter. `consume`
// must copy results to the normal output cache before this function returns.
export async function runSnapshotBuild(request, consume) {
  if (typeof consume !== 'function') throw new Error('Build output consumer is required')
  if (Settings.clsi?.dockerRunner !== true) throw new Error('Snapshot builds require sandboxed compiles')
  const plan = createBuildPlan({ ...request, resourcePaths: request.resources.map(resource => resource.path) })
  const snapshot = await createBuildSnapshot(Settings.path.compilesDir, request.resources, plan, request.signal)
  let cleanupSafe = true
  try {
    const timeout = request.timeout ?? 60000
    const options = buildSandboxOptions({ snapshot, plan, image: request.image, timeout, compileGroup: request.compileGroup })
    let output, failure
    try {
      output = await runBuildSandbox(options, timeout, request.signal)
    } catch (error) {
      if (error.cleanupUnsafe) {
        cleanupSafe = false
        throw error
      }
      failure = error
      output = error.output || {}
    }
    const logs = []
    for (const name of ['stdout', 'stderr']) {
      const text = output[name] || ''
      const file = Path.join(snapshot.results, `output.${name}`)
      await fs.writeFile(file, text, { flag: 'wx', mode: 0o660 })
      logs.push({ path: `output.${name}`, file, size: Buffer.byteLength(text) })
    }
    let result = { files: [], warnings: [] }
    try {
      const log = await collectBuildLog(snapshot, plan, Settings.maxUploadSize)
      if (log) logs.push(log)
    } catch {
      // A malformed optional log must not hide the command output or valid PDF.
      result.warnings.push('build-log-unavailable')
    }
    if (!failure) {
      try {
        const collected = await collectBuildOutput(snapshot, plan, Settings.maxUploadSize)
        result.files = collected.files
        result.warnings.push(...collected.warnings)
      } catch (error) {
        failure = error
      }
    }
    const completed = {
      status: failure ? failure.timedout ? 'timeout' : failure.terminated ? 'terminated' : 'failure' : 'success',
      error: failure,
      exitCode: failure?.code ?? output.exitCode,
      files: [...logs, ...result.files],
      warnings: result.warnings,
      // Stable paths inside every build container, not temporary host paths.
      sourceRoot: '/compile',
    }
    await writeSnapshotMetadata(completed, request.resources.map(resource => resource.path), Boolean(request.script))
    return await consume(completed)
  } finally {
    if (cleanupSafe) await snapshot.dispose()
  }
}
