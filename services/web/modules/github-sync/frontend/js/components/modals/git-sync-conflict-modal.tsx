import { useTranslation, Trans } from 'react-i18next'
import getMeta from '@/utils/meta'
import { OLModalBody, OLModalFooter } from '@/shared/components/ol/ol-modal'
import OLButton from '@/shared/components/ol/ol-button'
import Notification from '@/shared/components/notification'

import {
  ProjectSyncState,
  GitSyncModalStatus,
} from '../../types/git-sync-types'

type GitSyncConflictModalProps = {
  projectSyncState: ProjectSyncState
  handleHide: () => void
  setModalStatus: (modalStatus: GitSyncModalStatus) => void
}

const GitSyncConflictModal = ({
  projectSyncState,
  handleHide,
  setModalStatus,
}: GitSyncConflictModalProps) => {
  const { t } = useTranslation()
  const { appName } = getMeta('ol-ExposedSettings')

  return (
    <>
      <OLModalBody>
        <Notification
          type="warning"
          content={t('github_merge_failed_error', { appName })}
        />
        <p className="mt-2">
          <Trans
            i18nKey="github_manual_merge_target_prompt"
            values={{
              source: projectSyncState.unmergedBranchName,
              target: projectSyncState.defaultBranchName,
            }}
            components={[<b />, <b />]}
          />
        </p>
        {projectSyncState.reconciliation && (
          <>
            <Notification type="warning" content={t('github_reconciliation_conflicts')} />
            <ul>{projectSyncState.conflictPaths?.map(path => <li key={path}>{path}</li>)}</ul>
          </>
        )}
        <a
          href={`https://github.com/${projectSyncState.repoFullName}/compare/${encodeURIComponent(projectSyncState.defaultBranchName)}...${encodeURIComponent(projectSyncState.unmergedBranchName || '')}`}
          target="_blank"
          rel="noreferrer noopener"
        >
          {t('github_view_conflict')}
        </a>
        {projectSyncState.canPush === false && (
          <p>{t('github_conflict_requires_push')}</p>
        )}
      </OLModalBody>
      <OLModalFooter>
        <OLButton variant="secondary" onClick={handleHide}>
          {t('close')}
        </OLButton>
        <OLButton
          variant="primary"
          onClick={() => setModalStatus('run-merge-resolved')}
        >
          {t('continue_github_merge')}
        </OLButton>
      </OLModalFooter>
    </>
  )
}

export default GitSyncConflictModal
