import Settings from '@overleaf/settings'
import {
  checkSubmodulePath, inSubmodule, parseGitmodules, resolveSubmoduleRepo,
  resolveSubmoduleTree, rewriteGitmoduleUrls, submoduleError,
} from './SubmoduleTree.mjs'

// Branch-local provenance, not a connection to the former parent repository.
// Keep empty roots too: linked leaf files cannot reconstruct an empty gitlink.
export function dependencyAttributes(plan) {
  return {
    readOnlyDependencyPaths: [...plan.roots],
    readOnlyDependencies: plan.roots.map(path => {
      const module = plan.modules?.find(module => module.path === path)
      if (!module) throw submoduleError('Missing pinned dependency metadata', 409)
      return { path, repo: module.repo, commit: module.commit, parentRepo: module.parentRepo }
    }),
  }
}

export async function saveDependencyMetadata(projectId, plan) {
  const { Project } = await import('../../../../app/src/models/Project.mjs')
  await Project.updateOne({ _id: projectId }, { $set: dependencyAttributes(plan) })
}

export function getExportDependencies(project) {
  const dependencies = project.readOnlyDependencies || []
  const fail = () => { throw submoduleError('Incomplete dependency metadata. Import the source repository again before copying and publishing it.', 409) }
  if (!Array.isArray(dependencies)) fail()
  const roots = []
  for (const dependency of dependencies) {
    try {
      checkSubmodulePath(dependency.path)
      if (!/^[a-f0-9]{40}$/.test(dependency.commit) ||
          resolveSubmoduleRepo(`https://github.com/${dependency.repo}`) !== dependency.repo ||
          resolveSubmoduleRepo(`https://github.com/${dependency.parentRepo}`) !== dependency.parentRepo ||
          roots.some(root => inSubmodule(root, [dependency.path]) || inSubmodule(dependency.path, [root]))) fail()
    } catch { fail() }
    roots.push(dependency.path)
  }
  if ((project.readOnlyDependencyPaths || []).some(path => !roots.includes(path))) fail()
  function walk(folder, parent = '') {
    for (const file of folder.fileRefs || []) {
      if (file?.linkedFileData?.provider !== 'github_submodule') continue
      const data = file.linkedFileData
      if (!inSubmodule(parent + file.name, roots) || !inSubmodule(data.submodulePath || '', roots)) fail()
      const top = dependencies.find(dependency => dependency.path === data.submodulePath)
      if (top && (top.repo !== data.repo || top.commit !== data.commit)) fail()
    }
    for (const child of folder.folders || []) walk(child, parent + child.name + '/')
  }
  for (const root of project.rootFolder || []) walk(root)
  return dependencies
}

export async function prepareDependencyExport(dependencies, readFile, token) {
  const original = await readFile('.gitmodules')
  if (Buffer.byteLength(original) > Math.min(6 * Settings.maxUploadSize, 1024 * 1024)) {
    throw submoduleError('.gitmodules exceeds the dependency configuration size limit')
  }
  const definitions = await parseGitmodules(original, Settings.path.dumpFolder)
  const urls = new Map()
  for (const dependency of dependencies) {
    const url = definitions.get(dependency.path)
    if (!url || resolveSubmoduleRepo(url, dependency.parentRepo).toLowerCase() !== dependency.repo.toLowerCase()) {
      throw submoduleError('Restore the original .gitmodules dependency paths and URLs before publishing this copy.', 409)
    }
    if (url.startsWith('./') || url.startsWith('../')) urls.set(dependency.path, `https://github.com/${dependency.repo}.git`)
  }
  const gitmodules = await rewriteGitmoduleUrls(original, urls, Settings.path.dumpFolder)
  const gitlinks = dependencies.map(({ path, commit }) => ({ path, sha: commit, type: 'commit', mode: '160000' }))
  // Validate the full pinned graph with the exporting owner's credentials before
  // creating a repository. The parent is synthetic; it is never read remotely.
  await resolveSubmoduleTree({
    token, repo: 'overleaf/export', commit: 'export', entries: gitlinks,
    rootGitmodules: gitmodules, tokenFor: async () => token,
    tempRoot: Settings.path.dumpFolder,
    maxFiles: Settings.maxEntitiesPerProject, maxBytes: 6 * Settings.maxUploadSize,
  })
  return { gitlinks, gitmodules, changed: !Buffer.from(original).equals(gitmodules) }
}
