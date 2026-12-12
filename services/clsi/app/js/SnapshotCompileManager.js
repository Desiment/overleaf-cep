import Path from 'node:path'
import { validateSnapshotBuild } from './SnapshotBuildRequest.js'
import { loadSnapshotResources } from './SnapshotResourceLoader.js'
import { runSnapshotBuild } from './SnapshotBuildRunner.js'
import OutputCacheManager from './OutputCacheManager.js'
import { SNAPSHOT_METADATA } from './SnapshotSynctex.js'

const active = new Map()

export function isSnapshotBuildRunning(compileName) {
  return active.has(compileName)
}

export function stopSnapshotBuild(compileName) {
  active.get(compileName)?.abort(
    Object.assign(new Error('Build stopped'), { terminated: true })
  )
}

// CompileManager owns the ordinary project/user lock and concurrency limit.
export async function compileSnapshot(
  compileName, request, outputDir, stats, timings
) {
  const build = validateSnapshotBuild(request, request.build)
  const controller = new AbortController()
  active.set(compileName, controller)
  const started = Date.now()
  // Match the existing lock's maximum process time plus resource-loading grace.
  const timer = setTimeout(() => {
    controller.abort(Object.assign(new Error('Build timed out'), { timedout: true }))
  }, request.timeout + 120000)
  try {
    request.metricsOpts.compile = 'snapshot'
    stats.isInitialCompile = 1
    const { resources, baseHistoryVersion } = await loadSnapshotResources(
      request, controller.signal
    )
    timings.sync = Date.now() - started
    controller.signal.throwIfAborted()
    const compileStarted = Date.now()
    return await runSnapshotBuild({
      resources,
      selectedFile: request.rootResourcePath,
      configuration: { ...build, compiler: request.compiler },
      script: build.script,
      stopOnFirstError: request.stopOnFirstError,
      flags: request.flags,
      timeout: request.timeout,
      image: request.imageName,
      compileGroup: request.compileGroup,
      signal: controller.signal,
    }, async result => {
      timings.compile = Date.now() - compileStarted
      const outputStarted = Date.now()
      const files = result.files.map(({ path, size }) => ({
        path, type: Path.extname(path).slice(1), size,
      }))
      // Only the runner's unmounted, validated results directory is exposed to
      // the ordinary cache. Never pass the source tree to output discovery.
      const resultsDir = Path.dirname(result.files[0].file)
      const cached = await OutputCacheManager.promises.saveOutputFiles(
        { request, stats, timings }, files, resultsDir, outputDir
      )
      timings.output = Date.now() - outputStarted
      // Cache writes must drain before the lock can be released. A Stop or
      // timeout received while waiting must still win over successful execution.
      const interruption = controller.signal.aborted
        ? controller.signal.reason : null
      let status = result.status === 'timeout' ? 'timedout' : result.status
      if (interruption) status = interruption.timedout ? 'timedout' : 'terminated'
      return {
        ...cached,
        outputFiles: cached.outputFiles.filter(file => file.path !== SNAPSHOT_METADATA),
        status,
        error: interruption?.message || result.error?.message,
        warnings: result.warnings,
        snapshotBuild: true,
        baseHistoryVersion,
      }
    })
  } finally {
    clearTimeout(timer)
    active.delete(compileName)
    timings.compileE2E = Date.now() - started
  }
}
