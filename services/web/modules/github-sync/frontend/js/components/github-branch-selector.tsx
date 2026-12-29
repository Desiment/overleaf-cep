import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getJSON, postJSON, FetchError } from '@/infrastructure/fetch-json'
import { useEditorManagerContext } from '@/features/ide-react/context/editor-manager-context'
import OLButton from '@/shared/components/ol/ol-button'
import OLIconButton from '@/shared/components/ol/ol-icon-button'
import OLFormSelect from '@/shared/components/ol/ol-form-select'
import OLFormLabel from '@/shared/components/ol/ol-form-label'
import Notification from '@/shared/components/notification'
import { navigateToBranch } from '../branch-navigation'
import GitHubDocumentArchive from './github-document-archive'
import GitHubGitGraph from './github-git-graph'
import GitHubGlobalSync from './github-global-sync'
import GitHubUnlink from './github-unlink'

type Branches = {
  linked: boolean
  currentBranch?: string
  branches?: string[]
  remoteUnavailable?: boolean
  canSync?: boolean
  canUnlink?: boolean
}

export default function GitHubBranchSelector({
  projectId,
  refreshKey,
}: {
  projectId: string
  refreshKey: boolean
}) {
  const { t } = useTranslation()
  const { openDocs } = useEditorManagerContext()
  const [data, setData] = useState<Branches>()
  const [selected, setSelected] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [showTools, setShowTools] = useState(false)

  useEffect(() => {
    let active = true
    getJSON<Branches>(`/project/${projectId}/github-sync/branches`)
      .then(result => {
        if (!active) return
        setData(result)
        setSelected(result.currentBranch || '')
        setError('')
      })
      .catch(() => {
        if (active) setError(t('generic_something_went_wrong'))
      })
    return () => {
      active = false
    }
  }, [projectId, refreshKey, reload, t])

  const openBranch = async () => {
    setBusy(true)
    setError('')
    try {
      await navigateToBranch(
        openDocs,
        () =>
          postJSON<{ projectId: string }>(
            `/project/${projectId}/github-sync/branch`,
            {
              body: { branchName: selected },
            }
          ),
        url => window.location.assign(url),
        t('github_branch_unsaved')
      )
    } catch (err) {
      setError(
        (err instanceof FetchError && err.data?.message) || (err instanceof Error ? err.message : t('generic_something_went_wrong'))
      )
      setBusy(false)
    }
  }

  if (data && !data.linked) return data.canUnlink ? <GitHubUnlink projectId={projectId} /> : null
  return (
    <div className="p-3 border-bottom">
      {data?.linked && (
        <>
          <OLFormLabel htmlFor="github-project-branch">
            {t('github_branch')}
          </OLFormLabel>
          <div className="d-flex align-items-center gap-2">
            <OLFormSelect
              id="github-project-branch"
              value={selected}
              disabled={busy}
              onChange={event => setSelected(event.target.value)}
            >
              {data.branches?.map(branch => (
                <option key={branch} value={branch}>
                  {branch}
                </option>
              ))}
            </OLFormSelect>
            <OLIconButton
              icon="refresh"
              variant="ghost"
              accessibilityLabel={t('github_refresh_branches')}
              disabled={busy}
              onClick={() => setReload(value => value + 1)}
            />
          </div>
          {selected && selected !== data.currentBranch && <OLButton
            variant="secondary"
            className="mt-2"
            disabled={busy || !selected || selected === data.currentBranch}
            onClick={openBranch}
          >
            {busy ? t('loading') : t('change_github_branch')}
          </OLButton>}
          {data.remoteUnavailable && (
            <Notification
              type="warning"
              content={t('github_branches_local_only')}
            />
          )}
          <div className="mt-3 d-flex flex-wrap align-items-center justify-content-between gap-2">
            {data.canSync && <GitHubGlobalSync projectId={projectId} onRefresh={() => setReload(value => value + 1)} />}
            <OLButton variant="ghost" aria-expanded={showTools} aria-controls="github-repository-tools" onClick={() => setShowTools(value => !value)}>
              {t('github_repository_tools')}
            </OLButton>
          </div>
          {showTools && <div id="github-repository-tools" className="mt-3">
            <p className="small">{t('github_branch_navigation_description')}</p>
            <div className="d-flex flex-wrap gap-2">
              <GitHubGitGraph projectId={projectId} />
              <GitHubDocumentArchive projectId={projectId} />
            </div>
            {data.canUnlink && <div className="border-top mt-3 pt-2"><GitHubUnlink projectId={projectId} /></div>}
          </div>}
        </>
      )}
      {error && <Notification type="error" content={error} />}
    </div>
  )
}
