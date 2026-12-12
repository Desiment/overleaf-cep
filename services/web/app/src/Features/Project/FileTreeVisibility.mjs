import ProjectGetter from './ProjectGetter.mjs'
import DocumentUpdaterHandler from '../DocumentUpdater/DocumentUpdaterHandler.mjs'
import HistoryManager from '../History/HistoryManager.mjs'
import Errors from '../Errors/Errors.js'
import { createGitIgnore } from './GitIgnore.mjs'

// Presentation only: never replace rootFolder, flush history, run Sync or write
// project state. Read only the rule files from the current branch's local data.
export async function getHiddenEntityIds(projectId) {
  const project = await ProjectGetter.promises.getProject(projectId, { rootFolder: 1 })
  if (!project) throw new Errors.NotFoundError('project not found')
  const entries = []
  const rules = new Map()
  function walk(folder, parent = '') {
    for (const [type, entities] of [['doc', folder.docs], ['file', folder.fileRefs], ['folder', folder.folders]]) {
      for (const entity of entities || []) {
        const path = parent + entity.name
        const entry = { id: String(entity._id), path, type, entity }
        entries.push(entry)
        if (type === 'folder') walk(entity, path + '/')
        else if (entity.name === '.gitignore') rules.set(path, entry)
      }
    }
  }
  for (const root of project.rootFolder || []) walk(root)
  if (!rules.size) return []
  const ignores = await createGitIgnore([...rules.keys()], async path => {
    const { type, entity, id } = rules.get(path)
    if (type === 'doc') {
      const { lines } = await DocumentUpdaterHandler.promises.getDocument(projectId, id, -1)
      return lines.join('\n')
    }
    const { stream } = await HistoryManager.promises.requestBlobWithProjectId(projectId, entity.hash)
    const chunks = []
    for await (const chunk of stream) chunks.push(Buffer.from(chunk))
    return Buffer.concat(chunks)
  })
  return entries.filter(({ path, type }) =>
    rules.has(path) || ignores(path, type === 'folder')
  ).map(({ id }) => id)
}
