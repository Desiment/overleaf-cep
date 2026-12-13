import { basename, dirname, normalize } from 'node:path/posix'
import { Readable } from 'node:stream'
import api from './GitHubApiClient.mjs'
import HistoryManager from './HistoryManager.mjs'
import { entryHash } from './SnapshotFiles.mjs'
import EditorController from '../../../../app/src/Features/Editor/EditorController.mjs'
import ProjectEntityHandler from '../../../../app/src/Features/Project/ProjectEntityHandler.mjs'
import UpdateMerger from '../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs'

export function assertPath(path) {
  if (
    !path ||
    path.includes('\0') ||
    normalize(path) !== path ||
    path.startsWith('/') ||
    path.startsWith('../')
  ) {
    throw Object.assign(new Error(`Unsupported GitHub file path: ${path}`), {
      status: 422,
    })
  }
}

export async function getRenames(token, repoFullName, fromCommit, toCommit) {
  if (!fromCommit || fromCommit === toCommit) return []
  const files = await api.compareCommits(
    token,
    repoFullName,
    fromCommit,
    toCommit
  )
  return files
    .filter(file => file.status === 'renamed')
    .map(file => ({
      from: file.previous_filename,
      to: file.filename,
    }))
}

export async function applySnapshot({
  token,
  userId,
  projectId,
  repoFullName,
  commit,
  hashes,
  renames = [],
  contents = new Map(),
}) {
  const version = await HistoryManager.latestVersion(projectId)
  const snapshot = {
    ...(await HistoryManager.getProjectSnapshot(projectId, version)),
  }
  for (const path of Object.keys(hashes)) assertPath(path)
  const moves = []
  for (const { from, to } of renames) {
    assertPath(from)
    assertPath(to)
    if (!(from in snapshot) || !(to in hashes) || from in hashes) continue
    if (to in snapshot) {
      throw Object.assign(
        new Error(`Cannot establish document identity for ${from} → ${to}`),
        { status: 409 }
      )
    }
    moves.push({ from, to })
    snapshot[to] = snapshot[from]
    delete snapshot[from]
  }

  const { docs, files } =
    await ProjectEntityHandler.promises.getAllEntities(projectId)
  // An unrecognized delete/add pair must not silently replace a discussed doc.
  // Pure deletions are archived by the normal editor deletion path.
  const added = Object.keys(hashes).some(path => !(path in snapshot))
  if (added) {
    for (const { path, doc } of docs) {
      const relativePath = path.replace(/^\//, '')
      if (
        relativePath in hashes ||
        moves.some(move => move.from === relativePath)
      )
        continue
      const { lines, ranges } = await ProjectEntityHandler.promises.getDoc(
        projectId,
        doc._id.toString()
      )
      if (ranges?.comments?.length || lines?.comments?.length) {
        throw Object.assign(
          new Error(
            `Cannot establish whether ${relativePath} was renamed. Its document and discussions are unchanged.`
          ),
          { status: 409 }
        )
      }
    }
  }

  for (const { from, to } of moves) {
    const doc = docs.find(entry => entry.path === '/' + from)
    const file = files.find(entry => entry.path === '/' + from)
    const entity = doc?.doc || file?.file
    if (!entity) throw new Error(`Missing document for rename: ${from}`)
    const type = doc ? 'doc' : 'file'
    // mkdirp's promisified callback returns { newFolders, lastFolder }.
    const { lastFolder } = await EditorController.promises.mkdirp(
      projectId,
      dirname('/' + to),
      userId
    )
    if (dirname(from) !== dirname(to)) {
      await EditorController.promises.moveEntity(
        projectId,
        entity._id.toString(),
        lastFolder._id.toString(),
        type,
        userId,
        'github'
      )
    }
    if (basename(from) !== basename(to)) {
      await EditorController.promises.renameEntity(
        projectId,
        entity._id.toString(),
        type,
        basename(to),
        userId,
        'github'
      )
    }
  }

  // Serialize structural changes; the editor's normal operations keep document
  // IDs, history and ranges. Never install ranges from a GitHub snapshot.
  for (const [path, hash] of Object.entries(hashes)) {
    if (entryHash(snapshot[path]) === hash) continue
    const stream = contents.has(path)
      ? Readable.from([contents.get(path)])
      : await api.getBlobStream(token, repoFullName, commit, path)
    await UpdateMerger.promises.mergeUpdate(
      userId,
      projectId,
      '/' + path,
      stream,
      'github'
    )
  }
  for (const path of Object.keys(snapshot)) {
    if (path in hashes) continue
    // Unlike the legacy TPDS wrapper, a failed delete must fail Sync.
    await EditorController.promises.deleteEntityWithPath(
      projectId,
      '/' + path,
      'github',
      userId
    )
  }
  return HistoryManager.latestVersion(projectId)
}
