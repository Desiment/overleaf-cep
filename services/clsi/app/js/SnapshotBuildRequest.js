import Settings from '@overleaf/settings'
import { createBuildPlan } from './BuildPlan.js'
import { assertFullHistory } from './SnapshotResourceLoader.js'

export function validateSnapshotBuild(request, build) {
  if (
    Settings.enableSnapshotBuilds !== true ||
    Settings.clsi?.dockerRunner !== true
  ) {
    throw new Error('Snapshot builds are not enabled with sandboxed compiles')
  }
  if (
    !build ||
    typeof build !== 'object' ||
    Array.isArray(build) ||
    Object.keys(build).some(
      key => !['script', 'rootFile', 'outputdir', 'auxdir'].includes(key)
    )
  ) {
    throw new Error('Invalid snapshot build configuration')
  }
  assertFullHistory(request)
  if (
    request.resources?.length || request.filestoreBlobPrefix ||
    request.clsiPerfVariant || request.draft || request.png2pdf ||
    request.enableCheckpoint || request.check ||
    request.compileFromClsiCache || request.populateClsiCache
  ) {
    throw new Error(
      'Snapshot build request contains unsupported legacy compile options'
    )
  }
  if (
    !Number.isFinite(request.timeout) ||
    request.timeout <= 0 || request.timeout > 600000
  ) {
    throw new Error('Invalid snapshot build timeout')
  }
  const plan = createBuildPlan({
    selectedFile: request.rootResourcePath,
    configuration: { ...build, compiler: request.compiler },
    script: build.script,
    flags: request.flags,
  })
  const { rootFile, outputdir, auxdir } = plan.configuration
  return {
    rootFile, outputdir, auxdir,
    ...(build.script === undefined ? {} : { script: build.script }),
  }
}
