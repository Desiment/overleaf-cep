import crypto from 'node:crypto'
import Settings from '@overleaf/settings'
import { fetchStream } from '@overleaf/fetch-utils'
import { Blob, BlobStoreBase, Change, Snapshot } from 'overleaf-editor-core'
import { checkBuildPath } from './BuildPlan.js'

export function assertFullHistory(request) {
  if (
    request.syncType !== 'history-full' || !request.rawSnapshot ||
    !Array.isArray(request.rawChangeOperations) ||
    !Number.isSafeInteger(request.baseHistoryVersion) ||
    request.baseHistoryVersion < 0 ||
    !/^([a-f0-9]{24}|[1-9][0-9]{0,9})$/.test(request.historyId)
  ) {
    throw new Error(
      'Snapshot builds require a complete history snapshot and version'
    )
  }
}

// Never reads the mutable legacy compile directory, history cache, or GitHub.
export async function loadSnapshotResources(request, signal) {
  assertFullHistory(request)
  signal?.throwIfAborted()
  const maxFileBytes = Settings.maxUploadSize
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0) {
    throw new Error('Invalid snapshot file size limit')
  }
  const maxTotalBytes = 6 * maxFileBytes
  const localAbort = new AbortController()
  const downloadSignal = signal
    ? AbortSignal.any([signal, localAbort.signal]) : localAbort.signal
  const pending = new Set()
  let downloadedBytes = 0
  const globals = new Set(request.globalBlobs || [])
  const readBlob = hash => {
    const promise = (async () => {
      downloadSignal.throwIfAborted()
      if (!/^[a-f0-9]{40}$/.test(hash)) throw new Error('Invalid snapshot blob hash')
      if (hash === Blob.EMPTY_HASH) return Buffer.alloc(0)
      const url = new URL(Settings.apis.filestore.url)
      url.pathname = globals.has(hash)
        ? `/history/global/hash/${hash}`
        : `/history/project/${request.historyId}/hash/${hash}`
      url.search = ''
      url.hash = ''
      const stream = await fetchStream(url, {
        signal: AbortSignal.any([downloadSignal, AbortSignal.timeout(60000)]),
        redirect: 'error',
      })
      const chunks = []
      let size = 0
      try {
        for await (const chunk of stream) {
          downloadSignal.throwIfAborted()
          const bytes = Buffer.from(chunk)
          size += bytes.length
          downloadedBytes += bytes.length
          if (size > maxFileBytes || downloadedBytes > maxTotalBytes) {
            throw new Error('Snapshot blob size limit exceeded')
          }
          chunks.push(bytes)
        }
      } finally {
        stream.destroy()
      }
      const content = Buffer.concat(chunks)
      const actual = crypto.createHash('sha1')
        .update(`blob ${size}\0`).update(content).digest('hex')
      if (actual !== hash) throw new Error('Snapshot blob hash mismatch')
      return content
    })()
    pending.add(promise)
    promise.then(
      () => pending.delete(promise),
      () => pending.delete(promise)
    )
    return promise
  }
  class BuildBlobStore extends BlobStoreBase {
    async fetchString(hash) {
      return (await readBlob(hash)).toString('utf8')
    }
  }
  try {
    const snapshot = Snapshot.fromRaw(request.rawSnapshot)
    snapshot.applyAll(request.rawChangeOperations.map(operations =>
      Change.mustFromRaw({ operations, timestamp: '0' })
    ))
    const paths = snapshot.getFilePathnames()
    paths.forEach(path => checkBuildPath(path))
    const store = new BuildBlobStore()
    const resources = []
    let totalBytes = 0
    // Load one file at a time: do not accumulate unbounded concurrent downloads.
    for (const path of paths) {
      downloadSignal.throwIfAborted()
      const file = snapshot.getFile(path)
      await file.load('eager', store)
      let content = file.getContent({ filterTrackedDeletes: true })
      if (typeof content !== 'string') content = await readBlob(file.getHash())
      const size = Buffer.byteLength(content)
      totalBytes += size
      if (size > maxFileBytes || totalBytes > maxTotalBytes) {
        throw new Error('Snapshot resource size limit exceeded')
      }
      resources.push({ path, content })
    }
    return {
      resources,
      baseHistoryVersion: request.baseHistoryVersion + request.rawChangeOperations.length,
    }
  } finally {
    localAbort.abort()
    // An eager file load may fetch text and ranges concurrently. Drain both
    // before allowing Stop to release the compile lock.
    await Promise.allSettled([...pending])
  }
}
