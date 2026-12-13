import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import Path from 'node:path/posix'
import { createHash } from 'node:crypto'
import api from './GitHubApiClient.mjs'
import SafePath from '../../../../app/src/Features/Project/SafePath.mjs'

const execFileAsync = promisify(execFile)
export const isGitlink = hash => typeof hash === 'string' && hash.startsWith('gitlink:')
export const inSubmodule = (path, roots) => roots.some(root => path === root || path.startsWith(root + '/'))
export const dependencyKey = (repo, commit) => `${repo.toLowerCase()}@${commit}`
export function submoduleError(message, status = 422) {
  return Object.assign(new Error(message), { status })
}

export function checkSubmodulePath(path) {
  if (typeof path !== 'string' || !SafePath.isCleanPath(path) || Path.normalize(path) !== path || path.startsWith('/') ||
      path.split('/').some(part => ['.', '..', '.git'].includes(part.toLowerCase())) ||
      /[\\\x00-\x1f\x7f]/.test(path)) {
    throw submoduleError('Unsupported GitHub dependency path')
  }
}

export function resolveSubmoduleRepo(url, parentRepo) {
  if (/^git@github\.com:/i.test(url)) url = url.replace(/^git@github\.com:/i, 'https://github.com/')
  if (/^ssh:\/\/git@github\.com\//i.test(url)) url = url.replace(/^ssh:\/\/git@github\.com\//i, 'https://github.com/')
  let parsed
  try { parsed = new URL(url, url.startsWith('./') || url.startsWith('../') ? `https://github.com/${parentRepo}/` : undefined) }
  catch { throw submoduleError('Submodule URLs must identify a GitHub repository') }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com' || parsed.port ||
      parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw submoduleError('Only GitHub submodule URLs are supported')
  }
  const repo = parsed.pathname.replace(/^\//, '').replace(/\.git$/, '')
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split('/').some(part => part === '.' || part === '..')) {
    throw submoduleError('Invalid GitHub submodule repository')
  }
  return repo
}

// Let Git parse its own config syntax. Never run clone, submodule update,
// hooks, includes, custom transports or commands from this file.
export async function parseGitmodules(content, tempRoot) {
  const directory = await fs.mkdtemp(Path.join(tempRoot, 'github-modules-'))
  try {
    const file = Path.join(directory, 'config')
    await fs.writeFile(file, content)
    let stdout
    try {
      ;({ stdout } = await execFileAsync('git', ['config', '--no-includes', '--file', file,
        '--null', '--get-regexp', String.raw`^submodule\..*\.(path|url)$`], {
        cwd: directory, timeout: 10_000, maxBuffer: 2 * 1024 * 1024,
      }))
    } catch (error) {
      if (error.code === 1) return new Map()
      throw submoduleError('Cannot parse .gitmodules')
    }
    const sections = new Map()
    for (const entry of stdout.split('\0').filter(Boolean)) {
      const newline = entry.indexOf('\n')
      const key = entry.slice(0, newline)
      const name = key.slice(10, key.lastIndexOf('.'))
      const field = key.slice(key.lastIndexOf('.') + 1)
      const section = sections.get(name) || {}
      if (section[field] !== undefined) throw submoduleError('Duplicate submodule config key')
      section[field] = entry.slice(newline + 1)
      sections.set(name, section)
    }
    const paths = new Map()
    for (const { path, url } of sections.values()) {
      checkSubmodulePath(path)
      if (!url || paths.has(path)) throw submoduleError('Missing URL or duplicate submodule path')
      paths.set(path, url)
    }
    return paths
  } finally { await fs.rm(directory, { recursive: true, force: true }) }
}

// Rewrite only selected URL keys using Git's config writer. Keep section names,
// comments and unrelated settings; never execute commands from .gitmodules.
export async function rewriteGitmoduleUrls(content, urlsByPath, tempRoot) {
  if (!urlsByPath.size) return content
  const directory = await fs.mkdtemp(Path.join(tempRoot, 'github-module-urls-'))
  try {
    const file = Path.join(directory, 'config')
    await fs.writeFile(file, content)
    const options = { cwd: directory, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 }
    const { stdout } = await execFileAsync('git', ['config', '--no-includes', '--file', file,
      '--null', '--get-regexp', String.raw`^submodule\..*\.path$`], options)
    for (const entry of stdout.split('\0').filter(Boolean)) {
      const newline = entry.indexOf('\n')
      const key = entry.slice(0, newline)
      const url = urlsByPath.get(entry.slice(newline + 1))
      if (url) await execFileAsync('git', ['config', '--no-includes', '--file', file,
        '--replace-all', key.slice(0, -4) + 'url', url], options)
    }
    return await fs.readFile(file)
  } finally { await fs.rm(directory, { recursive: true, force: true }) }
}

export async function readBoundedBlob(token, repo, commit, path, limit) {
  const stream = await api.getBlobStream(token, repo, commit, path)
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    const buffer = Buffer.from(chunk)
    size += buffer.length
    if (size > limit) throw submoduleError('GitHub dependencies exceed the project size limit')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

// Resolve and stage the entire graph before creating/editing any project.
// tokenFor must authorize the exact dependency BEFORE its tree or files are read.
export async function resolveSubmoduleTree({ token, repo, commit, entries, tokenFor, tempRoot, rootGitmodules,
  maxFiles, maxBytes, maxDepth = 8, maxModules = 64 }) {
  const plan = { roots: [], modules: [], files: new Map() }
  let count = entries.length
  let bytes = entries.reduce((sum, entry) => sum + (entry.size || 0), 0)
  const checkLimits = () => {
    if (count > maxFiles || bytes > maxBytes || plan.modules.length > maxModules) {
      throw submoduleError('GitHub dependencies exceed the project size or entity limit')
    }
  }
  async function visit(repository, sha, tree, prefix, credential, ancestors) {
    const links = tree.filter(entry => entry.type === 'commit')
    if (!links.length) return
    const config = !prefix && rootGitmodules !== undefined ? rootGitmodules
      : await readBoundedBlob(credential, repository, sha, '.gitmodules', Math.min(maxBytes, 1024 * 1024))
    const definitions = await parseGitmodules(config, tempRoot)
    for (const link of links) {
      checkSubmodulePath(link.path)
      if (!/^[a-f0-9]{40}$/.test(link.sha)) throw submoduleError('Invalid submodule commit')
      const url = definitions.get(link.path)
      if (!url) throw submoduleError('A Git submodule is missing from .gitmodules')
      const childRepo = resolveSubmoduleRepo(url, repository)
      const key = dependencyKey(childRepo, link.sha)
      if (ancestors.has(key) || ancestors.size >= maxDepth) throw submoduleError('Cyclic or too deeply nested GitHub dependencies')
      const root = prefix + link.path
      if (!prefix) plan.roots.push(root)
      plan.modules.push({ path: root, repo: childRepo, commit: link.sha, parentRepo: repository })
      checkLimits()
      const childToken = await tokenFor(childRepo, link.sha)
      const childTree = await api.listBlobsAtCommit(childToken, childRepo, link.sha, true)
      count += childTree.length
      bytes += childTree.reduce((sum, entry) => sum + (entry.size || 0), 0)
      checkLimits()
      for (const entry of childTree) {
        checkSubmodulePath(root + '/' + entry.path)
        if (entry.type !== 'blob') continue
        if (!['100644', '100755'].includes(entry.mode)) throw submoduleError('Symlinks in GitHub dependencies are not supported')
        const content = await readBoundedBlob(childToken, childRepo, link.sha, entry.path, maxBytes)
        // Verify bytes as well as advertised sizes before application.
        if (content.length !== entry.size) throw submoduleError('GitHub dependency size changed while reading')
        const hash = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex')
        if (hash !== entry.sha) throw submoduleError('GitHub dependency content does not match its commit')
        plan.files.set(root + '/' + entry.path, {
          hash, content, linkedFileData: { provider: 'github_submodule', repo: childRepo,
            commit: link.sha, path: entry.path, submodulePath: root },
        })
      }
      await visit(childRepo, link.sha, childTree, root + '/', childToken, new Set([...ancestors, key]))
    }
  }
  if (entries.some(entry => entry.type === 'commit')) {
    checkLimits()
    await visit(repo, commit, entries, '', token, new Set([dependencyKey(repo, commit)]))
  }
  return plan
}
