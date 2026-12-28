import { db, ObjectId } from '../../infrastructure/mongodb.mjs'
import Errors from '../Errors/Errors.js'

// Only these fields are shared. Never overlay document IDs, the file tree,
// history, discussions, rootDoc_id, or a branch's sync state.
export const SHARED_PROJECT_FIELDS = [
  // Internal branch imports may have ZIP-import uniqueness suffixes.
  'name',
  'owner_ref',
  'collaberator_refs',
  'readOnly_refs',
  'reviewer_refs',
  'pendingEditor_refs',
  'pendingReviewer_refs',
  'editAccessRequests',
  'tokenAccessReadOnly_refs',
  'tokenAccessReadAndWrite_refs',
  'publicAccesLevel',
  'tokens',
  'compiler',
  'spellCheckLanguage',
  'buildSettings',
  'buildSelections',
]

export function isInclusiveProjection(projection) {
  return (
    Object.entries(projection).some(
      ([key, value]) => key !== '_id' && Boolean(value)
    ) ||
    (projection._id === 1 && Object.keys(projection).length === 1)
  )
}

export function sharedFieldsInProjection(projection) {
  if (isInclusiveProjection(projection)) {
    return SHARED_PROJECT_FIELDS.filter(field =>
      Object.keys(projection).some(
        key =>
          (key === field || key.startsWith(`${field}.`)) &&
          Boolean(projection[key])
      )
    )
  }
  return SHARED_PROJECT_FIELDS.filter(
    field => projection[field] !== 0 && projection[field] !== false
  )
}

async function getRootProjectId(projectId) {
  const project = await db.projects.findOne(
    { _id: new ObjectId(projectId.toString()) },
    { projection: { githubSyncRootProjectId: 1 } }
  )
  if (!project) throw new Errors.NotFoundError('project not found')
  return project.githubSyncRootProjectId?.toString() || projectId
}

async function getProjectIds(projectId) {
  const rootId = await getRootProjectId(projectId)
  const children = await db.projects
    .find(
      { githubSyncRootProjectId: new ObjectId(rootId.toString()) },
      { projection: { _id: 1 } }
    )
    .toArray()
  return [rootId.toString(), ...children.map(project => project._id.toString())]
}

async function applySharedFields(project, fields, projection = {}) {
  if (!project?.githubSyncRootProjectId || fields.length === 0) return project
  // Preserve Mongo projection semantics, including nested fields and $slice.
  const rootProjection = isInclusiveProjection(projection)
    ? Object.fromEntries(
        Object.entries(projection).filter(([key]) =>
          fields.includes(key.split('.')[0])
        )
      )
    : Object.keys(projection).some(
          key => key.includes('.') && fields.includes(key.split('.')[0])
        )
      ? { ...projection }
      : Object.fromEntries(fields.map(field => [field, 1]))
  if (isInclusiveProjection(rootProjection))
    rootProjection.githubSyncRootProjectId = 1
  else delete rootProjection.githubSyncRootProjectId
  const root = await db.projects.findOne(
    { _id: new ObjectId(project.githubSyncRootProjectId.toString()) },
    { projection: rootProjection }
  )
  if (!root || root.githubSyncRootProjectId) {
    throw new Errors.NotFoundError('root project not found')
  }
  const result = { ...project }
  for (const field of fields) {
    // Missing root fields must not fall back to stale branch permissions.
    delete result[field]
    if (Object.hasOwn(root, field)) result[field] = root[field]
  }
  return result
}

export default { getRootProjectId, getProjectIds, applySharedFields }
