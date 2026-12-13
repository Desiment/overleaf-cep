import { useTranslation, Trans } from 'react-i18next'
import useAsync from '@/shared/hooks/use-async'
import { deleteJSON, FetchError } from '@/infrastructure/fetch-json'
import { OLModalBody, OLModalFooter } from '@/shared/components/ol/ol-modal'
import OLButton from '@/shared/components/ol/ol-button'
import Notification from '@/shared/components/notification'
import { debugConsole } from '@/utils/debugging'
import { GitSyncModalStatus } from '../../types/git-sync-types'

type GitSyncUnlinkUnavailableModalProps = {
  handleHide: () => void
  setModalStatus: (modalStatus: GitSyncModalStatus) => void
  projectId: string
  canUnlink: boolean
}

const GitSyncUnlinkUnavailableModal = ({
  handleHide,
  setModalStatus,
  projectId,
  canUnlink,
}: GitSyncUnlinkUnavailableModalProps) => {
  const { t } = useTranslation()

  const { error, isLoading, runAsync } = useAsync<void>()

  const handleUnlink = () => {
    runAsync(deleteJSON(`/project/${projectId}/github-sync`))
      .then(() => setModalStatus('need-export'))
      .catch(err =>
        debugConsole.error(err?.data?.message || err?.message || err)
      )
  }

  return (
    <>
      <OLModalBody>
        <Notification
          type="error"
          content={t('github_sync_repository_not_found_description')}
        />

        {error && (
          <Notification
            type="error"
            content={
              error instanceof FetchError && error.response?.status === 403 ? (
                <Trans
                  i18nKey="ask_proj_owner_to_unlink_from_current_github"
                  values={{ projectOwnerEmail: error?.data?.ownerEmail ?? '?' }}
                  components={[
                    error?.data?.ownerEmail ? (
                      <a href={`mailto:${error.data.ownerEmail}`} />
                    ) : (
                      <></>
                    ),
                  ]}
                />
              ) : (
                (error instanceof FetchError && error.data?.message) ||
                t('something_went_wrong_server')
              )
            }
          />
        )}
      </OLModalBody>

      <OLModalFooter>
        <div className="d-flex gap-2">
          {canUnlink && (
            <OLButton
              variant="primary"
              onClick={handleUnlink}
              disabled={isLoading}
            >
              {t('unlink_github_repository')}
            </OLButton>
          )}
          <OLButton
            variant="secondary"
            onClick={() => setModalStatus('loading')}
            disabled={isLoading}
          >
            {t('try_again')}
          </OLButton>

          <OLButton variant="secondary" onClick={handleHide}>
            {t('cancel')}
          </OLButton>
        </div>
      </OLModalFooter>
    </>
  )
}

export default GitSyncUnlinkUnavailableModal
