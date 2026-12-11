import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useAsync from '@/shared/hooks/use-async'
import { getJSON } from '@/infrastructure/fetch-json'
import { OLModalBody, OLModalFooter } from '@/shared/components/ol/ol-modal'
import OLForm from '@/shared/components/ol/ol-form'
import OLFormGroup from '@/shared/components/ol/ol-form-group'
import OLFormControl from '@/shared/components/ol/ol-form-control'
import OLFormLabel from '@/shared/components/ol/ol-form-label'
import OLRow from '@/shared/components/ol/ol-row'
import OLCol from '@/shared/components/ol/ol-col'
import OLButton from '@/shared/components/ol/ol-button'
import OLIconButton from '@/shared/components/ol/ol-icon-button'
import Notification from '@/shared/components/notification'
import { debugConsole } from '@/utils/debugging'
import {
  ProjectSyncState,
  GitSyncModalStatus,
} from '../../types/git-sync-types'

type GitSyncMergeOverviewModalProps = {
  handleHide: () => void
  setModalStatus: (modalStatus: GitSyncModalStatus) => void
  projectSyncState: ProjectSyncState
  projectId: string
  commitMessage: string
  setCommitMessage: (message: string) => void
  syncResult?: 'synced' | 'received' | null
  onAcceptHistory?: (head: string) => void
}

type GitCommit = {
  message: string
  author: {
    name: string
    email: string
    date: string
  }
  sha: string
}

type UnmergedCommitsResponse = {
  commits: GitCommit[]
  diverged: boolean
  isProjectUpdated: boolean | null
  head?: string
  deleted?: boolean
  protected?: boolean
}

const GitSyncMergeOverviewModal = ({
  handleHide,
  setModalStatus,
  projectSyncState,
  projectId,
  commitMessage,
  setCommitMessage,
  syncResult,
  onAcceptHistory,
}: GitSyncMergeOverviewModalProps) => {
  const { t } = useTranslation()
  const appName = 'Overleaf'

  const { data, setData, error, isSuccess, isLoading, runAsync } =
    useAsync<UnmergedCommitsResponse | null>()

  const [confirmHistory, setConfirmHistory] = useState(false)
  const receiveOnly = data?.protected || projectSyncState.canPush === false

  const loadUnmergedCommits = () => {
    setConfirmHistory(false)
    setData(null)

    runAsync(getJSON(`/project/${projectId}/github-sync/merge/overview`))
      .then(data => {
        if (!data) setModalStatus('loading')
      })
      .catch(err => {
        debugConsole.error(err?.data?.message || err?.message || err)
        if (
          err?.info?.statusCode === 403 ||
          err?.info?.statusCode === 404 ||
          err?.info?.statusCode === 401
        )
          setModalStatus('loading')
      })
  }

  useEffect(() => {
    loadUnmergedCommits()
  }, [projectId, runAsync])

  return (
    <>
      <OLModalBody>
        <p>
          {t('project_linked_to')}:&nbsp;
          <a
            href={`https://github.com/${projectSyncState.repoFullName}`}
            target="_blank"
            rel="noreferrer noopener"
          >
            {projectSyncState.repoFullName}
          </a>
        </p>
        <p>
          {t('github_branch')}:{' '}
          <strong>{projectSyncState.defaultBranchName}</strong>
        </p>
        <p className="small">
          {t('github_last_completed_sync')}:{' '}
          {projectSyncState.lastSyncAt ? (
            <time dateTime={projectSyncState.lastSyncAt}>
              {new Date(projectSyncState.lastSyncAt).toLocaleString()}
            </time>
          ) : (
            t('github_sync_time_not_recorded')
          )}
        </p>
        {projectSyncState.lastSyncCommit && (
          <p className="small">
            {t('github_sync_base_commit')}:{' '}
            <a
              href={`https://github.com/${projectSyncState.repoFullName}/commit/${projectSyncState.lastSyncCommit}`}
              target="_blank"
              rel="noreferrer noopener"
            >
              {projectSyncState.lastSyncCommit.slice(0, 7)}
            </a>
          </p>
        )}
        {syncResult && (
          <Notification
            type="success"
            content={t(
              syncResult === 'received'
                ? 'github_receive_completed'
                : 'github_sync_completed'
            )}
          />
        )}

        {isLoading && (
          <>
            <div role="status" className="loading align-items-start">
              <div
                aria-hidden="true"
                data-testid="ol-spinner"
                className="spinner-border spinner-border-sm"
              ></div>
              {t('loading')}
            </div>
          </>
        )}

        {isSuccess && data && (
          <>
            <hr />

            {data.deleted && <Notification type="warning" content={t('github_branch_deleted')} />}
            {data.protected && <Notification type="info" content={t('github_branch_protected')} />}

            {data.diverged && (
              <Notification
                type="warning"
                content={t('github_repository_diverged')}
              />
            )}
            {data.isProjectUpdated !== null && <p>
              {t(
                data.isProjectUpdated
                  ? 'github_local_changes_pending'
                  : 'github_no_local_changes'
              )}
            </p>}

            {confirmHistory && data.diverged && data.head && (
              <Notification type="warning" content={t('github_accept_history_confirmation', { sha: data.head })} />
            )}

            <h3 className="github-sync-commits-heading">
              {t('recent_commits_in_github')}

              <OLIconButton
                icon="refresh"
                size="sm"
                variant="ghost"
                onClick={loadUnmergedCommits}
                accessibilityLabel={t('refresh')}
              />
            </h3>

            {!data.deleted && !data.diverged && data.commits?.length === 0 && (
              <div>
                <p className="small">{t('no_new_commits_in_github')}</p>
              </div>
            )}

            {data.commits?.length > 0 && (
              <div style={{ maxHeight: '200px', overflow: 'auto' }}>
                {data.commits.map((commit: GitCommit) => (
                  <div key={commit.sha}>
                    <span className="small float-end">
                      <a
                        href={`https://github.com/${projectSyncState.repoFullName}/commit/${commit.sha}`}
                        target="_blank"
                        rel="noreferrer noopener"
                      >
                        {commit.sha.substring(0, 7)}
                      </a>
                    </span>

                    <a
                      href={`https://github.com/${projectSyncState.repoFullName}/commit/${commit.sha}`}
                      target="_blank"
                      className="commit-message"
                      rel="noreferrer noopener"
                    >
                      {commit.message}
                    </a>

                    <div className="small">
                      by {commit.author.name} &lt;{commit.author.email}&gt;
                    </div>
                  </div>
                ))}
              </div>
            )}

            {receiveOnly && (
              <Notification type="info" content={t('github_receive_only')} />
            )}

            {data.isProjectUpdated && !receiveOnly && !data.deleted && (
              <>
                <hr />
                <OLForm onSubmit={event => event.preventDefault()}>
                  <p>{t('sync_project_to_github_explanation', { appName })}</p>
                  <OLRow>
                    <OLCol xs={12}>
                      <OLFormGroup>
                        <OLFormLabel htmlFor="github-sync-commit-message">
                          {t('github_commit_message')}
                        </OLFormLabel>
                        <OLFormControl
                          id="github-sync-commit-message"
                          as="textarea"
                          rows={1}
                          value={commitMessage}
                          placeholder={t('github_commit_message_placeholder', {
                            appName,
                          })}
                          onChange={e => setCommitMessage(e.target.value)}
                        />
                      </OLFormGroup>
                    </OLCol>
                  </OLRow>
                </OLForm>
              </>
            )}
          </>
        )}

        {error && (
          <>
            <Notification
              type="error"
              content={t('generic_something_went_wrong')}
            />
            <OLButton variant="secondary" onClick={loadUnmergedCommits}>
              {t('try_again')}
            </OLButton>
          </>
        )}
        {projectSyncState.hasMultipleBranches && projectSyncState.isOwner && (
          <p className="small">{t('github_unlink_multiple_branches')}</p>
        )}
      </OLModalBody>

      <OLModalFooter>
        <div className="d-flex justify-content-between w-100">
          <div className="d-flex gap-2">
            {projectSyncState.canUnlink && (
              <OLButton
                variant="danger-ghost"
                onClick={() => setModalStatus('confirm-unlink')}
                disabled={!isSuccess || !data}
              >
                {t('unlink')}
              </OLButton>
            )}
          </div>

          <div className="d-flex gap-2">
            {isSuccess && data?.diverged && data.head && onAcceptHistory && (
              <OLButton variant="danger" onClick={() => {
                if (confirmHistory) onAcceptHistory(data.head!)
                else setConfirmHistory(true)
              }}>
                {t(confirmHistory ? 'github_confirm_accept_history' : 'github_accept_history')}
              </OLButton>
            )}
            <OLButton
              variant="primary"
              leadingIcon="sync"
              onClick={() => setModalStatus('run-merge')}
              disabled={
                !isSuccess ||
                !data ||
                data.diverged ||
                data.deleted ||
                !(
                  data.commits.length > 0 ||
                  (data.isProjectUpdated && !receiveOnly)
                )
              }
            >
              {t(
                receiveOnly
                  ? 'github_receive_changes'
                  : 'sync'
              )}
            </OLButton>

            <OLButton variant="secondary" onClick={handleHide}>
              {t('close')}
            </OLButton>
          </div>
        </div>
      </OLModalFooter>
    </>
  )
}

export default GitSyncMergeOverviewModal
