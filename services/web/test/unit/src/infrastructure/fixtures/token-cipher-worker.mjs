import fs from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'

// Force both initializers to observe a missing file before either publishes it.
const barrier = new Int32Array(workerData.barrier)
const read = fs.readFileSync
fs.readFileSync = function (path, ...args) {
  try {
    return read.call(this, path, ...args)
  } catch (error) {
    if (path === workerData.file && error.code === 'ENOENT') {
      Atomics.add(barrier, 0, 1)
      Atomics.notify(barrier, 0)
      while (Atomics.load(barrier, 0) < 2) {
        if (Atomics.wait(barrier, 0, 1, 10000) === 'timed-out') {
          throw new Error('Concurrent initializer did not reach test barrier')
        }
      }
    }
    throw error
  }
}
const { loadOrCreateTokenCipherData } = await import(workerData.moduleUrl)
parentPort.postMessage(loadOrCreateTokenCipherData(workerData.file, workerData.label))
