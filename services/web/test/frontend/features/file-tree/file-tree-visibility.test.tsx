import { expect } from 'chai'
import sinon from 'sinon'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as fetchJSON from '@/infrastructure/fetch-json'
import * as projectContext from '@/shared/context/project-context'
import * as treeContext from '@/shared/context/file-tree-data-context'
import * as snapshotContext from '@/features/ide-react/context/snapshot-context'
import * as layoutContext from '@/shared/context/layout-context'
import * as mainContext from '@/features/file-tree/contexts/file-tree-main'
import * as network from '@/features/ide-react/hooks/use-is-network-stalled'
import * as DocComponent from '@/features/file-tree/components/file-tree-doc'
import * as FolderComponent from '@/features/file-tree/components/file-tree-folder'
import FileTreeFolderList from '@/features/file-tree/components/file-tree-folder-list'
import FileTreeVisibilityToggle from '@/features/file-tree/components/file-tree-visibility-toggle'
import { FileTreeVisibilityProvider } from '@/features/file-tree/contexts/file-tree-visibility'
import { FileTreeSelectableProvider, useFileTreeSelectable, useSelectableEntity } from '@/features/file-tree/contexts/file-tree-selectable'
import { Folder } from '../../../../types/folder'

describe('File-tree-only ignore visibility', function () {
  let tree: Folder
  let projectId: string
  let readOnly: boolean
  let historical: boolean
  let get: sinon.SinonStub
  let onSelect: sinon.SinonSpy
  let setSelected: sinon.SinonSpy
  const hiddenEntityIds = ['rules', 'aux', 'build', 'nested']

  function SelectableDoc({ id, name }: { id: string; name: string }) {
    const { props } = useSelectableEntity(id, 'doc')
    return <li role="treeitem" aria-label={name} {...props}>{name}</li>
  }
  function Selection() {
    const { selectedEntityIds } = useFileTreeSelectable()
    return <output data-testid="selection">{[...selectedEntityIds].join(',')}</output>
  }
  function Harness() {
    return <FileTreeVisibilityProvider>
      <FileTreeSelectableProvider onSelect={onSelect}>
        <FileTreeVisibilityToggle />
        <FileTreeFolderList folders={tree.folders} docs={tree.docs} files={tree.fileRefs} />
        <Selection />
      </FileTreeSelectableProvider>
    </FileTreeVisibilityProvider>
  }

  beforeEach(function () {
    localStorage.clear()
    projectId = 'branch-a'
    readOnly = false
    historical = false
    tree = {
      _id: 'root', name: '',
      docs: [{ _id: 'rules', name: '.gitignore' }, { _id: 'a', name: 'a.tex' }, { _id: 'aux', name: 'b.aux' }, { _id: 'z', name: 'z.tex' }],
      fileRefs: [],
      folders: [{ _id: 'build', name: 'build', docs: [{ _id: 'nested', name: 'nested.tex' }], folders: [], fileRefs: [] }],
    }
    onSelect = sinon.spy()
    setSelected = sinon.spy()
    sinon.stub(projectContext, 'useProjectContext').callsFake(() => ({ projectId, project: { rootDocId: 'a' } }) as any)
    sinon.stub(treeContext, 'useFileTreeData').callsFake(() => ({ fileTreeData: tree, fileTreeReadOnly: readOnly, setSelectedEntities: setSelected }) as any)
    sinon.stub(snapshotContext, 'useSnapshotContext').callsFake(() => ({ fileTreeFromHistory: historical }) as any)
    sinon.stub(layoutContext, 'useLayoutContext').returns({ view: 'editor', setView: sinon.stub() } as any)
    sinon.stub(mainContext, 'useFileTreeMainContext').returns({ setContextMenuCoords: sinon.stub() } as any)
    sinon.stub(network, 'default').returns(false)
    sinon.stub(DocComponent, 'default').callsFake(props => <SelectableDoc {...props} />)
    sinon.stub(FolderComponent, 'default').callsFake(props => <>
      <li role="treeitem" aria-label={props.name}>{props.name}</li>
      <FileTreeFolderList folders={props.folders} docs={props.docs} files={props.files} />
    </>)
    get = sinon.stub(fetchJSON, 'getJSON').resolves({ hiddenEntityIds })
  })
  afterEach(function () { cleanup(); sinon.restore(); localStorage.clear() })

  async function loaded() {
    await waitFor(() => expect(screen.queryByRole('treeitem', { name: 'b.aux' })).not.to.exist)
  }

  it('filters only rendered rows, including whole directories, without modifying project data', async function () {
    const before = JSON.stringify(tree)
    render(<Harness />)
    await loaded()
    screen.getByRole('treeitem', { name: 'a.tex' })
    screen.getByRole('treeitem', { name: 'z.tex' })
    expect(screen.queryByRole('treeitem', { name: '.gitignore' })).not.to.exist
    expect(screen.queryByRole('treeitem', { name: 'build' })).not.to.exist
    expect(screen.queryByRole('treeitem', { name: 'nested.tex' })).not.to.exist
    expect(JSON.stringify(tree)).to.equal(before)
    expect(get).to.have.been.calledOnce
    expect(get.firstCall.args[0]).to.equal('/project/branch-a/file-tree/visibility')
  })

  for (const permission of ['read-only', 'editing']) {
    it(`lets a ${permission} user reveal and open hidden files`, async function () {
      readOnly = permission === 'read-only'
      render(<Harness />)
      await loaded()
      fireEvent.click(screen.getByRole('button', { name: 'Show hidden files' }))
      expect(screen.getByRole('button', { name: 'Hide ignored files' }).getAttribute('aria-pressed')).to.equal('true')
      screen.getByRole('treeitem', { name: 'nested.tex' })
      fireEvent.click(screen.getByRole('treeitem', { name: '.gitignore' }))
      expect(screen.getByTestId('selection').textContent).to.equal('rules')
      expect(onSelect.lastCall.args[0][0].entity._id).to.equal('rules')
      const editorSelections = onSelect.callCount
      fireEvent.click(screen.getByRole('button', { name: 'Hide ignored files' }))
      expect(screen.queryByRole('treeitem', { name: '.gitignore' })).not.to.exist
      expect(screen.getByTestId('selection').textContent).to.equal('')
      expect(setSelected.lastCall.args[0]).to.deep.equal([])
      expect(onSelect.callCount).to.equal(editorSelections)
      expect(onSelect.lastCall.args[0][0].entity._id).to.equal('rules')
    })
  }

  it('does not include hidden files or their descendants in Shift range selection', async function () {
    render(<Harness />)
    await loaded()
    fireEvent.click(screen.getByRole('treeitem', { name: 'a.tex' }))
    fireEvent.click(screen.getByRole('treeitem', { name: 'z.tex' }), { shiftKey: true })
    expect(screen.getByTestId('selection').textContent).to.equal('a,z')
    expect(setSelected.lastCall.args[0].map((item: any) => item.entity._id)).to.deep.equal(['a', 'z'])
  })

  for (const modifier of ['ctrlKey', 'shiftKey']) {
    it(`starts a new visible selection on ${modifier} after hiding the selected document`, async function () {
      render(<Harness />)
      await loaded()
      fireEvent.click(screen.getByRole('button', { name: 'Show hidden files' }))
      fireEvent.click(screen.getByRole('treeitem', { name: '.gitignore' }))
      fireEvent.click(screen.getByRole('button', { name: 'Hide ignored files' }))
      fireEvent.click(screen.getByRole('treeitem', { name: 'a.tex' }), { [modifier]: true })
      expect(screen.getByTestId('selection').textContent).to.equal('a')
      expect(onSelect.lastCall.args[0].map((item: any) => item.entity._id)).to.deep.equal(['a'])
      expect(setSelected.lastCall.args[0].map((item: any) => item.entity._id)).to.deep.equal(['a'])
    })
  }

  it('refreshes matching rule edits after document acknowledgement, not on unrelated saves', async function () {
    render(<Harness />)
    await loaded()
    window.dispatchEvent(new CustomEvent('doc:saved', { detail: { id: 'a' } }))
    expect(get).to.have.been.calledOnce
    get.resolves({ hiddenEntityIds: ['rules'] })
    window.dispatchEvent(new CustomEvent('doc:saved', { detail: { id: 'rules' } }))
    await screen.findByRole('treeitem', { name: 'b.aux' })
    expect(get).to.have.been.calledTwice
  })

  it('refreshes after tree changes without sending mutations or Sync', async function () {
    const view = render(<Harness />)
    await loaded()
    tree = { ...tree, docs: [...tree.docs, { _id: 'new', name: 'new.aux' }] }
    get.resolves({ hiddenEntityIds: [...hiddenEntityIds, 'new'] })
    view.rerender(<Harness />)
    await waitFor(() => expect(screen.queryByRole('treeitem', { name: 'new.aux' })).not.to.exist)
    expect(get).to.have.been.calledTwice
  })

  it('does not fetch or filter a tree without .gitignore', function () {
    tree = { ...tree, docs: tree.docs.filter(doc => doc._id !== 'rules') }
    render(<Harness />)
    expect(get).not.to.have.been.called
    expect(screen.queryByRole('button', { name: 'Show hidden files' })).not.to.exist
    screen.getByRole('treeitem', { name: 'b.aux' })
  })

  it('shows all rows with a warning if rule loading fails', async function () {
    get.rejects(new Error('unavailable'))
    render(<Harness />)
    await screen.findByRole('status')
    screen.getByRole('treeitem', { name: '.gitignore' })
    screen.getByRole('treeitem', { name: 'b.aux' })
    screen.getByRole('treeitem', { name: 'nested.tex' })
  })

  it('does not apply current-branch rules to the historical snapshot tree', function () {
    historical = true
    render(<Harness />)
    expect(get).not.to.have.been.called
    screen.getByRole('treeitem', { name: '.gitignore' })
    screen.getByRole('treeitem', { name: 'b.aux' })
  })

  it('discards an old branch response and resets reveal on branch change', async function () {
    let resolveOld!: (value: object) => void
    get.onFirstCall().returns(new Promise(resolve => { resolveOld = resolve }))
    const view = render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Show hidden files' }))
    projectId = 'branch-b'
    get.onSecondCall().resolves({ hiddenEntityIds: ['rules', 'z'] })
    view.rerender(<Harness />)
    await waitFor(() => expect(screen.queryByRole('treeitem', { name: 'z.tex' })).not.to.exist)
    await act(async () => { resolveOld({ hiddenEntityIds }) })
    screen.getByRole('treeitem', { name: 'b.aux' })
    expect(screen.queryByRole('treeitem', { name: 'z.tex' })).not.to.exist
    expect(screen.getByRole('button', { name: 'Show hidden files' }).getAttribute('aria-pressed')).to.equal('false')
    expect(get.firstCall.args[1].signal.aborted).to.equal(true)
  })

  it('refreshes collaborators’ saved rules periodically and stops after unmount', async function () {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let view!: ReturnType<typeof render>
    await act(async () => { view = render(<Harness />) })
    expect(get).to.have.been.calledOnce
    get.resolves({ hiddenEntityIds: ['rules'] })
    await act(async () => { clock.tick(15_000) })
    expect(get).to.have.been.calledTwice
    screen.getByRole('treeitem', { name: 'b.aux' })
    view.unmount()
    clock.tick(30_000)
    expect(get).to.have.been.calledTwice
  })
})
