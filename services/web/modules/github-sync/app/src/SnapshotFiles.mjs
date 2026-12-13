import { createHash } from 'node:crypto'

// Discussion ranges and statuses belong to Overleaf, not to the Git tree.
export function gitBlobHash(content) {
  const buffer = Buffer.isBuffer(content)
    ? content
    : Buffer.from(content, 'utf8')
  return createHash('sha1')
    .update(`blob ${buffer.length}\0`)
    .update(buffer)
    .digest('hex')
}

export function entryHash(entry) {
  if (!entry?.data) return null
  if (typeof entry.data.content === 'string') {
    return gitBlobHash(entry.data.content)
  }
  return entry.data.hash || null
}

export function snapshotHashes(snapshot) {
  return Object.fromEntries(
    Object.entries(snapshot).map(([path, entry]) => [path, entryHash(entry)])
  )
}

export function sameFiles(left, right) {
  const paths = new Set([...Object.keys(left), ...Object.keys(right)])
  return [...paths].every(path => left[path] === right[path])
}
