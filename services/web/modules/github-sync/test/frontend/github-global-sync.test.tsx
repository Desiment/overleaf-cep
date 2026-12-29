import { expect } from 'chai'
import sinon from 'sinon'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import * as editorManager from '@/features/ide-react/context/editor-manager-context'
import * as fetchJSON from '@/infrastructure/fetch-json'
import * as navigation from '../../frontend/js/branch-navigation'
import GitHubGlobalSync from '../../frontend/js/components/github-global-sync'

describe('GitHub Global Sync', function () {
  let post: sinon.SinonStub
  let get: sinon.SinonStub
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
    get = sinon.stub(fetchJSON, 'getJSON').resolves({ diverged: true, head: 'reviewed-sha', isProjectUpdated: true })
    sinon.stub(editorManager, 'useEditorManagerContext').returns({ openDocs: {
      awaitBufferedOps: flush, hasUnsavedChanges: unsaved,
    } } as unknown as ReturnType<typeof editorManager.useEditorManagerContext>)
    post = sinon.stub(fetchJSON, 'postJSON').callsFake(async (url, options) => {
      if (url.endsWith('/plan')) return { rootProjectId: 'root', canDelete, branches }
      if (url.endsWith('/delete-branch')) return { rootProjectId: 'root' }
      if (url.endsWith('/accept-history')) return { mergeStatus: 'clean', canPush: true }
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
    screen.getByText(/Rewritten history — review and confirm acceptance/)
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

  async function reviewHistory() {
    fireEvent.click(screen.getByRole('button', { name: 'Accept new history and transfer unpublished edits' }))
    await screen.findByText(/Accept GitHub commit reviewed-sha as the new base/)
  }

  it('reviews the selected branch and only accepts its displayed head after a second confirmation', async function () {
    const navigate = sinon.stub(navigation, 'navigateToBranch')
    await run()
    expect(get).not.to.have.been.called
    await reviewHistory()
    expect(get).to.have.been.calledOnceWithExactly('/project/week-2/github-sync/merge/overview')
    expect(post.callCount).to.equal(5)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm acceptance of new history' }))
    await waitFor(() => expect(post).to.have.been.calledWithExactly('/project/week-2/github-sync/accept-history', {
      body: { confirmed: true, expectedHead: 'reviewed-sha' },
    }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Confirm acceptance of new history' })).not.to.exist)
    const row = screen.getByText('week-2').parentElement!
    expect(row.textContent).not.to.include('Rewritten history')
    expect(post.callCount).to.equal(6)
    expect(flush).to.have.been.calledTwice
    expect(refresh).to.have.been.calledTwice
    expect(navigate).not.to.have.been.called
  })

  it('cancels history acceptance without mutating and reloads the head on another review', async function () {
    await run()
    await reviewHistory()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(post.callCount).to.equal(5)
    get.resolves({ diverged: true, head: 'new-head', isProjectUpdated: null })
    fireEvent.click(screen.getByRole('button', { name: 'Accept new history and transfer unpublished edits' }))
    await screen.findByText(/Accept GitHub commit new-head as the new base/)
    expect(get).to.have.been.calledTwice
    expect(screen.queryByText(/reviewed-sha/)).not.to.exist
    fireEvent.click(screen.getByRole('button', { name: 'Confirm acceptance of new history' }))
    await waitFor(() => expect(post.lastCall.args[1].body).to.deep.equal({ confirmed: true, expectedHead: 'new-head' }))
  })

  it('does not accept history while local editor changes are unacknowledged', async function () {
    await run()
    await reviewHistory()
    unsaved.returns(true)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm acceptance of new history' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Confirm acceptance of new history' })).not.to.exist)
    expect(flush).to.have.been.calledTwice
    expect(post.callCount).to.equal(5)
    screen.getByRole('button', { name: 'Accept new history and transfer unpublished edits' })
  })

  it('shows a rejected acceptance and requires a fresh review rather than reusing the stale head', async function () {
    await run()
    await reviewHistory()
    post.withArgs('/project/week-2/github-sync/accept-history').rejects(new Error('Remote head changed'))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm acceptance of new history' }))
    await screen.findByText('Remote head changed')
    expect(screen.queryByRole('button', { name: 'Confirm acceptance of new history' })).not.to.exist
    screen.getByText(/Rewritten history — review/)
    expect(refresh).to.have.been.calledOnce
    get.resolves({ diverged: true, head: 'changed-head', isProjectUpdated: false })
    fireEvent.click(screen.getByRole('button', { name: 'Accept new history and transfer unpublished edits' }))
    await screen.findByText(/Accept GitHub commit changed-head as the new base/)
    expect(screen.queryByText('Remote head changed')).not.to.exist
    expect(get).to.have.been.calledTwice
  })

  for (const overview of [null, { diverged: false }, { diverged: true }, { diverged: true, head: 'deleted-head', deleted: true }]) {
    it(`does not confirm an obsolete or incomplete overview: ${JSON.stringify(overview)}`, async function () {
      await run()
      get.resolves(overview)
      fireEvent.click(screen.getByRole('button', { name: 'Accept new history and transfer unpublished edits' }))
      await screen.findByText(/The branch state has changed/)
      expect(screen.queryByRole('button', { name: 'Confirm acceptance of new history' })).not.to.exist
      expect(post.callCount).to.equal(5)
    })
  }

  it('handles a failed overview without enabling acceptance', async function () {
    await run()
    get.rejects(new Error('GitHub unavailable'))
    fireEvent.click(screen.getByRole('button', { name: 'Accept new history and transfer unpublished edits' }))
    await screen.findByText('GitHub unavailable')
    expect(screen.queryByRole('button', { name: 'Confirm acceptance of new history' })).not.to.exist
    expect(post.callCount).to.equal(5)
  })

  it('disables duplicate acceptance and other actions until the request finishes', async function () {
    await run()
    await reviewHistory()
    let release!: (value: object) => void
    post.withArgs('/project/week-2/github-sync/accept-history').returns(new Promise(resolve => { release = resolve }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm acceptance of new history' }))
    await waitFor(() => expect(post.callCount).to.equal(6))
    for (const name of ['Confirm acceptance of new history', 'Cancel', 'Close', 'Loading']) {
      expect(screen.getByRole('button', { name }).hasAttribute('disabled')).to.equal(true)
    }
    fireEvent.click(screen.getByRole('button', { name: 'Confirm acceptance of new history' }))
    expect(post.callCount).to.equal(6)
    release({ mergeStatus: 'clean', canPush: false })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Confirm acceptance of new history' })).not.to.exist)
    const row = screen.getByText('week-2').parentElement!
    expect(row.textContent).to.include('You can receive changes from GitHub, but cannot publish')
  })

  it('reports a conflict from acceptance without claiming the branch was synced', async function () {
    await run()
    await reviewHistory()
    post.withArgs('/project/week-2/github-sync/accept-history').resolves({ mergeStatus: 'conflict' })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm acceptance of new history' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Confirm acceptance of new history' })).not.to.exist)
    const row = screen.getByText('week-2').parentElement!
    expect(row.textContent).to.include('Conflict — open this branch')
    within(row).getByRole('button', { name: 'Open branch' })
    expect(post.callCount).to.equal(6)
  })

  it('clears confirmation when the dialog is closed', async function () {
    await run()
    await reviewHistory()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getByRole('button', { name: 'Global Sync' }))
    expect(screen.queryByRole('button', { name: 'Confirm acceptance of new history' })).not.to.exist
    expect(post.callCount).to.equal(5)
  })

  it('keeps acceptance scoped to one branch when several branches need history confirmation', async function () {
    post.onSecondCall().resolves({ branchName: 'main', projectId: 'root', status: 'history-required' })
    await run()
    const rootRow = screen.getByText('main').parentElement!
    const weekRow = screen.getByText('week-2').parentElement!
    fireEvent.click(within(rootRow).getByRole('button', { name: 'Accept new history and transfer unpublished edits' }))
    await screen.findByText(/Accept GitHub commit reviewed-sha as the new base/)
    expect(get.lastCall.args[0]).to.equal('/project/root/github-sync/merge/overview')
    get.resolves({ diverged: true, head: 'week-head', isProjectUpdated: false })
    fireEvent.click(within(weekRow).getByRole('button', { name: 'Accept new history and transfer unpublished edits' }))
    await screen.findByText(/Accept GitHub commit week-head as the new base/)
    expect(within(rootRow).queryByRole('button', { name: 'Confirm acceptance of new history' })).not.to.exist
    fireEvent.click(within(weekRow).getByRole('button', { name: 'Confirm acceptance of new history' }))
    await waitFor(() => expect(post.lastCall.args).to.deep.equal(['/project/week-2/github-sync/accept-history', {
      body: { confirmed: true, expectedHead: 'week-head' },
    }]))
    expect(post.callCount).to.equal(6)
    expect(rootRow.textContent).to.include('Rewritten history')
  })

  it('discards the history confirmation before starting another Global Sync', async function () {
    await run()
    await reviewHistory()
    fireEvent.click(screen.getByRole('button', { name: 'Sync all branches' }))
    await waitFor(() => expect(post.callCount).to.equal(10))
    expect(screen.queryByRole('button', { name: 'Confirm acceptance of new history' })).not.to.exist
    expect(post.getCalls().some(call => call.args[0].endsWith('/accept-history'))).to.equal(false)
  })
})
