import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import Path from 'node:path'
import { checkBuildPath } from './BuildPlan.js'

// Resources must be a complete, authoritative snapshot, not an incremental
// ResourceWriter list or a walk of a directory used by an earlier compilation.
export async function createBuildSnapshot(root, resources, plan, signal) {
  signal?.throwIfAborted()
  const paths = new Set()
  for (const resource of resources) {
    checkBuildPath(resource.path)
    if (paths.has(resource.path) || (typeof resource.content !== 'string' && !Buffer.isBuffer(resource.content))) {
      throw new Error('Build snapshot requires unique paths and resolved file contents')
    }
    paths.add(resource.path)
  }
  if (!paths.has(plan.selectedFile) || !paths.has(plan.configuration.rootFile)) {
    throw new Error('Build snapshot does not contain the selected and root files')
  }
  const directory = await fs.mkdtemp(Path.join(root, 'snapshot-'))
  const snapshot = {
    directory,
    source: Path.join(directory, 'source'),
    delivery: Path.join(directory, 'delivery'),
    control: Path.join(directory, 'control'),
    results: Path.join(directory, 'results'),
    inputPaths: paths,
    dispose: () => fs.rm(directory, { recursive: true, force: true }),
  }
  try {
    // Bind-mounted writable directories follow CLSI's existing shared-group
    // ownership convention. The private parent is never mounted in the image.
    for (const dir of [snapshot.source, snapshot.delivery, snapshot.control, snapshot.results]) {
      await fs.mkdir(dir)
      await fs.chmod(dir, 0o770)
    }
    for (const { path, content } of resources) {
      signal?.throwIfAborted()
      const target = Path.join(snapshot.source, path)
      await fs.mkdir(Path.dirname(target), { recursive: true, mode: 0o770 })
      await fs.writeFile(target, content, { flag: 'wx', mode: 0o660 })
    }
    if (plan.script !== undefined) {
      await fs.writeFile(Path.join(snapshot.control, 'build.sh'), plan.script, { flag: 'wx', mode: 0o440 })
    }
    return snapshot
  } catch (error) {
    await snapshot.dispose()
    throw error
  }
}

export async function collectBuildLog(snapshot, plan, maxBytes = 50 * 1024 * 1024) {
  const custom = plan.script !== undefined
  const paths = custom ? ['output.log'] : [...new Set([
    Path.posix.join(plan.configuration.auxdir, 'output.log'),
    Path.posix.join(plan.configuration.outputdir, 'output.log'),
  ])]
  for (const path of paths) {
    if (!custom && snapshot.inputPaths.has(path)) continue
    try {
      return await copyResult(snapshot, custom ? snapshot.delivery : snapshot.source, path, 'output.log', maxBytes)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
}

async function copyResult(snapshot, root, relativePath, name, maxBytes) {
  checkBuildPath(relativePath)
  // Called only after container removal. Do not follow links or read special
  // files left by a build. Also check the mount root itself and every parent.
  let parent = root
  for (const part of ['', ...relativePath.split('/').slice(0, -1)]) {
    parent = Path.join(parent, part)
    if (!(await fs.lstat(parent)).isDirectory()) throw new Error('Build output parent is not a directory')
  }
  const file = await fs.open(Path.join(root, relativePath), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Build output must be a single-link regular file')
    if (stat.size === 0) throw new Error(`Build output ${name} is empty`)
    if (stat.size > maxBytes) throw new Error(`Build output ${name} exceeds the output size limit`)
    const destination = Path.join(snapshot.results, name)
    await fs.writeFile(destination, await file.readFile(), { flag: 'wx', mode: 0o660 })
    return { path: name, file: destination, size: stat.size }
  } finally {
    await file.close()
  }
}

export async function collectBuildOutput(snapshot, plan, maxBytes = 50 * 1024 * 1024) {
  const custom = plan.script !== undefined
  const { outputdir, auxdir } = plan.configuration
  const root = custom ? snapshot.delivery : snapshot.source
  const pdfPath = custom ? 'output.pdf' : Path.posix.join(outputdir, 'output.pdf')
  if (!custom && snapshot.inputPaths.has(pdfPath)) {
    throw new Error('Standard output.pdf conflicts with an input file; choose another outputdir')
  }
  let pdf
  try {
    pdf = await copyResult(snapshot, root, pdfPath, 'output.pdf', maxBytes)
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Build did not deliver output.pdf')
    throw error
  }
  const files = [pdf]
  const synctexPaths = custom ? ['output.synctex.gz'] : [...new Set([
    Path.posix.join(outputdir, 'output.synctex.gz'), Path.posix.join(auxdir, 'output.synctex.gz'),
  ])]
  for (const path of synctexPaths) {
    if (!custom && snapshot.inputPaths.has(path)) continue
    try {
      files.push(await copyResult(snapshot, root, path, 'output.synctex.gz', maxBytes))
      break
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  return { files, warnings: files.length === 1 ? ['synctex-missing'] : [] }
}
