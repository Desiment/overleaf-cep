import { useTranslation } from 'react-i18next'
import { useState, useEffect } from 'react'
import {
  OLModalHeader,
  OLModalTitle,
  OLModal,
} from '@/shared/components/ol/ol-modal'

import { getJSON } from '@/infrastructure/fetch-json'
import { debugConsole } from '@/utils/debugging'

import GitSyncLoadingModal from './git-sync-loading-modal'
import GitSyncMergeOverviewModal from './git-sync-merge-overview-modal'
import GitSyncMergeModal from './git-sync-merge-modal'
import GitSyncConflictModal from './git-sync-conflict-modal'
import GitSyncExportModal from './git-sync-export-modal'
import GitSyncNeedAuthModal from './git-sync-need-auth-modal'
import GitSyncNeedPermissionModal from './git-sync-need-permission-modal'
import GitSyncConfirmUnlinkModal from './git-sync-confirm-unlink-modal'
import GitSyncUnlinkUnavailableModal from './git-sync-unlink-unavailable-modal'
import GitSyncCannotExportModal from './git-sync-cannot-export-modal'
import GitHubBranchSelector from '../github-branch-selector'

import {
  GitSyncModalStatus,
  ProjectSyncState,
} from '../../types/git-sync-types'

type GitSyncModalProps = {
  show: boolean
  handleHide: () => void
  projectId: string
  projectName: string
  modalStatus: GitSyncModalStatus
  setModalStatus: (modalStatus: GitSyncModalStatus) => void
}

function GitSyncModal({
  show,
  handleHide,
  projectId,
  projectName,
  modalStatus,
  setModalStatus,
}: GitSyncModalProps) {
  const { t } = useTranslation()
  const [commitMessage, setCommitMessage] = useState('')
  const [acceptedHead, setAcceptedHead] = useState('')
  const [errorMessage, setErrorMessage] = useState('')
  const [retry, setRetry] = useState(0)
  const [busy, setBusy] = useState(false)
  const [syncResult, setSyncResult] = useState<'synced' | 'received' | null>(
    null
  )

  const [projectSyncState, setProjectSyncState] =
    useState<ProjectSyncState | null>(null)

  useEffect(() => {
    if (!show) setSyncResult(null)
  }, [show])

  useEffect(() => {
    if (!show) return
    if (modalStatus !== 'loading') return

    const controller = new AbortController()
    const options = { signal: controller.signal, swallowAbortError: false }
    setProjectSyncState(null)
    setErrorMessage('')

    const fetchProjectState = () => {
      getJSON<ProjectSyncState>(`/project/${projectId}/github-sync/state`, options)
        .then(pss => {
          if (controller.signal.aborted) return
          setProjectSyncState(pss)
          switch (pss.mergeStatus) {
            // pss.ownerEmail is set to the email address of the project owner
            // or null if the user is the project owner
            // only owner can export project to git server
            case 'need-export':
              if (!pss.ownerEmail) setModalStatus('need-export')
              else setModalStatus('cannot-export')
              break

            case 'clean':
            case 'diverged':
            case 'deleted':
              setModalStatus('merge-overview')
              break

            case 'conflict':
              setModalStatus('show-conflict')
              break

            // user does not have push permission to repo
            // pss.ownerEmail is set to the email address of the owner
            // or null if the user is the project owner
            // if the user is owner, it seems that repo is not accessible
            case 'need-permission': {
              if (!pss.ownerEmail) setModalStatus('unlink-unavailable')
              else setModalStatus('need-permission')
              break
            }
          }
        })
        .catch(err => {
          if (controller.signal.aborted) return
          debugConsole.error(err?.data?.message || err?.message || err)
          setErrorMessage(t('generic_something_went_wrong'))
        })
    }

    const fetchConnectionStatus = () => {
      getJSON<boolean>('/user/github-sync/status', options)
        .then(isConnected => {
          if (controller.signal.aborted) return
          if (!isConnected) {
            setModalStatus('need-auth')
            return
          }
          fetchProjectState()
        })
        .catch(err => {
          if (controller.signal.aborted) return
          debugConsole.error(err?.data?.message || err?.message || err)
          setErrorMessage(t('generic_something_went_wrong'))
        })
    }

    fetchConnectionStatus()
    // Closing does not unmount this modal. Ignore late responses as well as
    // aborting the requests, so an earlier opening cannot change current state.
    return () => controller.abort()
  }, [show, modalStatus, projectId, retry, setModalStatus, t])

  return (
    <OLModal
      show={show}
      onHide={() => {
        if (!busy) handleHide()
      }}
      backdrop="static"
      keyboard={!busy}
      themed
    >
      <OLModalHeader closeButton={!busy}>
        <div className="overflow-hidden">
          <OLModalTitle>{t('sync_with_github')}</OLModalTitle>
          {projectSyncState?.repoFullName && <a
            className="d-block mt-1 text-break"
            href={`https://github.com/${projectSyncState.repoFullName}`}
            target="_blank"
            rel="noreferrer noopener"
          >{projectSyncState.repoFullName}</a>}
        </div>
      </OLModalHeader>

      {/* Local branch navigation must remain available without GitHub auth.
          Do not offer competing actions while a Sync/unlink is executing. */}
      {show &&
        !busy &&
        ![
          'run-merge',
          'run-merge-resolved',
          'run-accept-history',
          'confirm-unlink',
        ].includes(modalStatus) && (
          <GitHubBranchSelector projectId={projectId} refreshKey={show} />
        )}

      {modalStatus === 'loading' && (
        <GitSyncLoadingModal
          handleHide={handleHide}
          onRetry={() => setRetry(value => value + 1)}
          errorMessage={errorMessage}
        />
      )}

      {modalStatus === 'need-export' && (
        <GitSyncExportModal
          projectId={projectId}
          projectName={projectName}
          handleHide={handleHide}
          setModalStatus={setModalStatus}
        />
      )}

      {modalStatus === 'cannot-export' && projectSyncState && (
        <GitSyncCannotExportModal
          projectSyncState={projectSyncState}
          handleHide={handleHide}
        />
      )}

      {modalStatus === 'need-auth' && (
        <GitSyncNeedAuthModal handleHide={handleHide} />
      )}

      {modalStatus === 'need-permission' && projectSyncState && (
        <GitSyncNeedPermissionModal
          handleHide={handleHide}
          projectSyncState={projectSyncState}
        />
      )}

      {modalStatus === 'merge-overview' && projectSyncState && (
        <GitSyncMergeOverviewModal
          embedded
          projectId={projectId}
          projectSyncState={projectSyncState}
          setModalStatus={setModalStatus}
          handleHide={handleHide}
          commitMessage={commitMessage}
          setCommitMessage={setCommitMessage}
          syncResult={syncResult}
          onAcceptHistory={head => {
            setAcceptedHead(head)
            setModalStatus('run-accept-history')
          }}
        />
      )}

      {modalStatus === 'confirm-unlink' && projectSyncState && (
        <GitSyncConfirmUnlinkModal
          projectId={projectId}
          setBusy={setBusy}
          handleHide={handleHide}
        />
      )}

      {modalStatus === 'unlink-unavailable' && projectSyncState && (
        <GitSyncUnlinkUnavailableModal
          setModalStatus={setModalStatus}
          handleHide={handleHide}
          canUnlink={projectSyncState.canUnlink === true}
        />
      )}

      {(modalStatus === 'run-merge' ||
        modalStatus === 'run-accept-history' ||
        modalStatus === 'run-merge-resolved') && (
        <GitSyncMergeModal
          handleHide={handleHide}
          modalStatus={modalStatus}
          setModalStatus={setModalStatus}
          commitMessage={commitMessage}
          setCommitMessage={setCommitMessage}
          projectId={projectId}
          receiveOnly={projectSyncState?.canPush === false}
          setSyncResult={setSyncResult}
          setBusy={setBusy}
          acceptedHead={acceptedHead}
        />
      )}

      {modalStatus === 'show-conflict' && projectSyncState && (
        <GitSyncConflictModal
          projectSyncState={projectSyncState}
          handleHide={handleHide}
          setModalStatus={setModalStatus}
        />
      )}
    </OLModal>
  )
}

export default GitSyncModal
