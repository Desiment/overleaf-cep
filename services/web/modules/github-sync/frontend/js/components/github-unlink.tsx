import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getJSON, deleteJSON, FetchError } from '@/infrastructure/fetch-json'
import { useEditorManagerContext } from '@/features/ide-react/context/editor-manager-context'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormSelect from '@/shared/components/ol/ol-form-select'
import OLFormLabel from '@/shared/components/ol/ol-form-label'
import Notification from '@/shared/components/notification'
import { OLModal, OLModalHeader, OLModalTitle, OLModalBody, OLModalFooter } from '@/shared/components/ol/ol-modal'
import { navigateToBranch } from '../branch-navigation'

type Plan = { repoFullName: string; branches: { projectId: string; branchName: string }[] }

export function GitHubUnlinkForm({ projectId, onCancel, onBusyChange }: {
  projectId: string
  onCancel: () => void
  onBusyChange: (busy: boolean) => void
}) {
  const { t } = useTranslation()
  const { openDocs } = useEditorManagerContext()
  const [plan, setPlan] = useState<Plan>()
  const [selected, setSelected] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const errorMessage = (err: unknown) => (err instanceof FetchError && err.data?.message) || (err instanceof Error ? err.message : t('generic_something_went_wrong'))

  useEffect(() => {
    let active = true
    setPlan(undefined)
    setSelected('')
    setConfirming(false)
    setError('')
    getJSON<Plan>(`/project/${projectId}/github-sync/unlink-plan`)
      .then(result => { if (active) setPlan(result) })
      .catch(err => { if (active) setError(errorMessage(err)) })
    return () => { active = false }
  }, [projectId, reload])

  const unlink = async () => {
    if (!plan || !selected || !confirming) return
    setBusy(true)
    onBusyChange(true)
    setError('')
    try {
      await navigateToBranch(openDocs, () => deleteJSON<{ projectId: string }>(`/project/${projectId}/github-sync`, {
        body: { confirmed: true, keepProjectId: selected, expectedProjectIds: plan.branches.map(branch => branch.projectId) },
      }), url => window.location.assign(url), t('github_branch_unsaved'))
    } catch (err) {
      setError(errorMessage(err))
      setConfirming(false)
    } finally {
      setBusy(false)
      onBusyChange(false)
    }
  }

  return <>
    <OLModalBody>
      <p>{t('github_unlink_selection_description')}</p>
      {plan && <>
        <p>{t('project_linked_to')}: {plan.repoFullName}</p>
        <OLFormLabel htmlFor="github-unlink-keep">{t('github_unlink_keep_branch')}</OLFormLabel>
        <OLFormSelect id="github-unlink-keep" value={selected} disabled={busy} onChange={event => {
          setSelected(event.target.value)
          setConfirming(false)
        }}>
          <option value="">{t('github_unlink_choose_branch')}</option>
          {plan.branches.map(branch => <option key={branch.projectId} value={branch.projectId}>{branch.branchName}</option>)}
        </OLFormSelect>
        {selected && <>
          <p>{t('github_unlink_discarded_branches')}</p>
          <ul>{plan.branches.filter(branch => branch.projectId !== selected).map(branch => <li key={branch.projectId}>{branch.branchName}</li>)}</ul>
          {plan.branches.length === 1 && <p>{t('github_unlink_no_discarded_branches')}</p>}
        </>}
        {confirming && <Notification type="warning" content={t('github_unlink_selection_confirmation', {
          branch: plan.branches.find(branch => branch.projectId === selected)?.branchName,
        })} />}
      </>}
      {!plan && !error && <p role="status">{t('loading')}</p>}
      {error && <Notification type="error" content={error} />}
    </OLModalBody>
    <OLModalFooter>
      <OLButton variant="secondary" disabled={busy} onClick={onCancel}>{t('cancel')}</OLButton>
      {error && <OLButton variant="secondary" disabled={busy} onClick={() => setReload(value => value + 1)}>{t('refresh')}</OLButton>}
      <OLButton variant="danger" disabled={busy || !plan || !selected} onClick={confirming ? unlink : () => setConfirming(true)}>
        {busy ? t('loading') : confirming ? t('github_unlink_confirm_selection') : t('github_unlink_review_selection')}
      </OLButton>
    </OLModalFooter>
  </>
}

export default function GitHubUnlink({ projectId }: { projectId: string }) {
  const { t } = useTranslation()
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(false)
  return <>
    <OLButton variant="danger-ghost" onClick={() => setShow(true)}>{t('unlink_github_repository')}</OLButton>
    <OLModal show={show} onHide={() => { if (!busy) setShow(false) }} keyboard={!busy} backdrop="static" size="lg" themed>
      <OLModalHeader closeButton={!busy}><OLModalTitle>{t('unlink_github_repository')}</OLModalTitle></OLModalHeader>
      {show && <GitHubUnlinkForm projectId={projectId} onCancel={() => setShow(false)} onBusyChange={setBusy} />}
    </OLModal>
  </>
}
