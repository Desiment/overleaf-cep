import { expect } from 'chai'
import sinon from 'sinon'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as editorManager from '@/features/ide-react/context/editor-manager-context'
import * as fetchJSON from '@/infrastructure/fetch-json'
import * as navigation from '../../frontend/js/branch-navigation'
import GitHubGlobalSync from '../../frontend/js/components/github-global-sync'

describe('GitHub Global Sync', function () {
  let post: sinon.SinonStub
  let flush: sinon.SinonStub
  let unsaved: sinon.SinonStub
  let refresh: sinon.SinonStub
  let canDelete: boolean
  const branches = [
    { branchName: 'main', projectId: 'root', status: 'pending' },
    { branchName: 'week-10', status: 'pending' },
    { branchName: 'week-2', projectId: 'week-2', status: 'pending' },
    { branchName: 'temp', status: 'pending' },
    { branchName: 'gone', projectId: 'gone', status: 'deleted' },
  ]
  beforeEach(function () {
    canDelete = true
    flush = sinon.stub().resolves()
    unsaved = sinon.stub().returns(false)
    refresh = sinon.stub()
    sinon.stub(editorManager, 'useEditorManagerContext').returns({ openDocs: {
      awaitBufferedOps: flush, hasUnsavedChanges: unsaved,
    } } as unknown as ReturnType<typeof editorManager.useEditorManagerContext>)
    post = sinon.stub(fetchJSON, 'postJSON').callsFake(async (url, options) => {
      if (url.endsWith('/plan')) return { rootProjectId: 'root', canDelete, branches }
      if (url.endsWith('/delete-branch')) return { rootProjectId: 'root' }
      const { branchName } = options!.body as { branchName: string }
      const status = { main: 'unchanged', 'week-10': 'synced', 'week-2': 'history-required', temp: 'conflict' }[branchName]
      return { branchName, projectId: branchName === 'main' ? 'root' : branchName, status }
    })
    render(<GitHubGlobalSync projectId="root" onRefresh={refresh} />)
  })
  afterEach(function () { cleanup(); sinon.restore() })
  async function run() {
    fireEvent.click(screen.getByRole('button', { name: 'Global Sync' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sync all branches' }))
    await screen.findByText(/Conflict — open this branch/)
  }

  it('does not perform discovery, import or Sync merely by opening the dialog', function () {
    fireEvent.click(screen.getByRole('button', { name: 'Global Sync' }))
    expect(post).not.to.have.been.called
    expect(flush).not.to.have.been.called
  })

  it('processes every remote branch once in the captured order, skips deleted branches and reports each result', async function () {
    await run()
    expect(flush).to.have.been.calledOnce
    const calls = post.getCalls().filter(call => call.args[0].endsWith('/branch'))
    expect(calls.map(call => call.args[1].body)).to.deep.equal([
      { branchName: 'main' }, { branchName: 'week-10' }, { branchName: 'week-2' }, { branchName: 'temp' },
    ])
    expect(post.callCount).to.equal(5)
    screen.getByText(/No changes synchronized/)
    screen.getByText(/Rewritten history — open this branch/)
    screen.getByText(/Deleted on GitHub; retained in Overleaf/)
    expect(refresh).to.have.been.calledOnce
  })

  it('does not delete without a second explicit confirmation, and cancel preserves the branch', async function () {
    await run()
    fireEvent.click(screen.getByRole('button', { name: 'Remove from Overleaf…' }))
    screen.getByText(/standalone project with its files/)
    expect(post.callCount).to.equal(5)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(post.callCount).to.equal(5)
    fireEvent.click(screen.getByRole('button', { name: 'Remove from Overleaf…' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm branch removal' }))
    await screen.findByText(/Overleaf representation deleted/)
    expect(post.lastCall.args).to.deep.equal(['/project/root/github-sync/global/delete-branch', {
      body: { targetProjectId: 'gone', branchName: 'gone', confirmed: true },
    }])
  })

  it('does not offer removal to a non-owner', async function () {
    canDelete = false
    await run()
    expect(screen.queryByRole('button', { name: 'Remove from Overleaf…' })).not.to.exist
  })

  it('waits for one branch before starting the next and prevents duplicate starts', async function () {
    let release!: (value: object) => void
    post.onSecondCall().returns(new Promise(resolve => { release = resolve }))
    fireEvent.click(screen.getByRole('button', { name: 'Global Sync' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sync all branches' }))
    await waitFor(() => expect(post.callCount).to.equal(2))
    expect(screen.getByRole('button', { name: 'Close' }).hasAttribute('disabled')).to.equal(true)
    expect(screen.getByRole('button', { name: 'Loading' }).hasAttribute('disabled')).to.equal(true)
    release({ branchName: 'main', projectId: 'root', status: 'synced' })
    await screen.findByText(/Conflict — open this branch/)
    expect(post.callCount).to.equal(5)
  })

  it('refuses to start when editor changes remain unacknowledged', async function () {
    unsaved.returns(true)
    fireEvent.click(screen.getByRole('button', { name: 'Global Sync' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sync all branches' }))
    await waitFor(() => expect(flush).to.have.been.calledOnce)
    expect(post).not.to.have.been.called
  })

  it('reports a branch failure without claiming success or deleting it', async function () {
    post.onSecondCall().rejects(new Error('Sync unavailable'))
    await run()
    screen.getByText('Sync unavailable')
    screen.getByText(/Not completed/)
    expect(post.callCount).to.equal(5)
  })

  it('opens the selected result through buffered-edit-safe navigation without accepting history', async function () {
    const navigate = sinon.stub(navigation, 'navigateToBranch').callsFake(async (_docs, request) => {
      expect(await request()).to.deep.equal({ projectId: 'week-2' })
    })
    await run()
    fireEvent.click(screen.getAllByRole('button', { name: 'Open branch' })[2])
    await waitFor(() => expect(navigate).to.have.been.calledOnce)
    expect(post.callCount).to.equal(5)
  })
})
