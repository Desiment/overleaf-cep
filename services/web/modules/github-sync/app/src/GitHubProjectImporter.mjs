import Path from 'node:path'
import fs from 'node:fs'
import { pipeline } from 'node:stream/promises'
import crypto from 'node:crypto'
import Settings from '@overleaf/settings'
import ProjectUploadManager from '../../../../app/src/Features/Uploads/ProjectUploadManager.mjs'
import HistoryManager from './HistoryManager.mjs'
import api from './GitHubApiClient.mjs'
import { withSubmoduleOperation, prepareSubmodules, materializeSubmodules } from './SubmoduleManager.mjs'
import { dependencyAttributes } from './SubmoduleExport.mjs'

// Always import into a fresh Project. Never populate a new branch by copying
// another branch's documents, history, discussions or local edits.
export async function importProjectAtCommit(options) {
  return withSubmoduleOperation({
    ownerId: options.ownerId,
  }, () => importProject(options))
}

async function importProject({
  token,
  ownerId,
  projectName,
  repoFullName,
  commit,
  rootProjectId,
}) {
  const entries = await api.listBlobsAtCommit(token, repoFullName, commit, true)
  const dependencies = await prepareSubmodules(token, repoFullName, commit, entries)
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
    if (dependencies.roots.length) Object.assign(attributes, dependencyAttributes(dependencies))
    const { project } =
      await ProjectUploadManager.promises.createProjectFromZipArchiveWithName(
        ownerId,
        projectName,
        fsPath,
        attributes
      )
    const projectId = project._id
    await materializeSubmodules(projectId, ownerId, dependencies)
    const lastSyncVersion = await HistoryManager.latestVersion(
      projectId.toString()
    )
    return { projectId, lastSyncVersion,
      ...(dependencies.roots.length ? { submodulePaths: dependencies.roots } : {}),
    }
  } finally {
    await fs.promises.rm(fsPath, { force: true })
  }
}
