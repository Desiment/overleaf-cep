type BufferedDocuments = {
  awaitBufferedOps: (signal: AbortSignal) => Promise<void>
  hasUnsavedChanges: () => boolean
}

// Keep the final check and navigation in the same synchronous turn. Importing
// can take time, and users may continue editing while the request is in flight.
export async function navigateToBranch(
  openDocs: BufferedDocuments,
  requestBranch: () => Promise<{ projectId: string }>,
  navigate: (url: string) => void,
  unsavedMessage: string
) {
  await openDocs.awaitBufferedOps(AbortSignal.timeout(10000))
  if (openDocs.hasUnsavedChanges()) throw new Error(unsavedMessage)
  const target = await requestBranch()
  await openDocs.awaitBufferedOps(AbortSignal.timeout(10000))
  if (openDocs.hasUnsavedChanges()) throw new Error(unsavedMessage)
  navigate(`/project/${target.projectId}`)
}
