import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect } from 'chai'
import fetchMock from 'fetch-mock'
import BuildScenariosDialog from '@/features/pdf-preview/components/build-scenarios-dialog'
import PdfCompileButton from '@/features/pdf-preview/components/pdf-compile-button'
import DocumentCompiler from '@/features/pdf-preview/util/compiler'
import type { OpenDocuments } from '@/features/ide-react/editor/open-documents'
import { EditorProviders } from '../../../helpers/editor-providers'

const endpoint = '/project/project123/build-scenarios'
const standard = { id: 'standard', name: 'latexmk', outputdir: '.', auxdir: '.' }
const custom = { id: '11111111-1111-4111-8111-111111111111', name: 'Answers', script: 'make "$1"', outputdir: 'pdf', auxdir: 'aux' }
const settings = { version: 3, scenarios: [standard, custom], selectedId: 'standard', canEdit: true, canSelect: true }

describe('build scenario selection and editing', function () {
  afterEach(function () {
    cleanup()
    fetchMock.removeRoutes().clearHistory()
    window.metaAttributesCache.delete('ol-enableSnapshotBuilds')
    window.metaAttributesCache.delete('ol-preventCompileOnLoad')
  })

  it('opens from right-click on Compile without compiling or syncing', async function () {
    window.metaAttributesCache.set('ol-enableSnapshotBuilds', true)
    window.metaAttributesCache.set('ol-preventCompileOnLoad', true)
    window.metaAttributesCache.set('ol-project_id', 'project123')
    fetchMock.get(endpoint, settings)
    render(<EditorProviders><PdfCompileButton /></EditorProviders>)
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Recompile' }))
    await screen.findByLabelText('Your selected scenario')
    expect(fetchMock.callHistory.called('express:/project/:id/compile')).to.equal(false)
    expect(fetchMock.callHistory.called('express:/project/:id/github-sync/sync')).to.equal(false)
  })

  it('lets a reader remember a scenario without exposing definition editing', async function () {
    fetchMock.get(endpoint, { ...settings, canEdit: false })
    fetchMock.post(`${endpoint}/selection`, { selectedId: custom.id })
    render(<BuildScenariosDialog projectId="project123" onHide={() => {}} />)
    const select = await screen.findByLabelText('Your selected scenario')
    await waitFor(() => expect((select as HTMLSelectElement).disabled).to.equal(false))
    await userEvent.selectOptions(select, custom.id)
    await waitFor(() => expect(fetchMock.callHistory.called(`${endpoint}/selection`, { body: { scenarioId: custom.id } })).to.equal(true))
    expect(screen.queryByLabelText('Shell script')).to.equal(null)
    expect(screen.queryByRole('button', { name: 'Save' })).to.equal(null)
  })

  it('keeps the normal context menu when the rollout flag is off', function () {
    window.metaAttributesCache.set('ol-enableSnapshotBuilds', false)
    window.metaAttributesCache.set('ol-preventCompileOnLoad', true)
    render(<EditorProviders><PdfCompileButton /></EditorProviders>)
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    fireEvent(screen.getByRole('button', { name: 'Recompile' }), event)
    expect(event.defaultPrevented).to.equal(false)
    expect(screen.queryByRole('dialog')).to.equal(null)
    expect(fetchMock.callHistory.called(endpoint)).to.equal(false)
  })

  it('shows a removed selection explicitly instead of pretending standard latexmk is selected', async function () {
    fetchMock.get(endpoint, { ...settings, selectedId: custom.id, scenarios: [standard], canEdit: false })
    render(<BuildScenariosDialog projectId="project123" onHide={() => {}} />)
    const select = await screen.findByLabelText('Your selected scenario') as HTMLSelectElement
    expect(select.value).to.equal(custom.id)
    expect(select.selectedOptions[0].textContent).to.contain('Selected scenario was removed')
  })

  for (const enabled of [false, true]) {
    it(`sends the saved-scenario intent only when enabled=${enabled}`, async function () {
      window.metaAttributesCache.set('ol-enableSnapshotBuilds', enabled)
      fetchMock.post('express:/project/project123/compile', { status: 200, body: { status: 'success', outputFiles: [] } })
      const noop = () => {}
      const compiler = new DocumentCompiler({
        projectId: 'project123', compilingRef: { current: false },
        setChangedAt: noop, setCompiling: noop, setData: noop,
        setFirstRenderDone: noop, setDeliveryLatencies: noop, setError: noop,
        cleanupCompileResult: noop, signal: AbortSignal.timeout(10000),
        openDocs: { awaitBufferedOps: async () => {} } as unknown as OpenDocuments,
        getRootDocInfo: () => ({ rootDocId: 'root-doc', rootResourcePath: 'chapter.tex' }),
      })
      await compiler.compile()
      const calls = fetchMock.callHistory.calls('express:/project/project123/compile')
      expect(calls).to.have.length(1)
      const body = JSON.parse(calls[0].options.body as string)
      expect(body.rootResourcePath).to.equal('chapter.tex')
      expect(body.useBuildScenario).to.equal(enabled ? true : undefined)
      expect(body).not.to.have.property('build')
      expect(body).not.to.have.property('script')
    })
  }

  it('saves versioned definitions, independently from personal selection', async function () {
    fetchMock.get(endpoint, settings)
    fetchMock.put(endpoint, { ...settings, version: 4, scenarios: [standard, { ...custom, script: 'just "$1"' }] })
    render(<BuildScenariosDialog projectId="project123" onHide={() => {}} />)
    const edit = await screen.findByLabelText('Scenario to edit')
    await userEvent.selectOptions(edit, custom.id)
    const script = screen.getByLabelText('Shell script')
    await userEvent.clear(script)
    await userEvent.type(script, 'just "$1"')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(fetchMock.callHistory.called(endpoint, { method: 'PUT', body: {
      version: 3, scenarios: [standard, { ...custom, script: 'just "$1"' }],
    } })).to.equal(true))
    expect(fetchMock.callHistory.called(`${endpoint}/selection`)).to.equal(false)
  })

  it('preserves local edits after an optimistic-concurrency conflict', async function () {
    fetchMock.get(endpoint, settings)
    fetchMock.put(endpoint, { status: 409 })
    render(<BuildScenariosDialog projectId="project123" onHide={() => {}} />)
    await userEvent.selectOptions(await screen.findByLabelText('Scenario to edit'), custom.id)
    const script = screen.getByLabelText('Shell script') as HTMLTextAreaElement
    await userEvent.type(script, '\necho done')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).to.contain('Your edits have been kept')
    expect(script.value).to.equal('make "$1"\necho done')
  })

  it('requires confirmation before removing a custom definition and cannot remove standard latexmk', async function () {
    fetchMock.get(endpoint, settings)
    render(<BuildScenariosDialog projectId="project123" onHide={() => {}} />)
    const edit = await screen.findByLabelText('Scenario to edit')
    expect(screen.queryByRole('button', { name: 'Remove scenario' })).to.equal(null)
    await userEvent.selectOptions(edit, custom.id)
    await userEvent.click(screen.getByRole('button', { name: 'Remove scenario' }))
    expect(screen.getByLabelText('Shell script')).to.exist
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(screen.queryByLabelText('Shell script')).to.equal(null)
    expect(fetchMock.callHistory.called(endpoint, { method: 'PUT' })).to.equal(false)
  })
})
