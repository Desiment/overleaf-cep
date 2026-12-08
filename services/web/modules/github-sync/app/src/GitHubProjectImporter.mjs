import Path from 'node:path'
import fs from 'node:fs'
import { pipeline } from 'node:stream/promises'
import crypto from 'node:crypto'
import Settings from '@overleaf/settings'
import ProjectUploadManager from '../../../../app/src/Features/Uploads/ProjectUploadManager.mjs'
import HistoryManager from './HistoryManager.mjs'
import api from './GitHubApiClient.mjs'

// Always import into a fresh Project. Never populate a new branch by copying
// another branch's documents, history, discussions or local edits.
export async function importProjectAtCommit({
  token,
  ownerId,
  projectName,
  repoFullName,
  commit,
  rootProjectId,
}) {
  // Zipballs omit submodule contents. Do not silently import an incomplete
  // project while submodules are outside the happy-path implementation.
  await api.listBlobsAtCommit(token, repoFullName, commit)
  const fsPath = Path.join(
    Settings.path.dumpFolder,
    `github_import_${crypto.randomUUID()}`
  )
  try {
    const stream = await api.getRepoZipball(token, repoFullName, commit)
    await pipeline(stream, fs.createWriteStream(fsPath))
    const attributes = rootProjectId
      ? { githubSyncRootProjectId: rootProjectId }
      : {}
    const { project } =
      await ProjectUploadManager.promises.createProjectFromZipArchiveWithName(
        ownerId,
        projectName,
        fsPath,
        attributes
      )
    const projectId = project._id
    const lastSyncVersion = await HistoryManager.latestVersion(
      projectId.toString()
    )
    return { projectId, lastSyncVersion }
  } finally {
    await fs.promises.rm(fsPath, { force: true })
  }
}
