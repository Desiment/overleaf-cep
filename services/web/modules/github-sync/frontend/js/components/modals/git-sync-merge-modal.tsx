import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { debugConsole } from '@/utils/debugging'
import { postJSON, FetchError } from '@/infrastructure/fetch-json'
import useAsync from '@/shared/hooks/use-async'
import { OLModalBody, OLModalFooter } from '@/shared/components/ol/ol-modal'
import OLButton from '@/shared/components/ol/ol-button'
import Notification from '@/shared/components/notification'
import {
  GitSyncModalStatus,
  ProjectSyncState,
} from '../../types/git-sync-types'

import { useReferencesContext } from '@/features/ide-react/context/references-context'

type GitSyncMergeModalProps = {
  handleHide: () => void
  modalStatus: GitSyncModalStatus
  setModalStatus: (modalStatus: GitSyncModalStatus) => void
  receiveOnly: boolean
  setSyncResult: (result: 'synced' | 'received' | null) => void
  setBusy: (busy: boolean) => void
  commitMessage: string
  setCommitMessage: (message: string) => void
  projectId: string
  acceptedHead?: string
}

const GitSyncMergeModal = ({
  handleHide,
  modalStatus,
  setModalStatus,
  receiveOnly,
  setSyncResult,
  setBusy,
  commitMessage,
  setCommitMessage,
  projectId,
  acceptedHead,
}: GitSyncMergeModalProps) => {
  const { t } = useTranslation()
  const { error, setError, runAsync } = useAsync<ProjectSyncState>()
  const { indexAllReferences } = useReferencesContext()

  useEffect(() => {
    if (!['run-merge', 'run-merge-resolved', 'run-accept-history'].includes(modalStatus))
      return

    const claimConflictIsResolved = modalStatus === 'run-merge-resolved'
    setBusy(true)
    setSyncResult(null)

    runAsync(
      postJSON(`/project/${projectId}/github-sync/${modalStatus === 'run-accept-history' ? 'accept-history' : 'merge'}`, {
        body: modalStatus === 'run-accept-history'
          ? { message: commitMessage, confirmed: true, expectedHead: acceptedHead }
          : { message: commitMessage, claimConflictIsResolved },
      })
    )
      .then(async data => {
        switch (data.mergeStatus) {
          case 'clean':
            await postJSON(`/project/${projectId}/flush`).catch(e =>
              debugConsole.error(e)
            )

            indexAllReferences(true)
            setSyncResult((data.canPush ?? !receiveOnly) ? 'synced' : 'received')

            break

          case 'conflict':
            break

          default:
            const message = `Unexpected merge status received: ${data.mergeStatus}`
            const msError = new Error(message)
            setError(msError)
            throw msError
        }
        setCommitMessage('')
        // The merge response is partial. Reload permissions and branch metadata.
        setModalStatus('loading')
      })
      .catch(err => {
        debugConsole.error(err?.data?.message || err?.message || err)
        setError(err)
      })
      .finally(() => setBusy(false))

    return () => setBusy(false)
  }, [modalStatus, projectId, commitMessage, acceptedHead, runAsync])

  return (
    <>
      <OLModalBody>
        {!error && (
          <div role="status" className="loading align-items-start">
            <div
              aria-hidden="true"
              data-testid="ol-spinner"
              className="spinner-border spinner-border-sm"
            ></div>

            {t('github_sync_running')}
          </div>
        )}

        {error && (
          <Notification
            type="error"
            content={
              (error instanceof FetchError && error.data?.message) ||
              error.message ||
              t('generic_something_went_wrong')
            }
          />
        )}
      </OLModalBody>

      <OLModalFooter>
        {error && (
          <OLButton variant="primary" onClick={() => setModalStatus('loading')}>
            {t('github_check_status')}
          </OLButton>
        )}
        <OLButton variant="secondary" onClick={handleHide} disabled={!error}>
          {t('close')}
        </OLButton>
      </OLModalFooter>
    </>
  )
}

export default GitSyncMergeModal
