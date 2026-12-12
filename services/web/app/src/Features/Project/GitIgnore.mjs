import ignore from 'ignore'

const isIgnoreFile = path => path === '.gitignore' || path.endsWith('/.gitignore')

// Match each directory before its children: a nested ignore file cannot reopen
// an excluded parent. Patterns themselves are parsed exclusively by `ignore`.
export async function createGitIgnore(paths, readFile) {
  const scopes = new Map()
  for (const path of paths.filter(isIgnoreFile).sort()) {
    const directory = path.slice(0, -'.gitignore'.length)
    scopes.set(directory, ignore({ ignorecase: false }).add(
      (await readFile(path)).toString('utf8')
    ))
  }
  const directories = new Map([['', false]])
  function test(path, directory = false) {
    const slash = path.lastIndexOf('/')
    const parent = slash < 0 ? '' : path.slice(0, slash + 1)
    if (!directories.has(parent)) {
      directories.set(parent, test(parent.slice(0, -1), true))
    }
    if (directories.get(parent)) return true
    let ignored = false
    const parents = ['', ...parent.split('/').filter(Boolean).map(
      (_part, index, parts) => parts.slice(0, index + 1).join('/') + '/'
    )]
    for (const scope of parents) {
      const rules = scopes.get(scope)
      if (!rules) continue
      const relative = path.slice(scope.length)
      // The library normally checks ancestors using this scope alone. Those
      // directories have already been checked using ALL enclosing scopes, so
      // explicitly allow them here (a deeper .gitignore may have re-included one).
      const parts = relative.split('/')
      const allowedParents = parts.slice(0, -1).map((_part, index) => {
        const literal = parts.slice(0, index + 1).join('/').replace(/([\\!*?\[\] #])/g, '\\$1')
        return `!/${literal}/`
      })
      const result = ignore({ ignorecase: false }).add(rules).add(allowedParents)
        .test(relative + (directory ? '/' : ''))
      if (result.ignored) ignored = true
      else if (result.unignored) ignored = false
    }
    return ignored
  }
  return (path, directory = false) => test(path, directory)
}
