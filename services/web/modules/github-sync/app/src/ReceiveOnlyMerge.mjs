import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import path from 'node:path'
import { gitBlobHash } from './SnapshotFiles.mjs'

const execFileAsync = promisify(execFile)

function conflict(filePath) {
  return Object.assign(
    new Error(
      `Cannot receive incompatible changes in ${filePath}. Local work is unchanged; ask a user with GitHub publication access to sync and resolve the conflict.`
    ),
    { status: 409, code: 'GITHUB_CONTENT_CONFLICT' }
  )
}

// Plan everything before applying it. This path has no GitHub write calls.
export async function mergeForReceive({
  base,
  local,
  remote,
  renames,
  readBase,
  readLocal,
  readRemote,
  tempRoot,
  collectConflicts = false,
}) {
  const localPaths = { ...local }
  const basePaths = { ...base }
  const originalPaths = new Map()
  for (const { from, to } of renames) {
    if (!(from in localPaths) || to in localPaths) throw conflict(from)
    localPaths[to] = localPaths[from]
    basePaths[to] = basePaths[from]
    delete localPaths[from]
    delete basePaths[from]
    originalPaths.set(to, from)
  }

  const hashes = { ...remote }
  const contents = new Map()
  const conflicts = []
  const paths = new Set([
    ...Object.keys(basePaths),
    ...Object.keys(localPaths),
    ...Object.keys(remote),
  ])
  for (const filePath of paths) {
    try {
      const b = basePaths[filePath]
      const l = localPaths[filePath]
      const r = remote[filePath]
      if (l === r || l === b) continue
      const originalPath = originalPaths.get(filePath) || filePath
      if (r === b) {
        if (l === undefined) delete hashes[filePath]
        else {
          hashes[filePath] = l
          contents.set(filePath, await readLocal(originalPath))
        }
        continue
      }
      // Both sides changed. Delete/edit and binary conflicts are not merged.
      if (b === undefined || l === undefined || r === undefined)
        throw conflict(filePath)
      const buffers = await Promise.all([
        readLocal(originalPath),
        readBase(originalPath),
        readRemote(filePath),
      ])
      if (buffers.some(buffer => buffer.includes(0))) throw conflict(filePath)
      const directory = await fs.mkdtemp(path.join(tempRoot, 'github-receive-'))
      let merged
      try {
        const names = ['local', 'base', 'remote'].map(name =>
          path.join(directory, name)
        )
        await Promise.all(names.map((name, i) => fs.writeFile(name, buffers[i])))
        try {
          // git is already part of the CE image. No repository, hooks, remote,
          // shell interpolation, or temporary GitHub branch is involved here.
          const { stdout } = await execFileAsync(
            'git',
            ['merge-file', '-p', ...names],
            {
              cwd: directory,
              encoding: 'buffer',
              maxBuffer: 64 * 1024 * 1024,
              timeout: 30_000,
            }
          )
          merged = stdout
        } catch (error) {
          if (typeof error.code === 'number' && error.code > 0)
            throw conflict(filePath)
          throw error
        }
      } finally {
        await fs.rm(directory, { recursive: true, force: true })
      }
      hashes[filePath] = gitBlobHash(merged)
      contents.set(filePath, merged)
    } catch (error) {
      if (!collectConflicts || error.code !== 'GITHUB_CONTENT_CONFLICT') throw error
      conflicts.push(filePath)
      // Only an unresolved proposal on a temporary GitHub branch. The caller must
      // never publish this unresolved choice to the target or apply it locally.
      const localHash = localPaths[filePath]
      if (localHash === undefined) delete hashes[filePath]
      else {
        hashes[filePath] = localHash
        contents.set(filePath, await readLocal(originalPaths.get(filePath) || filePath))
      }
    }
  }
  return { hashes, contents, ...(collectConflicts ? { conflicts } : {}) }
}
