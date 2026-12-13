import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { defineWebGitGraph, WebGitGraphElement } from '@web-git-graph/web'
import type { GitGraphCommitDetails } from '@web-git-graph/protocol'
import { getJSON } from '@/infrastructure/fetch-json'
import { useActiveOverallTheme } from '@/shared/hooks/use-active-overall-theme'
import OLButton from '@/shared/components/ol/ol-button'
import Notification from '@/shared/components/notification'
import { createSnapshotProvider } from '../git-graph-provider'
import type { GitGraphResponse } from '../types/git-graph'

export default function GitHubGitGraphView({
  projectId,
  data,
  onRefresh,
}: {
  projectId: string
  data: GitGraphResponse
  onRefresh: () => void
}) {
  const { t } = useTranslation()
  const theme = useActiveOverallTheme()
  const host = useRef<HTMLDivElement>(null)
  const graphRef = useRef<WebGitGraphElement>()
  const [detailError, setDetailError] = useState(false)
  const [filesTruncated, setFilesTruncated] = useState(false)

  useEffect(() => {
    defineWebGitGraph()
    const graph = document.createElement('web-git-graph')
    graphRef.current = graph
    graph.avatars = false
    graph.style.height = '60vh'
    const abort = new AbortController()
    let active = true
    let selected = ''
    graph.addEventListener('gitgraph-commit-select', event => {
      selected = event.detail.commit.oid
      setDetailError(false)
      setFilesTruncated(false)
    })
    graph.addEventListener('gitgraph-error', () => {
      if (active) setDetailError(true)
    })
    graph.addEventListener('gitgraph-refresh', event => {
      event.preventDefault()
      onRefresh()
    })
    graph.provider = createSnapshotProvider(data.page, async sha => {
      const details = await getJSON<
        GitGraphCommitDetails & { hasMoreFiles: boolean }
      >(`/project/${projectId}/github-sync/graph/commit/${sha}`, {
        signal: abort.signal,
      })
      if (active && selected === sha) setFilesTruncated(details.hasMoreFiles)
      return details
    })
    host.current!.appendChild(graph)
    return () => {
      active = false
      abort.abort()
      graph.remove()
      graphRef.current = undefined
    }
  }, [data, projectId, onRefresh])

  useEffect(() => {
    if (graphRef.current) graphRef.current.theme = theme
  }, [theme, data])

  const baseIsVisible = data.page.commits.some(
    commit => commit.oid === data.lastSyncCommit
  )
  return (
    <>
      {data.lastSyncCommit && (
        <p>
          {t('github_sync_base_commit')}:{' '}
          <a
            href={`https://github.com/${data.repoFullName}/commit/${data.lastSyncCommit}`}
            target="_blank"
            rel="noreferrer noopener"
          >
            {data.lastSyncCommit.slice(0, 7)}
          </a>{' '}
          {baseIsVisible ? (
            <OLButton
              variant="secondary"
              size="sm"
              onClick={() => {
                const graph = graphRef.current
                if (!graph || !data.lastSyncCommit) return
                // Clear the graph's view filter, not the Overleaf branch selection.
                graph.refs = []
                // The in-memory provider resolves before this microtask.
                const sha = data.lastSyncCommit
                queueMicrotask(() => {
                  if (graphRef.current !== graph) return
                  graph.selectCommit(sha)
                  graph.focusCommit(sha)
                })
              }}
            >
              {t('github_graph_show_sync_base')}
            </OLButton>
          ) : (
            <span>{t('github_graph_base_outside')}</span>
          )}
        </p>
      )}
      {detailError && (
        <Notification type="error" content={t('github_graph_details_error')} />
      )}
      {filesTruncated && (
        <Notification type="info" content={t('github_graph_files_truncated')} />
      )}
      <div ref={host} />
    </>
  )
}
