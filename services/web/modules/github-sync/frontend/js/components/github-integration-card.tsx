import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useProjectContext } from '@/shared/context/project-context'
import GithubLogo from '@/shared/svgs/github-logo'
import IntegrationCard from '@/features/integrations-panel/integration-card'
import GitSyncModal from './modals/git-sync-modal'
import GitHubBranchSelector from './github-branch-selector'
import { GitSyncModalStatus } from '../types/git-sync-types'
import Notification from '@/shared/components/notification'

const GitHubSyncCard = () => {
  const { t } = useTranslation()

  const [showModal, setShowModal] = useState(false)
  const { projectId, name, project } = useProjectContext()
  const [modalStatus, setModalStatus] = useState<GitSyncModalStatus>('loading')

  return (
    <>
      {project?.githubSyncProtected && <Notification type="info" content={t('github_branch_protected')} />}
      {project?.githubSyncUnavailable && <Notification type="warning" content={t('github_branch_protection_unavailable')} />}
      <IntegrationCard
        title={t('github')}
        description={t('sync_with_a_github_repository')}
        icon={<GithubLogo size={32} />}
        showPaywallBadge={false}
        onClick={() => setShowModal(true)}
      />
      <GitHubBranchSelector projectId={projectId} refreshKey={showModal} />
      <GitSyncModal
        show={showModal}
        modalStatus={modalStatus}
        setModalStatus={setModalStatus}
        handleHide={() => {
          setShowModal(false)
          setModalStatus('loading')
        }}
        projectId={projectId}
        projectName={name}
      />
    </>
  )
}

export default GitHubSyncCard
