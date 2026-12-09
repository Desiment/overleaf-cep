import {
  StringFileData,
  getDocUpdaterCompatibleRanges,
} from 'overleaf-editor-core'
import DocstoreManager from '../../../../app/src/Features/Docstore/DocstoreManager.mjs'
import ChatApiHandler from '../../../../app/src/Features/Chat/ChatApiHandler.mjs'
import ChatManager from '../../../../app/src/Features/Chat/ChatManager.mjs'

export async function listDocuments(projectId) {
  return DocstoreManager.promises.getAllDeletedDocs(projectId)
}

export async function getDocument(projectId, docId) {
  const documents = await listDocuments(projectId)
  const metadata = documents.find(doc => doc._id.toString() === docId)
  if (!metadata)
    throw Object.assign(new Error('Archived document not found'), {
      status: 404,
    })

  // Reading does not restore the document into the tree or join document-updater.
  const { lines, ranges, version } = await DocstoreManager.promises.getDoc(
    projectId,
    docId,
    { include_deleted: true }
  )
  const historyFile = !Array.isArray(lines)
    ? StringFileData.fromRaw(lines)
    : null
  const content = historyFile
    ? historyFile.getContent({ filterTrackedDeletes: true })
    : lines.join('\n')
  const comments = historyFile
    ? getDocUpdaterCompatibleRanges(historyFile).comments
    : ranges?.comments || []
  const allThreads = await ChatApiHandler.promises.getThreads(projectId)
  const threads = Object.fromEntries(
    comments
      .filter(comment => allThreads[comment.op.t])
      .map(comment => [comment.op.t, allThreads[comment.op.t]])
  )
  await ChatManager.promises.injectUserInfoIntoThreads(threads)
  return { ...metadata, content, version, comments, threads }
}
