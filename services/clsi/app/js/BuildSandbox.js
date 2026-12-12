import Docker from 'dockerode'
import Path from 'node:path'
import crypto from 'node:crypto'
import Settings from '@overleaf/settings'
import { getContainerOptions } from './DockerOptions.js'

const RESOURCE_OVERRIDES = new Set([
  'HostConfig.Memory', 'HostConfig.MemorySwap', 'HostConfig.MemoryReservation',
  'HostConfig.NanoCpus', 'HostConfig.CpuPeriod', 'HostConfig.CpuQuota',
  'HostConfig.CpuShares', 'HostConfig.CpusetCpus', 'HostConfig.PidsLimit',
  'HostConfig.Ulimits', 'HostConfig.ShmSize',
])
const TEX_ENV = new Set(['TEXINPUTS', 'LUAINPUTS', 'BIBINPUTS', 'BSTINPUTS', 'openin_any', 'openout_any', 'max_print_line'])

export function buildSandboxOptions({ snapshot, plan, image, timeout = 60000, compileGroup }) {
  if (Settings.clsi?.dockerRunner !== true) throw new Error('Snapshot builds require sandboxed compiles; local execution is disabled')
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 600000) throw new Error('Invalid build timeout')
  if (Settings.allowedCompileGroups && !Settings.allowedCompileGroups.includes(compileGroup)) throw new Error('Compile group not allowed')
  const docker = Settings.clsi.docker
  image ??= docker.image
  if (typeof image !== 'string' || !image || (docker.allowedImages && !docker.allowedImages.includes(image))) {
    throw new Error('Build image not allowed')
  }
  const user = String(docker.user ?? '').split(':')[0]
  if (!user || user === 'root' || (/^\d+$/.test(user) && Number(user) === 0)) {
    throw new Error('Snapshot builds require a non-root image user')
  }
  // Fail closed rather than silently accepting a group that weakens isolation.
  for (const key of Object.keys(docker.compileGroupConfig?.[compileGroup] || {})) {
    if (!RESOURCE_OVERRIDES.has(key)) throw new Error(`Unsupported snapshot build override: ${key}`)
  }
  if (Settings.texliveImageNameOveride) image = `${Settings.texliveImageNameOveride}/${Path.basename(image)}`
  const directory = Path.resolve(snapshot.directory)
  if (Path.dirname(directory) !== Path.resolve(Settings.path.compilesDir) ||
      !/^snapshot-[A-Za-z0-9]+$/.test(Path.basename(directory))) {
    throw new Error('Build snapshot is outside the configured compile root')
  }
  const hostRoot = Settings.path.sandboxedCompilesHostDirCompiles
  if (typeof hostRoot !== 'string' || !Path.isAbsolute(hostRoot) || hostRoot.includes(':')) {
    throw new Error('Snapshot builds require an absolute host compile root')
  }
  const host = Path.join(hostRoot, Path.basename(directory))
  const volumes = {
    [Path.join(host, 'source')]: '/compile:rw',
    [Path.join(host, 'delivery')]: '/output:rw',
    [Path.join(host, 'control')]: '/runner:ro',
  }
  const options = getContainerOptions(plan.command, image, volumes, timeout, {}, compileGroup, null)
  if (!Number.isSafeInteger(options.HostConfig.Memory) || options.HostConfig.Memory <= 0) {
    throw new Error('Snapshot builds require a finite positive shared memory limit')
  }
  const environment = Object.fromEntries(options.Env.map(entry => {
    const split = entry.indexOf('=')
    return [entry.slice(0, split), entry.slice(split + 1)]
  }).filter(([key]) => key === 'PATH' || TEX_ENV.has(key)))
  environment.HOME = '/tmp'
  environment.CLSI = '1'
  if (Settings.texliveOpenoutAny) environment.openout_any = Settings.texliveOpenoutAny
  if (Settings.texliveMaxPrintLine) environment.max_print_line = Settings.texliveMaxPrintLine
  options.Env = Object.entries(environment).map(([key, value]) => `${key}=${value}`)
  options.Entrypoint = []
  options.name = `project-snapshot-${crypto.randomUUID()}`
  options.WorkingDir = '/compile'
  options.HostConfig.NetworkMode = 'none'
  options.HostConfig.ReadonlyRootfs = true
  options.HostConfig.Tmpfs = { '/tmp': 'rw,noexec,nosuid,nodev,size=65536k' }
  options.HostConfig.Init = true
  // No anonymous home volume, container reuse, arbitrary mounts or host env.
  delete options.Volumes
  return options
}

function outputBuffer() {
  const chunks = []
  let size = 0
  const limit = 2 * 1024 * 1024
  return {
    write(chunk) {
      const remaining = limit - size
      if (remaining <= 0) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      // Copy only the retained slice; a subarray would retain the entire input
      // buffer even when most of that chunk exceeds the log limit.
      chunks.push(Buffer.from(buffer.subarray(0, remaining)))
      size += Math.min(buffer.length, remaining)
    },
    text: () => Buffer.concat(chunks).toString('utf8'),
  }
}

// Resolves only after container removal. The caller must not read build outputs
// or remove the snapshot while a container can still write to its bind mounts.
export async function runBuildSandbox(options, timeout, signal) {
  const interruption = () => signal?.reason?.timedout || signal?.reason?.terminated
    ? signal.reason : Object.assign(new Error('Build stopped'), { terminated: true })
  if (signal?.aborted) throw interruption()
  const docker = new Docker()
  const stdout = outputBuffer(), stderr = outputBuffer()
  let container, stream, timer, stop
  try {
    container = await docker.createContainer(options)
    stream = await container.attach({ stdout: true, stderr: true, stream: true })
    const ended = new Promise((resolve, reject) => {
      stream.once('end', resolve)
      stream.once('error', reject)
    })
    docker.modem.demuxStream(stream, stdout, stderr)
    const interrupted = new Promise((resolve, reject) => {
      stop = () => reject(interruption())
      signal?.addEventListener('abort', stop, { once: true })
      timer = setTimeout(() => reject(Object.assign(new Error('Build timed out'), { timedout: true })), timeout)
    })
    const completion = (async () => {
      if (signal?.aborted) throw interruption()
      await container.start()
      const [result] = await Promise.all([container.wait(), ended])
      if (result.StatusCode !== 0) {
        throw Object.assign(new Error('Build process failed'), { code: result.StatusCode, terminated: result.StatusCode === 137 })
      }
      return { exitCode: result.StatusCode, stdout: stdout.text(), stderr: stderr.text() }
    })()
    // Handle a stream error even if start() failed before awaiting `ended`.
    ended.catch(() => {})
    return await Promise.race([completion, interrupted])
  } catch (error) {
    error.output = { stdout: stdout.text(), stderr: stderr.text() }
    throw error
  } finally {
    clearTimeout(timer)
    if (stop) signal?.removeEventListener('abort', stop)
    try {
      if (container) await container.remove({ force: true, v: true })
    } catch (cause) {
      // Do not collect outputs or delete the snapshot after failed removal.
      throw Object.assign(new Error('Could not remove build container', { cause }), { cleanupUnsafe: true })
    } finally {
      stream?.destroy()
    }
  }
}
