import { useTranslation } from 'react-i18next'
import { OLModalBody, OLModalFooter } from '@/shared/components/ol/ol-modal'
import OLButton from '@/shared/components/ol/ol-button'
import Notification from '@/shared/components/notification'
import { GitSyncModalStatus } from '../../types/git-sync-types'

export default function GitSyncUnlinkUnavailableModal({ handleHide, setModalStatus, canUnlink }: {
  handleHide: () => void
  setModalStatus: (status: GitSyncModalStatus) => void
  canUnlink: boolean
}) {
  const { t } = useTranslation()
  return <>
    <OLModalBody><Notification type="error" content={t('github_sync_repository_not_found_description')} /></OLModalBody>
    <OLModalFooter>
      {canUnlink && <OLButton variant="primary" onClick={() => setModalStatus('confirm-unlink')}>{t('unlink_github_repository')}</OLButton>}
      <OLButton variant="secondary" onClick={() => setModalStatus('loading')}>{t('try_again')}</OLButton>
      <OLButton variant="secondary" onClick={handleHide}>{t('cancel')}</OLButton>
    </OLModalFooter>
  </>
}
