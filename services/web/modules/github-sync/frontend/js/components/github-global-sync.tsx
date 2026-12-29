import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getJSON, postJSON, FetchError } from '@/infrastructure/fetch-json'
import { useEditorManagerContext } from '@/features/ide-react/context/editor-manager-context'
import OLButton from '@/shared/components/ol/ol-button'
import Notification from '@/shared/components/notification'
import { OLModal, OLModalHeader, OLModalTitle, OLModalBody, OLModalFooter } from '@/shared/components/ol/ol-modal'
import { navigateToBranch } from '../branch-navigation'

type Branch = {
  branchName: string
  projectId?: string
  status: 'pending' | 'running' | 'synced' | 'unchanged' | 'conflict' | 'history-required' | 'deleted' | 'removed' | 'error'
  receiveOnly?: boolean
  error?: string
}
type Plan = { rootProjectId: string; canDelete: boolean; branches: Branch[] }
type HistoryOverview = { diverged: boolean; deleted?: boolean; head?: string; isProjectUpdated: boolean | null }
type HistoryConfirmation = { branch: Branch; head: string; isProjectUpdated: boolean | null }

export default function GitHubGlobalSync({ projectId, onRefresh }: { projectId: string; onRefresh: () => void }) {
  const { t } = useTranslation()
  const { openDocs } = useEditorManagerContext()
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(false)
  const [branches, setBranches] = useState<Branch[]>([])
  const [canDelete, setCanDelete] = useState(false)
  const [anchorId, setAnchorId] = useState<string | null>(projectId)
  const [confirm, setConfirm] = useState<Branch | null>(null)
  const [historyConfirmation, setHistoryConfirmation] = useState<HistoryConfirmation | null>(null)
  const [error, setError] = useState('')
  const labels = {
    pending: t('github_global_pending'), running: t('github_global_running'),
    synced: t('github_global_synced'), unchanged: t('github_global_unchanged'),
    conflict: t('github_global_conflict'), 'history-required': t('github_global_history_required'),
    deleted: t('github_global_deleted'), removed: t('github_global_removed'), error: t('github_global_error'),
  }
  const message = (err: unknown) =>
    (err instanceof FetchError && err.data?.message) || (err instanceof Error ? err.message : t('generic_something_went_wrong'))
  const update = (branch: Branch) => setBranches(rows => rows.map(row => row.branchName === branch.branchName ? branch : row))
  const flush = async () => {
    await openDocs.awaitBufferedOps(AbortSignal.timeout(10000))
    if (openDocs.hasUnsavedChanges()) throw new Error(t('github_branch_unsaved'))
  }

  const run = async () => {
    if (!anchorId) return
    setBusy(true)
    setError('')
    setConfirm(null)
    setHistoryConfirmation(null)
    setBranches([])
    try {
      await flush()
      const plan = await postJSON<Plan>(`/project/${anchorId}/github-sync/global/plan`)
      setBranches(plan.branches)
      setCanDelete(plan.canDelete)
      setAnchorId(plan.rootProjectId)
      // Use exactly the branch list captured at the start, including temporary
      // branches. No week ordering, cross-branch merge or history confirmation.
      for (const branch of plan.branches) {
        if (branch.status === 'deleted') continue
        update({ ...branch, status: 'running' })
        try {
          update(await postJSON<Branch>(`/project/${plan.rootProjectId}/github-sync/global/branch`, {
            body: { branchName: branch.branchName },
          }))
        } catch (err) {
          update({ ...branch, status: 'error', error: message(err) })
        }
      }
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
      onRefresh()
    }
  }

  const remove = async () => {
    if (!confirm?.projectId || !anchorId) return
    const branch = confirm
    setBusy(true)
    setError('')
    try {
      await flush()
      const result = await postJSON<{ rootProjectId: string | null }>(`/project/${anchorId}/github-sync/global/delete-branch`, {
        body: { targetProjectId: branch.projectId, branchName: branch.branchName, confirmed: true },
      })
      update({ ...branch, status: 'removed' })
      setAnchorId(result.rootProjectId)
      setConfirm(null)
      onRefresh()
      if (branch.projectId === projectId) {
        window.location.assign(result.rootProjectId ? `/project/${result.rootProjectId}` : '/project')
      }
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
    }
  }

  const reviewHistory = async (branch: Branch) => {
    if (busy || !branch.projectId) return
    setBusy(true)
    setError('')
    setConfirm(null)
    setHistoryConfirmation(null)
    update({ ...branch, error: undefined })
    try {
      const overview = await getJSON<HistoryOverview | null>(`/project/${branch.projectId}/github-sync/merge/overview`)
      if (!overview?.diverged || !overview.head || overview.deleted) {
        throw new Error(t('github_global_history_changed'))
      }
      setHistoryConfirmation({ branch, head: overview.head, isProjectUpdated: overview.isProjectUpdated })
    } catch (err) {
      update({ ...branch, error: message(err) })
    } finally {
      setBusy(false)
    }
  }

  const acceptHistory = async () => {
    if (busy || !historyConfirmation?.branch.projectId) return
    const { branch, head } = historyConfirmation
    setBusy(true)
    setError('')
    try {
      await flush()
      const result = await postJSON<{ mergeStatus: string; canPush?: boolean }>(`/project/${branch.projectId}/github-sync/accept-history`, {
        body: { confirmed: true, expectedHead: head },
      })
      if (result.mergeStatus !== 'clean' && result.mergeStatus !== 'conflict') {
        throw new Error(t('generic_something_went_wrong'))
      }
      update({ ...branch, status: result.mergeStatus === 'conflict' ? 'conflict' : 'synced', receiveOnly: result.canPush === false, error: undefined })
      onRefresh()
    } catch (err) {
      update({ ...branch, error: message(err) })
    } finally {
      // A failure, including a moved remote head, requires a fresh review.
      setHistoryConfirmation(null)
      setBusy(false)
    }
  }

  const open = async (targetId: string) => {
    setBusy(true)
    try {
      await navigateToBranch(openDocs, async () => ({ projectId: targetId }), url => window.location.assign(url), t('github_branch_unsaved'))
    } catch (err) {
      setError(message(err))
      setBusy(false)
    }
  }

  return <>
    <OLButton variant="secondary" onClick={() => setShow(true)}>{t('github_global_sync')}</OLButton>
    <OLModal show={show} onHide={() => { if (!busy) { setShow(false); setHistoryConfirmation(null) } }} backdrop="static" keyboard={!busy} size="lg" themed>
      <OLModalHeader closeButton={!busy}><OLModalTitle>{t('github_global_sync')}</OLModalTitle></OLModalHeader>
      <OLModalBody>
        <p>{t('github_global_description')}</p>
        {error && <Notification type="error" content={error} />}
        <div aria-live="polite" aria-busy={busy}>
          {branches.map(branch => <div key={branch.branchName} className="mb-3">
            <strong>{branch.branchName}</strong>{': '}{labels[branch.status]}
            {branch.receiveOnly && <p className="small">{t('github_receive_only')}</p>}
            {branch.error && <Notification type="error" content={branch.error} />}
            {branch.projectId && branch.status !== 'removed' && <div className="d-flex flex-wrap gap-2">
              <OLButton variant="secondary" disabled={busy} onClick={() => open(branch.projectId!)}>{t('github_global_open_branch')}</OLButton>
              {branch.status === 'history-required' && historyConfirmation?.branch.projectId !== branch.projectId && <OLButton variant="danger-ghost" disabled={busy} onClick={() => reviewHistory(branch)}>{t('github_accept_history')}</OLButton>}
              {branch.status === 'deleted' && canDelete && <OLButton variant="danger-ghost" disabled={busy} onClick={() => { setConfirm(branch); setHistoryConfirmation(null) }}>{t('github_global_remove_branch')}</OLButton>}
            </div>}
            {historyConfirmation && historyConfirmation.branch.projectId === branch.projectId && <div className="mt-2">
              {historyConfirmation.isProjectUpdated !== null && <p>{t(historyConfirmation.isProjectUpdated ? 'github_local_changes_pending' : 'github_no_local_changes')}</p>}
              <Notification type="warning" content={t('github_accept_history_confirmation', { sha: historyConfirmation.head })} />
              <OLButton variant="secondary" disabled={busy} onClick={() => setHistoryConfirmation(null)}>{t('cancel')}</OLButton>{' '}
              <OLButton variant="danger" disabled={busy} onClick={acceptHistory}>{t('github_confirm_accept_history')}</OLButton>
            </div>}
          </div>)}
        </div>
        {confirm && <div>
          <Notification type="warning" content={t('github_global_remove_confirmation', { branch: confirm.branchName })} />
          <OLButton variant="secondary" disabled={busy} onClick={() => setConfirm(null)}>{t('cancel')}</OLButton>{' '}
          <OLButton variant="danger" disabled={busy} onClick={remove}>{t('github_global_confirm_remove')}</OLButton>
        </div>}
      </OLModalBody>
      <OLModalFooter>
        <OLButton variant="secondary" disabled={busy} onClick={() => { setShow(false); setHistoryConfirmation(null) }}>{t('close')}</OLButton>
        <OLButton variant="primary" disabled={busy || !anchorId} onClick={run}>{busy ? t('loading') : t('github_global_start')}</OLButton>
      </OLModalFooter>
    </OLModal>
  </>
}
