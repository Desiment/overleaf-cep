import fs from 'node:fs'
import Path from 'node:path'
import crypto from 'node:crypto'

// GitHub and Zotero share this file by default, including across web processes.
// Publish a complete file without replacing a concurrent initializer's key.
export function loadOrCreateTokenCipherData(cipherFile, cipherLabel) {
  try {
    return JSON.parse(fs.readFileSync(cipherFile, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  const directory = Path.dirname(cipherFile)
  fs.mkdirSync(directory, { recursive: true })
  const temporaryDirectory = fs.mkdtempSync(Path.join(directory, '.token-cipher-'))
  const temporaryFile = Path.join(temporaryDirectory, 'key.json')
  try {
    const data = {
      cipherLabel,
      cipherPasswords: { [cipherLabel]: crypto.randomBytes(32).toString('base64') },
    }
    const fd = fs.openSync(temporaryFile, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, 2))
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    try {
      // Unlike rename, link fails with EEXIST instead of overwriting the winner.
      // The temporary file is on the same filesystem and already fully written.
      fs.linkSync(temporaryFile, cipherFile)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    return JSON.parse(fs.readFileSync(cipherFile, 'utf8'))
  } finally {
    fs.rmSync(temporaryFile, { force: true })
    fs.rmdirSync(temporaryDirectory)
  }
}
