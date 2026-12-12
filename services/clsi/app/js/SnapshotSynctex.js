import fs from 'node:fs/promises'
import Path from 'node:path'
import { gunzip } from 'node:zlib'
import { promisify } from 'node:util'

export const SNAPSHOT_METADATA = 'output.snapshot.json'
const MAX_METADATA_BYTES = 16 * 1024 * 1024
const unzip = promisify(gunzip)
const sourceRoot = '/compile'

function projectPath(path) {
  if (typeof path !== 'string' || !path || /[\x00-\x1f\x7f\\]/.test(path)) return null
  const normalized = Path.posix.normalize(path)
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || Path.posix.isAbsolute(normalized)) return null
  return normalized
}

// Match only files in this build's authoritative manifest, never the current
// project tree. Custom commands may change directory: relative inputs are usable
// only when the possible snapshot working directories agree on one source file.
export function mapInputs(text, resourcePaths, custom) {
  if (!text.startsWith('SyncTeX Version:1\n') || !text.includes('\nContent:\n')) {
    throw new Error('Invalid SyncTeX header')
  }
  const paths = new Set(resourcePaths)
  const directories = new Set(['.'])
  for (const path of paths) {
    let dir = Path.posix.dirname(path)
    while (dir !== '.') {
      directories.add(dir)
      dir = Path.posix.dirname(dir)
    }
  }
  const inputs = []
  let unmapped = false
  let probes = 0
  const seen = new Set()
  // Inputs opened on later pages can be declared after Content as well.
  for (const line of text.split('\n')) {
    const match = /^Input:\d+:(.+)$/.exec(line)
    if (!match || seen.has(match[1])) continue
    const input = match[1]
    seen.add(input)
    if (/[\x00-\x1f\x7f\\]/.test(input)) { unmapped = true; continue }
    const normalized = Path.posix.normalize(input)
    let candidates
    if (Path.posix.isAbsolute(normalized)) {
      // TeX distribution files are not project documents.
      if (!normalized.startsWith(`${sourceRoot}/`)) continue
      candidates = [normalized.slice(sourceRoot.length + 1)].filter(path => paths.has(path))
    } else {
      probes += custom ? directories.size : 1
      if (probes > 1000000) throw new Error('SyncTeX mapping work limit exceeded')
      candidates = [...new Set([...(custom ? directories : ['.'])]
        .map(dir => Path.posix.normalize(Path.posix.join(dir, input)))
        .filter(path => paths.has(path)))]
    }
    // TeX records its generated .aux bookkeeping as an Input too. It is not
    // an editor source and must not warn on every ordinary successful build.
    // A real manifest file with this suffix still follows normal mapping.
    if (!candidates.length && normalized.endsWith('.aux')) continue
    if (candidates.length === 1) inputs.push({ input, file: candidates[0] })
    else unmapped = true
  }
  if (!inputs.length) throw new Error('No unambiguous project inputs in SyncTeX')
  return { inputs, unmapped }
}

// The archive is not rewritten: its byte anchors and original input names stay
// intact. This server-created sidecar is outside the container's writable mounts.
export async function writeSnapshotMetadata(result, resourcePaths, custom) {
  const metadata = { version: 1, sourceRoot, inputs: [] }
  const archive = result.files.find(file => file.path === 'output.synctex.gz')
  if (archive) {
    try {
      const text = (await unzip(await fs.readFile(archive.file), { maxOutputLength: MAX_METADATA_BYTES })).toString('utf8')
      const mapping = mapInputs(text, resourcePaths, custom)
      metadata.inputs = mapping.inputs
      if (mapping.unmapped) result.warnings.push('synctex-unmapped-inputs')
    } catch {
      result.warnings.push('synctex-unavailable')
    }
  }
  const content = JSON.stringify(metadata)
  if (Buffer.byteLength(content) > MAX_METADATA_BYTES) {
    metadata.inputs = []
    result.warnings.push('synctex-unavailable')
  }
  const file = Path.join(Path.dirname(result.files[0].file), SNAPSHOT_METADATA)
  const data = JSON.stringify(metadata)
  await fs.writeFile(file, data, { flag: 'wx', mode: 0o660 })
  result.files.push({ path: SNAPSHOT_METADATA, file, size: Buffer.byteLength(data) })
}

export async function readSnapshotMetadata(directory) {
  const file = Path.join(directory, SNAPSHOT_METADATA)
  let content
  try {
    const stat = await fs.stat(file)
    if (!stat.isFile() || stat.size > MAX_METADATA_BYTES) throw new Error('Invalid snapshot metadata')
    content = await fs.readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null // legacy build
    throw error
  }
  const metadata = JSON.parse(content)
  if (metadata.version !== 1 || metadata.sourceRoot !== sourceRoot || !Array.isArray(metadata.inputs) ||
      !metadata.inputs.every(entry => typeof entry.input === 'string' &&
        !/[\x00-\x1f\x7f\\]/.test(entry.input) && projectPath(entry.file) === entry.file)) {
    throw new Error('Invalid snapshot metadata')
  }
  return metadata
}

export function inputForFile(metadata, filename) {
  const file = projectPath(filename)
  return metadata.inputs.find(entry => entry.file === file)?.input
}

export function fileForInput(metadata, input) {
  // Match recorded names, not basenames or suffixes from CLI output.
  const normalized = Path.posix.normalize(input)
  const candidates = new Set(metadata.inputs.filter(entry =>
    entry.input === input || Path.posix.normalize(entry.input) === normalized ||
    (!Path.posix.isAbsolute(entry.input) && Path.posix.resolve(sourceRoot, entry.input) === normalized)
  ).map(entry => entry.file))
  return candidates.size === 1 ? [...candidates][0] : undefined
}
