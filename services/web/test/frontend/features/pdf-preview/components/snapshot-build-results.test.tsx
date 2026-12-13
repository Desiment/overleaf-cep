import { render, screen, cleanup, renderHook, act, waitFor } from '@testing-library/react'
import { expect } from 'chai'
import fetchMock from 'fetch-mock'
import sinon from 'sinon'
import { handleLogFiles, handleOutputFiles } from '@/features/pdf-preview/util/output-files'
import SnapshotBuildWarnings from '@/features/pdf-preview/components/snapshot-build-warnings'
import PdfLogsEntries from '@/features/pdf-preview/components/pdf-logs-entries'
import { DetachCompileContext } from '@/shared/context/detach-compile-context'
import type { CompileContext } from '@/shared/context/local-compile-context'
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
  afterEach(function () {
    cleanup(); sinon.restore(); fetchMock.removeRoutes().clearHistory()
    window.metaAttributesCache.delete('ol-preventCompileOnLoad')
  })

  it('keeps a successful PDF and displays a translated missing-SyncTeX warning without a TeX log', async function () {
    const data = response({ warnings: ['synctex-missing', 'synctex-missing', 'unknown-warning'] })
    const output = files('output.pdf')
    const pdfFile = handleOutputFiles(output, 'project123', data)
    const result = await handleLogFiles(output, data, new AbortController().signal)
    expect(pdfFile?.synctexAvailable).to.equal(false)
    expect(result.logEntries.errors).to.have.length(0)
    expect(result.logEntries.warnings).to.have.length(1)
    window.metaAttributesCache.set('ol-preventCompileOnLoad', true)
    render(<EditorProviders><DetachCompileContext.Provider value={{ pdfFile, syncToEntry: () => {} } as unknown as CompileContext}>
      <SnapshotBuildWarnings />
      <PdfLogsEntries entries={result.logEntries.all} />
    </DetachCompileContext.Provider></EditorProviders>)
    expect(screen.getByRole('status').textContent).to.contain('The PDF was built successfully')
    expect(screen.getAllByText(/Navigation between source and PDF is unavailable/)).to.have.length(2)
  })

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
      render(<DetachCompileContext.Provider value={{ pdfFile } as unknown as CompileContext}><SnapshotBuildWarnings /></DetachCompileContext.Provider>)
      expect(screen.getByRole('status')).to.exist
      cleanup()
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
    render(<DetachCompileContext.Provider value={{ pdfFile } as unknown as CompileContext}><SnapshotBuildWarnings /></DetachCompileContext.Provider>)
    expect(screen.queryByRole('status')).to.equal(null)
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
