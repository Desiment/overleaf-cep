import Path from 'node:path/posix'
import { isSubmoduleWrite } from './SubmoduleManager.mjs'
import { submoduleError } from './SubmoduleTree.mjs'

export async function assertEditorWrite(method, args) {
  if (isSubmoduleWrite()) return
  const [projectId] = args
  const { default: SyncStateManager } = await import('./SyncStateManager.mjs')
  const state = await SyncStateManager.getProjectState(projectId)
  if (state) {
    const { assertBranchWritable } = await import('./BranchWritePolicy.mjs')
    await assertBranchWritable(projectId)
  }
  let roots = state?.submodulePaths || []
  if (!state) {
    const { default: ProjectGetter } = await import('../../../../app/src/Features/Project/ProjectGetter.mjs')
    const project = await ProjectGetter.promises.getProject(projectId, { readOnlyDependencyPaths: 1 })
    roots = project?.readOnlyDependencyPaths || []
  }
  if (!roots.length) return
  const { default: ProjectLocator } = await import('../../../../app/src/Features/Project/ProjectLocator.mjs')
  const locate = async (id, type) => ProjectLocator.promises.findElement({ project_id: projectId, element_id: id, type })
  const paths = []
  if (['upsertDocWithPath', 'upsertFileWithPath', 'deleteEntityWithPath', 'mkdirp'].includes(method)) {
    paths.push(args[1])
  } else if (['deleteEntity', 'renameEntity', 'moveEntity', 'appendToDoc'].includes(method)) {
    const type = method === 'moveEntity' ? args[3] : method === 'appendToDoc' ? 'doc' : args[2]
    const found = await locate(args[1], type)
    paths.push(found.path.fileSystem)
    if (method === 'renameEntity') paths.push(Path.join(Path.dirname(found.path.fileSystem), args[3]))
    if (method === 'moveEntity') {
      const folder = await locate(args[2], 'folder')
      paths.push(Path.join(folder.path.fileSystem, found.element.name))
    }
  } else {
    const folder = args[1] ? await locate(args[1], 'folder') : null
    paths.push(Path.join(folder?.path.fileSystem || '/', args[2]))
  }
  for (const raw of paths) {
    const path = Path.normalize('/' + raw.split('/').map(part => part.trim()).join('/')).replace(/^\/+/, '').toLowerCase()
    const intersects = roots.some(root => {
      root = root.toLowerCase()
      return path === root || path.startsWith(root + '/') ||
        (method !== 'mkdirp' && (root.startsWith(path + '/') || path === ''))
    })
    if (intersects) throw submoduleError('GitHub submodule files are read-only. Update the dependency in GitHub and run Sync.', 409)
  }
}
