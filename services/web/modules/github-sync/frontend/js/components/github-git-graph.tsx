import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FetchError, getJSON } from '@/infrastructure/fetch-json'
import OLButton from '@/shared/components/ol/ol-button'
import Notification from '@/shared/components/notification'
import {
  OLModal,
  OLModalHeader,
  OLModalTitle,
  OLModalBody,
  OLModalFooter,
} from '@/shared/components/ol/ol-modal'
import type { GitGraphResponse } from '../types/git-graph'

// Keep the renderer out of the editor's initial bundle and load it on demand.
const GitHubGitGraphView = lazy(() => import('./github-git-graph-view'))

export default function GitHubGitGraph({ projectId }: { projectId: string }) {
  const { t } = useTranslation()
  const [show, setShow] = useState(false)
  const [data, setData] = useState<GitGraphResponse>()
  const [error, setError] = useState<'auth' | 'unavailable'>()
  const [reload, setReload] = useState(0)
  const refresh = useCallback(() => setReload(value => value + 1), [])

  useEffect(() => {
    if (!show) return
    const abort = new AbortController()
    let active = true
    setData(undefined)
    setError(undefined)
    getJSON<GitGraphResponse>(`/project/${projectId}/github-sync/graph`, {
      signal: abort.signal,
    })
      .then(result => {
        if (active) setData(result)
      })
      .catch(err => {
        if (active)
          setError(
            err instanceof FetchError &&
              err.data?.code === 'github_auth_required'
              ? 'auth'
              : 'unavailable'
          )
      })
    return () => {
      active = false
      abort.abort()
    }
  }, [show, projectId, reload])

  return (
    <>
      <OLButton variant="secondary" onClick={() => setShow(true)}>
        {t('github_graph')}
      </OLButton>
      <OLModal
        show={show}
        onHide={() => setShow(false)}
        dialogClassName="github-git-graph-modal"
        themed
        tabbableOptions={{ getShadowRoot: true }}
      >
        <OLModalHeader closeButton>
          <OLModalTitle>{t('github_graph')}</OLModalTitle>
        </OLModalHeader>
        <OLModalBody>
          <p>{t('github_graph_description')}</p>
          <p className="small">{t('github_graph_local_work')}</p>
          {!data && !error && <p role="status">{t('loading')}</p>}
          {error && (
            <Notification
              type="error"
              content={t(
                error === 'auth'
                  ? 'github_graph_auth'
                  : 'github_graph_unavailable'
              )}
            />
          )}
          {error === 'auth' && (
            <OLButton
              variant="primary"
              href="/user/github-sync/oauth2"
              target="_blank"
              rel="noopener noreferrer"
            >
              {t('link_to_github')}
            </OLButton>
          )}
          {data && (
            <>
              <p>
                <a
                  href={`https://github.com/${data.repoFullName}`}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  {data.repoFullName}
                </a>{' '}
                — {t('github_branch')}: <strong>{data.currentBranch}</strong>
              </p>
              <p className="small">
                {t('github_graph_limits', {
                  branches: data.maxBranches,
                  commits: data.commitsPerBranch,
                })}
              </p>
              {(data.historyTruncated || data.branchesTruncated) && (
                <Notification
                  type="info"
                  content={t('github_graph_truncated')}
                />
              )}
              <Suspense fallback={<p role="status">{t('loading')}</p>}>
                <GitHubGitGraphView
                  projectId={projectId}
                  data={data}
                  onRefresh={refresh}
                />
              </Suspense>
            </>
          )}
        </OLModalBody>
        <OLModalFooter>
          <OLButton
            variant="secondary"
            onClick={refresh}
            disabled={!data && !error}
          >
            {t('refresh')}
          </OLButton>
          <OLButton variant="secondary" onClick={() => setShow(false)}>
            {t('close')}
          </OLButton>
        </OLModalFooter>
      </OLModal>
    </>
  )
}
