import { useTranslation } from 'react-i18next'
import { OLModalBody, OLModalFooter } from '@/shared/components/ol/ol-modal'
import OLButton from '@/shared/components/ol/ol-button'
import Notification from '@/shared/components/notification'

type GitSyncLoadingModalProps = {
  handleHide: () => void
  onRetry: () => void
  errorMessage: string | null
}
const GitSyncLoadingModal = ({
  handleHide,
  onRetry,
  errorMessage,
}: GitSyncLoadingModalProps) => {
  const { t } = useTranslation()

  return (
    <>
      <OLModalBody>
        {!errorMessage && (
          <div role="status" className="loading align-items-start">
            <div
              aria-hidden="true"
              data-testid="ol-spinner"
              className="spinner-border spinner-border-sm"
            ></div>
            {t('checking_project_github_status')}
          </div>
        )}

        {errorMessage && <Notification type="error" content={errorMessage} />}
      </OLModalBody>

      <OLModalFooter>
        {errorMessage && (
          <OLButton variant="primary" onClick={onRetry}>
            {t('try_again')}
          </OLButton>
        )}
        <OLButton variant="secondary" onClick={handleHide}>
          {t('cancel')}
        </OLButton>
      </OLModalFooter>
    </>
  )
}

export default GitSyncLoadingModal
