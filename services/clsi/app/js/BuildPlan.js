import Path from 'node:path/posix'

const COMPILERS = { latex: '-pdfdvi', pdflatex: '-pdf', xelatex: '-xelatex', lualatex: '-lualatex' }

export function checkBuildPath(path, allowRoot = false) {
  if (allowRoot && path === '.') return path
  if (typeof path !== 'string' || !path || Path.isAbsolute(path) ||
      Path.normalize(path) !== path || path.endsWith('/') || /[\\\x00-\x1f\x7f]/.test(path) ||
      path.split('/').some(part => part === '..' || part === '.')) {
    throw new Error('Build paths must be normalized paths relative to the snapshot root')
  }
  return path
}

// Internal execution contract. Never serialize the database Project object.
export function createBuildPlan({ selectedFile, configuration = {}, script, resourcePaths = [], stopOnFirstError = false, flags = [] }) {
  checkBuildPath(selectedFile)
  const config = {
    compiler: configuration.compiler ?? 'pdflatex',
    rootFile: checkBuildPath(configuration.rootFile ?? selectedFile),
    outputdir: checkBuildPath(configuration.outputdir ?? '.', true),
    auxdir: checkBuildPath(configuration.auxdir ?? '.', true),
  }
  if (!Object.hasOwn(COMPILERS, config.compiler)) throw new Error('Unknown build compiler')
  if (!Array.isArray(flags) || flags.some(flag => flag !== '-file-line-error')) {
    throw new Error('Unsupported snapshot build compiler flags')
  }
  if (script !== undefined && (typeof script !== 'string' || !script.trim() ||
      script.includes('\0') || Buffer.byteLength(script) > 64 * 1024)) {
    throw new Error('Build script must contain between 1 and 65536 bytes of shell code')
  }

  let command
  if (script !== undefined) {
    // Code lives in a separate read-only file. Each value is one literal argv
    // entry. In particular, do not use DockerRunner.run's $COMPILE_DIR mapping.
    command = ['/bin/sh', '/runner/build.sh', selectedFile, JSON.stringify(config), '/output']
  } else {
    command = ['latexmk', '-jobname=output', '-synctex=1', '-interaction=batchmode', '-time']
    if (!resourcePaths.includes('latexmkrc') && !resourcePaths.includes('.latexmkrc')) {
      command.push(`-outdir=${config.outputdir}`, `-auxdir=${config.auxdir}`)
    }
    command.push(...flags, stopOnFirstError ? '-halt-on-error' : '-f', COMPILERS[config.compiler], `./${selectedFile}`)
  }
  return { selectedFile, configuration: config, script, command, cwd: '/compile' }
}
