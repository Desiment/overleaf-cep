import logger from '@overleaf/logger'
import AccessTokenEncryptorClass from '@overleaf/access-token-encryptor'
import { loadOrCreateTokenCipherData } from '../../../../app/src/infrastructure/PersistentTokenCipher.mjs'

const TOKEN_CIPHER_FILE = '/var/lib/overleaf/data/.token-cipher.json'
const TOKEN_CIPHER_LABEL = 'OL_CEP-v3'

let encryptorInstance = null

/**
 * Get or create a stable encryptor data that persists across container
 * recreations. Priority:
 *   1. ZOTERO_TOKEN_CIPHER_PASSWORD || TOKEN_CIPHER_PASSWORD env var (explicit user config)
 *   2. JSON file with encryptor data in the persistent volume (/var/lib/overleaf/data/)
 *      — auto-generated on first use, survives container rebuilds
 */
function _getEncryptorData() {
  const cipherPassword = process.env.ZOTERO_TOKEN_CIPHER_PASSWORD || process.env.TOKEN_CIPHER_PASSWORD
  const cipherLabel = process.env.ZOTERO_TOKEN_CIPHER_LABEL ||
                      process.env.TOKEN_CIPHER_LABEL ||
                      TOKEN_CIPHER_LABEL
  if (cipherPassword) {
    return {
      cipherLabel,
      cipherPasswords: {
        [cipherLabel]: cipherPassword
      }
    }
  }
  // cipherPassword is not set, use file
  const cipherFile = process.env.ZOTERO_TOKEN_CIPHER_FILE ||
                     process.env.TOKEN_CIPHER_FILE ||
                     TOKEN_CIPHER_FILE
  try {
    return loadOrCreateTokenCipherData(cipherFile, cipherLabel)
  } catch {
    // Parser errors can contain file contents; never log the error or key data.
    logger.error({ cipherFile }, 'Cannot load or create token cipher file')
    throw new Error('Cannot load or create token cipher file')
  }
}

function _getEncryptor() {
  if (!encryptorInstance) {
    const encryptorData = _getEncryptorData()
    encryptorInstance = new AccessTokenEncryptorClass(encryptorData)
  }
  return encryptorInstance
}

export const AccessTokenEncryptor = {
  async encryptJson(json) {
    return await _getEncryptor().promises.encryptJson(json)
  },
  async decryptToJson(encryptedJson) {
    return await _getEncryptor().promises.decryptToJson(encryptedJson)
  },
}
