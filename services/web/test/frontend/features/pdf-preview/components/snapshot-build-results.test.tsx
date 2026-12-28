import { render, screen, cleanup, renderHook, act, waitFor, fireEvent, within } from '@testing-library/react'
import { useState } from 'react'
import { expect } from 'chai'
import fetchMock from 'fetch-mock'
import sinon from 'sinon'
import { handleLogFiles, handleOutputFiles } from '@/features/pdf-preview/util/output-files'
import PdfPreviewPane from '@/features/pdf-preview/components/pdf-preview-pane'
import { DetachCompileContext } from '@/shared/context/detach-compile-context'
import { useLocalCompileContext, type CompileContext } from '@/shared/context/local-compile-context'
import type { CompileResponseData, PDFFile } from '@ol-types/compile'
import { EditorProviders } from '../../../helpers/editor-providers'
import useSynctex from '@/features/pdf-preview/hooks/use-synctex'
import { EditorManagerContext, type EditorManager } from '@/features/ide-react/context/editor-manager-context'

const file = (path: string) => ({ path, url: `/results/${path}`, build: '1-ab', type: path.split('.').pop() }) as PDFFile
const response = (extra: Partial<CompileResponseData> = {}): CompileResponseData => ({
  status: 'success', snapshotBuild: true, outputFiles: [], options: {},
  pdfCachingMinChunkSize: 0, validationProblems: {}, ...extra,
})
const files = (...names: string[]) => new Map(names.map(name => [name, file(name)]))

function SnapshotPreview({ pdfFile, logEntries }: Pick<CompileContext, 'pdfFile' | 'logEntries'>) {
  const context = useLocalCompileContext()
  const [showLogs, setShowLogs] = useState(false)
  return (
    <DetachCompileContext.Provider value={{
      ...context,
      pdfFile,
      logEntries,
      pdfUrl: 'about:blank',
      pdfViewer: 'native',
      showLogs,
      toggleLogs: () => setShowLogs(value => !value),
    }}>
      <PdfPreviewPane />
    </DetachCompileContext.Provider>
  )
}
// The Node frontend harness uses node-fetch streams; this utility consumes the
// browser's Web Streams API. Supply browser-shaped response bodies in its tests.
function mockStreams(streams: Record<string, string>) {
  return sinon.stub(globalThis, 'fetch').callsFake(async input => {
    const text = streams[String(input)]
    if (text === undefined) throw new Error(`Unexpected fetch: ${input}`)
    return { ok: true, body: new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    } }) } as Response
  })
}

describe('snapshot build output UI', function () {
  let previousCompileSettings: unknown
  beforeEach(function () {
    previousCompileSettings = window.metaAttributesCache.get('ol-compileSettings')
    window.metaAttributesCache.set('ol-compileSettings', { compileTimeout: 240 })
  })

  afterEach(function () {
    cleanup(); sinon.restore(); fetchMock.removeRoutes().clearHistory()
    window.metaAttributesCache.delete('ol-preventCompileOnLoad')
    if (previousCompileSettings === undefined) window.metaAttributesCache.delete('ol-compileSettings')
    else window.metaAttributesCache.set('ol-compileSettings', previousCompileSettings)
  })

  for (const [warning, message] of [
    ['synctex-missing', /Navigation between source and PDF is unavailable/],
    ['synctex-unavailable', /Navigation between source and PDF is unavailable/],
    ['synctex-unmapped-inputs', /Some SyncTeX paths are ambiguous/],
  ] as const) {
    it(`shows ${warning} only in the normal warning logs, with a toolbar badge`, async function () {
      const data = response({ warnings: [warning, warning, 'unknown-warning'] })
      const output = warning === 'synctex-missing'
        ? files('output.pdf') : files('output.pdf', 'output.synctex.gz')
      const pdfFile = handleOutputFiles(output, 'project123', data)
      const { logEntries } = await handleLogFiles(output, data, new AbortController().signal)
      expect(pdfFile?.synctexAvailable).to.equal(warning === 'synctex-unmapped-inputs')
      expect(logEntries.errors).to.have.length(0)
      expect(logEntries.warnings).to.have.length(1)
      window.metaAttributesCache.set('ol-preventCompileOnLoad', true)
      const { container } = render(<EditorProviders><SnapshotPreview pdfFile={pdfFile} logEntries={logEntries} /></EditorProviders>)

      const logs = container.querySelector('.new-logs-pane')!
      expect(logs.classList.contains('hidden')).to.equal(true)
      expect(screen.getAllByText(message)).to.have.length(1)
      expect(logs.contains(screen.getByText(message))).to.equal(true)
      expect(screen.getByTitle('PDF Preview')).to.exist
      const button = screen.getByRole('button', { name: 'View logs' })
      expect(within(button).getByText('1')).to.exist

      fireEvent.click(button)
      expect(logs.classList.contains('hidden')).to.equal(false)
      fireEvent.click(screen.getByRole('tab', { name: /Warnings/ }))
      expect(within(logs as HTMLElement).getByText(message)).to.exist
      fireEvent.click(screen.getByRole('tab', { name: /Errors/ }))
      expect(within(logs as HTMLElement).queryByText(message)).to.equal(null)
      fireEvent.click(screen.getByRole('button', { name: 'Back to PDF' }))
      expect(logs.classList.contains('hidden')).to.equal(true)
    })
  }

  it('retains stdout and stderr in the ordinary raw log when a custom build fails', async function () {
    mockStreams({
      [`${window.origin}/results/output.stdout`]: 'make chapter\n<script>not HTML</script>',
      [`${window.origin}/results/output.stderr`]: 'make: failed',
    })
    const result = await handleLogFiles(files('output.stdout', 'output.stderr'), response({ status: 'failure' }), new AbortController().signal)
    expect(result.log).to.contain('--- output.stdout ---')
    expect(result.log).to.contain('<script>not HTML</script>')
    expect(result.log).to.contain('make: failed')
    expect(result.logEntries.errors[0].messageKey).to.equal('build_command_failed')
    expect(result.logEntries.errors[0].file).to.equal(undefined)
  })

  it('marks corrupt SyncTeX as unavailable and partial mappings as usable with a warning', function () {
    for (const warning of ['synctex-unavailable', 'synctex-unmapped-inputs']) {
      const pdfFile = handleOutputFiles(files('output.pdf', 'output.synctex.gz'), 'project123', response({ warnings: [warning] }))
      expect(pdfFile?.synctexAvailable).to.equal(warning !== 'synctex-unavailable')
    }
  })

  it('does not change legacy PDF navigation or fetch legacy stdout', async function () {
    const data = response({ snapshotBuild: undefined })
    const output = files('output.pdf', 'output.stdout')
    const pdfFile = handleOutputFiles(output, 'project123', data)
    expect(pdfFile?.synctexAvailable).to.equal(undefined)
    const result = await handleLogFiles(output, data, new AbortController().signal)
    expect(result.log).to.equal(null)
    expect(fetchMock.callHistory.calls()).to.have.length(0)
    expect(result.logEntries.warnings).to.have.length(0)
  })

  it('clears the warning badge after a new successful build without warnings', async function () {
    const data = response({ warnings: ['synctex-unmapped-inputs'] })
    const output = files('output.pdf', 'output.synctex.gz')
    const pdfFile = handleOutputFiles(output, 'project123', data)
    const { logEntries } = await handleLogFiles(output, data, new AbortController().signal)
    window.metaAttributesCache.set('ol-preventCompileOnLoad', true)
    const { rerender } = render(<EditorProviders><SnapshotPreview pdfFile={pdfFile} logEntries={logEntries} /></EditorProviders>)
    expect(within(screen.getByRole('button', { name: 'View logs' })).getByText('1')).to.exist
    const nextData = response()
    const nextPdfFile = handleOutputFiles(output, 'project123', nextData)
    const next = await handleLogFiles(output, nextData, new AbortController().signal)
    rerender(<EditorProviders><SnapshotPreview pdfFile={nextPdfFile} logEntries={next.logEntries} /></EditorProviders>)
    expect(screen.queryByText(/Some SyncTeX paths are ambiguous/)).to.equal(null)
    expect(within(screen.getByRole('button', { name: 'View logs' })).queryByText('1')).to.equal(null)
  })

  it('limits displayed command output independently for each stream', async function () {
    mockStreams({ [`${window.origin}/results/output.stdout`]: 'x'.repeat(2 * 1024 * 1024) })
    const result = await handleLogFiles(files('output.stdout'), response(), new AbortController().signal)
    expect(result.log!.length).to.be.lessThan(1024 * 1024 + 100)
  })

  it('does not send navigation requests when the displayed PDF has no usable SyncTeX', function () {
    window.metaAttributesCache.set('ol-preventCompileOnLoad', true)
    const pdfFile = { ...file('output.pdf'), snapshotBuild: true, synctexAvailable: false }
    const { result } = renderHook(() => useSynctex(), { wrapper: ({ children }) =>
      <EditorProviders><DetachCompileContext.Provider value={{
        pdfFile, position: { page: 0, offset: { top: 0, left: 0 } },
      } as unknown as CompileContext}>{children}</DetachCompileContext.Provider></EditorProviders>,
    })
    act(() => {
      expect(result.current.syncToPdf()).to.equal(false)
      result.current.syncToCode({})
    })
    expect(result.current.canSyncToPdf).to.equal(false)
    expect(fetchMock.callHistory.called('express:/project/:id/sync/code')).to.equal(false)
    expect(fetchMock.callHistory.called('express:/project/:id/sync/pdf')).to.equal(false)
  })

  it('pins PDF-to-source requests to the displayed snapshot build', async function () {
    window.metaAttributesCache.set('ol-preventCompileOnLoad', true)
    fetchMock.get('express:/project/:id/sync/pdf', { code: [{ file: 'main.tex', line: 1 }] })
    const pdfFile = { ...file('output.pdf'), editorId: '11111111-1111-4111-8111-111111111111', snapshotBuild: true, synctexAvailable: true }
    const openDocWithId = sinon.stub().resolves()
    const { result } = renderHook(() => useSynctex(), { wrapper: ({ children }) =>
      <EditorProviders><DetachCompileContext.Provider value={{
        pdfFile, position: { page: 0, offset: { top: 0, left: 0 } },
      } as unknown as CompileContext}><EditorManagerContext.Provider value={{
        getCurrentDocumentId: () => null, openDocWithId,
      } as unknown as EditorManager}>{children}</EditorManagerContext.Provider></DetachCompileContext.Provider></EditorProviders>,
    })
    act(() => result.current.syncToCode({}))
    await waitFor(() => expect(fetchMock.callHistory.called('express:/project/:id/sync/pdf')).to.equal(true))
    const call = fetchMock.callHistory.calls('express:/project/:id/sync/pdf')[0]
    const query = new URL(call.url).searchParams
    expect(query.get('buildId')).to.equal('1-ab')
    expect(query.get('snapshotBuild')).to.equal('true')
    await waitFor(() => sinon.assert.calledOnce(openDocWithId))
  })
})
