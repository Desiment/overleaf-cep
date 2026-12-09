import HistoryManager from './HistoryManager.mjs'
import api from './GitHubApiClient.mjs'
import { createGitIgnore } from './GitIgnore.mjs'
import { snapshotHashes } from './SnapshotFiles.mjs'

export async function readSnapshotFile(projectId, version, path, entry) {
  if (typeof entry?.data?.content === 'string') return Buffer.from(entry.data.content, 'utf8')
  return Buffer.from(await HistoryManager.getProjectFileBuffer(projectId, version, path), 'base64')
}

export async function readGitFile(token, repoFullName, commit, path) {
  const stream = await api.getBlobStream(token, repoFullName, commit, path)
  const chunks = []
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks)
}

export async function getGitBlobMap(token, repoFullName, commit) {
  const blobs = await api.listBlobsAtCommit(token, repoFullName, commit)
  return Object.fromEntries(blobs.map(({ path, sha }) => [path, sha]))
}

export async function buildFilePolicy({ snapshot, baseline, base, unimportedPaths, readLocal, readBase }) {
  // Infer old import omissions once, then retain explicit knowledge separately
  // from receive-only snapshots. Never reinterpret an unpublished deletion as
  // an import omission after lastSyncVersion advances.
  const omitted = (unimportedPaths ?? Object.keys(base).filter(path => !Object.hasOwn(baseline, path)))
    .filter(path => Object.hasOwn(base, path) && !Object.hasOwn(baseline, path) && !Object.hasOwn(snapshot, path))
  const omittedSet = new Set(omitted)
  const ignores = await createGitIgnore(
    [...Object.keys(snapshot), ...omitted],
    path => omittedSet.has(path) ? readBase(path) : readLocal(path)
  )
  const hashes = snapshotHashes(snapshot)
  const preserved = {}
  for (const path of Object.keys(hashes)) {
    if (!Object.hasOwn(base, path) && ignores(path)) {
      preserved[path] = hashes[path]
      delete hashes[path]
    }
  }
  for (const path of omitted) hashes[path] = base[path]
  return { hashes, preserved, unimportedPaths: omitted }
}

export async function loadFilePolicy({
  token, projectId, repoFullName, baseCommit, currentVersion, lastSyncVersion,
  unimportedPaths, snapshot, base,
}) {
  snapshot ??= await HistoryManager.getProjectSnapshot(projectId, currentVersion)
  base ??= await getGitBlobMap(token, repoFullName, baseCommit)
  const baseline = currentVersion === lastSyncVersion ? snapshot
    : await HistoryManager.getProjectSnapshot(projectId, lastSyncVersion)
  const policy = await buildFilePolicy({
    snapshot, baseline, base, unimportedPaths,
    readLocal: path => readSnapshotFile(projectId, currentVersion, path, snapshot[path]),
    readBase: path => readGitFile(token, repoFullName, baseCommit, path),
  })
  return { ...policy, snapshot, base }
}

// Plan before any editor operation. A remotely added tracked file must not
// overwrite different ignored local content, including file/directory clashes.
export function preserveLocalFiles(hashes, preserved) {
  const result = { ...hashes }
  for (const [path, hash] of Object.entries(preserved)) {
    const collision = Object.keys(hashes).some(remotePath =>
      (remotePath === path && hashes[path] !== hash) ||
      remotePath.startsWith(path + '/') || path.startsWith(remotePath + '/')
    )
    if (collision) {
      throw Object.assign(new Error(`GitHub changes would overwrite ignored local file ${path}. Move or rename it before Sync.`), { status: 409 })
    }
    result[path] = hash
  }
  return result
}
