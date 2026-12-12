import { GitHubUnlinkForm } from '../github-unlink'

export default function GitSyncUnlinkModal({ projectId, handleHide, setBusy }: {
  projectId: string
  handleHide: () => void
  setBusy: (busy: boolean) => void
}) {
  return <GitHubUnlinkForm projectId={projectId} onCancel={handleHide} onBusyChange={setBusy} />
}
