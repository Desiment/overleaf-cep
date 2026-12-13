import { AsyncLocalStorage } from 'node:async_hooks'

// Only server orchestration can enter this context. Never use a request/body
// option to bypass the group guards in the ordinary project deleter.
const storage = new AsyncLocalStorage()

export function lifecycleFor(projectId) {
  const context = storage.getStore()
  return context?.projectIds.includes(String(projectId)) ? context : undefined
}

export function runGroupLifecycle(context, operation) {
  return storage.run(context, operation)
}
