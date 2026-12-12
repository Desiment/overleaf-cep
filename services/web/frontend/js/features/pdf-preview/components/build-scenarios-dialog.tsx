import { useEffect, useState } from 'react'
import { v4 as uuid } from 'uuid'
import { useTranslation } from 'react-i18next'
import { FetchError, getJSON, postJSON, putJSON } from '@/infrastructure/fetch-json'
import { OLModal, OLModalHeader, OLModalTitle, OLModalBody, OLModalFooter } from '@/shared/components/ol/ol-modal'
import OLButton from '@/shared/components/ol/ol-button'

type Scenario = {
  id: string
  name: string
  script?: string
  outputdir: string
  auxdir: string
}
type Settings = {
  version: number
  scenarios: Scenario[]
  selectedId: string
  canEdit: boolean
  canSelect: boolean
}

export default function BuildScenariosDialog({ projectId, onHide }: {
  projectId: string
  onHide: () => void
}) {
  const { t } = useTranslation()
  const [settings, setSettings] = useState<Settings>()
  const [drafts, setDrafts] = useState<Scenario[]>([])
  const [editingId, setEditingId] = useState('standard')
  const [busy, setBusy] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const endpoint = `/project/${projectId}/build-scenarios`

  useEffect(() => {
    const controller = new AbortController()
    setBusy(true)
    setError('')
    getJSON<Settings>(endpoint, { signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return
      setSettings(data)
      setDrafts(data.scenarios)
      setEditingId(data.scenarios.some(s => s.id === data.selectedId) ? data.selectedId : 'standard')
      setDirty(false)
      setConfirmDelete(false)
    }).catch(() => {
      if (!controller.signal.aborted) setError(t('build_scenarios_error'))
    }).finally(() => {
      if (!controller.signal.aborted) setBusy(false)
    })
    return () => controller.abort()
  }, [endpoint, reload, t])

  const reportError = (err: unknown) => setError(t(
    err instanceof FetchError && err.response?.status === 409
      ? 'build_scenarios_conflict' : 'build_scenarios_error'
  ))

  const choose = async (scenarioId: string) => {
    if (!settings) return
    setBusy(true)
    setError('')
    try {
      await postJSON(`${endpoint}/selection`, { body: { scenarioId } })
      setSettings({ ...settings, selectedId: scenarioId })
    } catch (err) { reportError(err) }
    finally { setBusy(false) }
  }

  const save = async () => {
    if (!settings) return
    setBusy(true)
    setError('')
    try {
      const saved = await putJSON<Settings>(endpoint, {
        body: { version: settings.version, scenarios: drafts },
      })
      setSettings({ ...settings, ...saved })
      setDrafts(saved.scenarios)
      setDirty(false)
    } catch (err) { reportError(err) } // Preserve local edits on conflict.
    finally { setBusy(false) }
  }

  const editing = drafts.find(s => s.id === editingId)
  const update = (patch: Partial<Scenario>) => {
    setDrafts(drafts.map(s => s.id === editingId ? { ...s, ...patch } : s))
    setDirty(true)
  }
  const add = () => {
    const id = uuid()
    setDrafts([...drafts, { id, name: '', script: '', outputdir: '.', auxdir: '.' }])
    setEditingId(id)
    setConfirmDelete(false)
    setDirty(true)
  }
  const remove = () => {
    setDrafts(drafts.filter(s => s.id !== editingId))
    setEditingId('standard')
    setDirty(true)
    setConfirmDelete(false)
  }

  return (
    <OLModal show onHide={busy ? () => {} : onHide} size="lg" aria-labelledby="build-scenarios-title">
      <OLModalHeader><OLModalTitle id="build-scenarios-title">{t('build_scenarios')}</OLModalTitle></OLModalHeader>
      <OLModalBody>
        <p>{t('build_scenarios_description')}</p>
        {error && <div role="alert" className="alert alert-danger">{error}</div>}
        {settings && <>
          <label htmlFor="build-scenario-selection">{t('build_scenarios_selection')}</label>
          <select id="build-scenario-selection" className="form-control mb-3" value={settings.selectedId}
            disabled={busy || !settings.canSelect || dirty} onChange={event => void choose(event.target.value)}>
            {!settings.scenarios.some(s => s.id === settings.selectedId) &&
              <option value={settings.selectedId} disabled>{t('build_scenarios_removed')}</option>}
            {settings.scenarios.map(s => <option value={s.id} key={s.id}>{s.name}</option>)}
          </select>
          {!settings.canSelect && <p>{t('build_scenarios_sign_in')}</p>}
          {settings.canEdit ? <fieldset disabled={busy}>
            <legend>{t('build_scenarios_shared')}</legend>
            <label htmlFor="build-scenario-edit">{t('build_scenarios_edit')}</label>
            <select id="build-scenario-edit" className="form-control mb-3" value={editingId}
              onChange={event => { setEditingId(event.target.value); setConfirmDelete(false) }}>
              {drafts.map(s => <option value={s.id} key={s.id}>{s.name || t('build_scenarios_new')}</option>)}
            </select>
            {editing && <>
              <label htmlFor="build-scenario-name">{t('name')}</label>
              <input id="build-scenario-name" className="form-control mb-3" maxLength={80} value={editing.name}
                onChange={event => update({ name: event.target.value })} />
              <label htmlFor="build-scenario-outputdir">outputdir</label>
              <input id="build-scenario-outputdir" className="form-control mb-3" value={editing.outputdir}
                onChange={event => update({ outputdir: event.target.value })} />
              <label htmlFor="build-scenario-auxdir">auxdir</label>
              <input id="build-scenario-auxdir" className="form-control mb-3" value={editing.auxdir}
                onChange={event => update({ auxdir: event.target.value })} />
              <p>{t('build_scenarios_directories')}</p>
              {editing.id !== 'standard' && <>
                <label htmlFor="build-scenario-script">{t('build_scenarios_script')}</label>
                <textarea id="build-scenario-script" className="form-control mb-3" rows={10} spellCheck={false}
                  value={editing.script || ''} onChange={event => update({ script: event.target.value })} />
                <p>{t('build_scenarios_arguments')}</p>
                {confirmDelete ? <div role="group" aria-label={t('build_scenarios_delete_confirm')}>
                  <p>{t('build_scenarios_delete_confirm')}</p>
                  <OLButton variant="danger" onClick={remove}>{t('delete')}</OLButton>{' '}
                  <OLButton variant="secondary" onClick={() => setConfirmDelete(false)}>{t('cancel')}</OLButton>
                </div> : <OLButton variant="danger" onClick={() => setConfirmDelete(true)}>{t('build_scenarios_remove')}</OLButton>}
              </>}
            </>}
            <div className="mt-3">
              <OLButton variant="secondary" onClick={add} disabled={drafts.length >= 32}>{t('build_scenarios_add')}</OLButton>{' '}
              <OLButton variant="primary" disabled={!dirty} onClick={() => void save()}>{t('save')}</OLButton>
            </div>
          </fieldset> : <p>{t('build_scenarios_read_only')}</p>}
        </>}
      </OLModalBody>
      <OLModalFooter>
        <OLButton variant="secondary" disabled={busy} onClick={() => setReload(value => value + 1)}>{t('build_scenarios_reload')}</OLButton>
        <OLButton variant="secondary" disabled={busy} onClick={onHide}>{t('close')}</OLButton>
      </OLModalFooter>
    </OLModal>
  )
}
