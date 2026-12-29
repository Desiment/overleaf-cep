import { expect } from 'chai'
import sinon from 'sinon'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import * as projectContext from '@/shared/context/project-context'
import * as editorManager from '@/features/ide-react/context/editor-manager-context'
import * as references from '@/features/ide-react/context/references-context'
import * as fetchJSON from '@/infrastructure/fetch-json'
import * as navigation from '../../frontend/js/branch-navigation'
import GitHubSyncCard from '../../frontend/js/components/github-integration-card'

describe('GitHub integration controls', function () {
  let connected: boolean
  let canManage: boolean
  let localChanges: boolean
  let get: sinon.SinonStub
  let post: sinon.SinonStub

  beforeEach(function () {
    connected = true
    canManage = true
    localChanges = false
    sinon.stub(projectContext, 'useProjectContext').returns({
      projectId: 'root', name: 'Paper', project: {},
    } as unknown as ReturnType<typeof projectContext.useProjectContext>)
    sinon.stub(editorManager, 'useEditorManagerContext').returns({
      openDocs: {
        awaitBufferedOps: sinon.stub().resolves(),
        hasUnsavedChanges: () => false,
      },
    } as unknown as ReturnType<typeof editorManager.useEditorManagerContext>)
    sinon.stub(references, 'useReferencesContext').returns({
      indexAllReferences: sinon.stub(),
    } as unknown as ReturnType<typeof references.useReferencesContext>)
    get = sinon.stub(fetchJSON, 'getJSON').callsFake(async url => {
      switch (url) {
        case '/user/github-sync/status': return connected
        case '/project/root/github-sync/branches': return {
          linked: true, currentBranch: 'main', branches: ['main', 'B'],
          canSync: canManage, canUnlink: canManage,
        }
        case '/project/root/github-sync/state': return {
          mergeStatus: 'clean', repoFullName: 'owner/paper',
          defaultBranchName: 'main', canPush: true, canUnlink: canManage, hasIndependentBranches: true,
          lastSyncCommit: 'a'.repeat(40), lastSyncAt: '2026-12-29T18:00:00Z',
        }
        case '/project/root/github-sync/merge/overview': return {
          commits: [], diverged: false, isProjectUpdated: localChanges,
        }
        case '/project/root/github-sync/archive': return { documents: [] }
        case '/project/root/github-sync/graph': throw new Error('Graph unavailable in this fixture')
        case '/project/root/github-sync/unlink-plan': return {
          repoFullName: 'owner/paper', branches: [{ projectId: 'root', branchName: 'main' }],
        }
        default: throw new Error(`Unexpected request: ${url}`)
      }
    })
    post = sinon.stub(fetchJSON, 'postJSON').resolves({ projectId: 'branch-b' })
  })

  afterEach(function () {
    cleanup()
    sinon.restore()
  })

  async function openIntegration() {
    fireEvent.click(screen.getByRole('button', { name: /GitHub.*Sync with a GitHub repository/i }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByRole('combobox', { name: 'GitHub branch' })
    return dialog
  }

  async function closeIntegration(dialog: HTMLElement) {
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close dialog' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).to.equal(null))
  }

  const connectionUrl = '/user/github-sync/status'
  const stateUrl = '/project/root/github-sync/state'

  function requestCount(url: string) {
    return get.getCalls().filter(call => call.args[0] === url).length
  }

  it('rechecks on reopening when an old disconnected response arrived while closed', async function () {
    const old = Promise.withResolvers<boolean>()
    get.withArgs(connectionUrl).onFirstCall().returns(old.promise)
    get.withArgs(connectionUrl).onSecondCall().resolves(true)
    render(<GitHubSyncCard />)
    await closeIntegration(await openIntegration())
    await act(async () => old.resolve(false))

    const dialog = await openIntegration()
    await within(dialog).findByRole('link', { name: 'owner/paper' })
    expect(requestCount(connectionUrl)).to.equal(2)
    expect(within(dialog).queryByRole('button', { name: 'Link to your GitHub account' })).to.equal(null)
  })

  it('does not fetch project state when a connection check succeeds after closing', async function () {
    const old = Promise.withResolvers<boolean>()
    get.withArgs(connectionUrl).returns(old.promise)
    render(<GitHubSyncCard />)
    await closeIntegration(await openIntegration())
    await act(async () => old.resolve(true))
    expect(requestCount(stateUrl)).to.equal(0)
  })

  it('ignores a disconnected response from an earlier opening while the new check is pending', async function () {
    const old = Promise.withResolvers<boolean>()
    const current = Promise.withResolvers<boolean>()
    get.withArgs(connectionUrl).onFirstCall().returns(old.promise)
    get.withArgs(connectionUrl).onSecondCall().returns(current.promise)
    render(<GitHubSyncCard />)
    await closeIntegration(await openIntegration())
    const dialog = await openIntegration()
    await act(async () => old.resolve(false))
    expect(within(dialog).queryByRole('button', { name: 'Link to your GitHub account' })).to.equal(null)
    await act(async () => current.resolve(true))
    await within(dialog).findByRole('link', { name: 'owner/paper' })
  })

  for (const url of [connectionUrl, stateUrl]) {
    it(`ignores an old ${url} error after reopening`, async function () {
      const old = Promise.withResolvers<unknown>()
      const current = Promise.withResolvers<unknown>()
      get.withArgs(url).onFirstCall().returns(old.promise)
      get.withArgs(url).onSecondCall().returns(current.promise)
      render(<GitHubSyncCard />)
      const first = await openIntegration()
      await waitFor(() => expect(requestCount(url)).to.equal(1))
      await closeIntegration(first)
      const dialog = await openIntegration()
      await waitFor(() => expect(requestCount(url)).to.equal(2))
      await act(async () => old.reject(new Error('Old request failed')))
      expect(within(dialog).queryByRole('alert')).to.equal(null)
      await act(async () => current.resolve(url === connectionUrl ? true : {
        mergeStatus: 'clean', repoFullName: 'owner/paper', defaultBranchName: 'main', canPush: true,
      }))
      await within(dialog).findByRole('link', { name: 'owner/paper' })
    })
  }

  it('does not overwrite current project data with a late response from the previous opening', async function () {
    const old = Promise.withResolvers<unknown>()
    get.withArgs(stateUrl).onFirstCall().returns(old.promise)
    get.withArgs(stateUrl).onSecondCall().resolves({
      mergeStatus: 'clean', repoFullName: 'owner/current', defaultBranchName: 'main', canPush: true,
    })
    render(<GitHubSyncCard />)
    const first = await openIntegration()
    await waitFor(() => expect(requestCount(stateUrl)).to.equal(1))
    await closeIntegration(first)
    const dialog = await openIntegration()
    await within(dialog).findByRole('link', { name: 'owner/current' })
    await act(async () => old.resolve({
      mergeStatus: 'clean', repoFullName: 'owner/stale', defaultBranchName: 'main', canPush: false,
    }))
    expect(within(dialog).getByRole('link', { name: 'owner/current' })).to.exist
    expect(within(dialog).queryByRole('link', { name: 'owner/stale' })).to.equal(null)
  })

  for (const url of [connectionUrl, stateUrl]) {
    it(`keeps manual retry working after a current ${url} error`, async function () {
      get.withArgs(url).onFirstCall().rejects(new Error('Current request failed'))
      render(<GitHubSyncCard />)
      const dialog = await openIntegration()
      const retry = await within(dialog).findByRole('button', { name: 'Please try again' })
      expect(within(dialog).queryByRole('button', { name: 'Link to your GitHub account' })).to.equal(null)
      fireEvent.click(retry)
      await within(dialog).findByRole('link', { name: 'owner/paper' })
      expect(requestCount(url)).to.equal(2)
    })

    for (const exit of ['close', 'unmount']) {
      it(`aborts the pending ${url} request on ${exit}`, async function () {
        const pending = Promise.withResolvers<unknown>()
        get.withArgs(url).returns(pending.promise)
        const { unmount } = render(<GitHubSyncCard />)
        const dialog = await openIntegration()
        await waitFor(() => expect(requestCount(url)).to.equal(1))
        const options = get.getCalls().find(call => call.args[0] === url)!.args[1]
        expect(options.signal.aborted).to.equal(false)
        expect(options.swallowAbortError).to.equal(false)
        if (exit === 'close') await closeIntegration(dialog)
        else unmount()
        expect(options.signal.aborted).to.equal(true)
        await act(async () => pending.reject(new Error('Aborted request')))
        expect(screen.queryByRole('alert')).to.equal(null)
      })
    }
  }

  it('keeps controls out of the integrations panel and mounts them inside the GitHub dialog', async function () {
    render(<GitHubSyncCard />)
    expect(screen.queryByRole('combobox')).to.equal(null)
    expect(screen.queryByRole('button', { name: 'Global Sync' })).to.equal(null)
    expect(get).not.to.have.been.called

    const dialog = await openIntegration()
    expect(within(dialog).queryByRole('button', { name: 'Change branch' })).to.equal(null)
    fireEvent.click(within(dialog).getByRole('button', { name: 'More actions' }))
    for (const name of ['Global Sync', 'Unlink GitHub repository', 'Git graph', 'Archived documents and discussions']) {
      expect(within(dialog).getByRole('button', { name })).to.exist
    }
    expect(post).not.to.have.been.called
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close dialog' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).to.equal(null))
    expect(screen.queryByRole('combobox')).to.equal(null)
    const count = get.getCalls().filter(call => call.args[0].endsWith('/branches')).length
    await openIntegration()
    await waitFor(() => expect(get.getCalls().filter(call => call.args[0].endsWith('/branches')).length).to.be.greaterThan(count))
  })

  it('still opens a local branch without a personal GitHub connection or implicit Sync', async function () {
    connected = false
    const navigate = sinon.stub(navigation, 'navigateToBranch').callsFake(async (_docs, request) => { await request() })
    render(<GitHubSyncCard />)
    const dialog = await openIntegration()
    await within(dialog).findByRole('button', { name: 'Link to your GitHub account' })
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 'B' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change branch' }))
    await waitFor(() => expect(navigate).to.have.been.calledOnce)
    expect(post).to.have.been.calledOnceWith('/project/root/github-sync/branch', { body: { branchName: 'B' } })
    expect(get.getCalls().some(call => call.args[0].endsWith('/state'))).to.equal(false)
  })

  it('retains the server ACL for Global Sync and unlink inside the dialog', async function () {
    canManage = false
    render(<GitHubSyncCard />)
    const dialog = await openIntegration()
    expect(within(dialog).queryByRole('button', { name: 'Global Sync' })).to.equal(null)
    fireEvent.click(within(dialog).getByRole('button', { name: 'More actions' }))
    expect(within(dialog).queryByRole('button', { name: 'Unlink GitHub repository' })).to.equal(null)
    expect(within(dialog).getByRole('button', { name: 'Git graph' })).to.exist
    expect(post).not.to.have.been.called
  })

  it('does not offer competing branch actions during Sync and reloads them afterwards', async function () {
    localChanges = true
    const merge = Promise.withResolvers<{ mergeStatus: string }>()
    post.withArgs('/project/root/github-sync/merge').returns(merge.promise)
    render(<GitHubSyncCard />)
    const dialog = await openIntegration()
    const sync = await within(dialog).findByRole('button', { name: 'Sync current branch' })
    await waitFor(() => expect(sync.hasAttribute('disabled')).to.equal(false))
    fireEvent.click(sync)
    await waitFor(() => expect(post).to.have.been.calledWith('/project/root/github-sync/merge'))
    expect(within(dialog).queryByRole('combobox')).to.equal(null)
    expect(within(dialog).queryByRole('button', { name: 'Global Sync' })).to.equal(null)
    await act(async () => merge.resolve({ mergeStatus: 'clean' }))
    await within(dialog).findByRole('combobox', { name: 'GitHub branch' })
    expect(get.getCalls().filter(call => call.args[0].endsWith('/branches'))).to.have.length(2)
  })

  for (const name of ['Global Sync', 'Unlink GitHub repository', 'Git graph', 'Archived documents and discussions']) {
    it(`opens and closes ${name} without closing the GitHub integration or starting a mutation`, async function () {
      const remove = sinon.stub(fetchJSON, 'deleteJSON')
      render(<GitHubSyncCard />)
      const integration = await openIntegration()
      if (name !== 'Global Sync') fireEvent.click(within(integration).getByRole('button', { name: 'More actions' }))
      fireEvent.click(within(integration).getByRole('button', { name }))
      const heading = await screen.findByRole('heading', { name })
      const child = heading.closest('[role="dialog"]') as HTMLElement
      expect(child).not.to.equal(integration)
      fireEvent.click(within(child).getByRole('button', { name: 'Close dialog' }))
      await waitFor(() => expect(screen.queryByRole('heading', { name })).to.equal(null))
      expect(within(integration).getByRole('combobox', { name: 'GitHub branch' })).to.exist
      expect(post).not.to.have.been.called
      expect(remove).not.to.have.been.called
    })
  }

  it('shows one repository and branch control, with secondary and destructive actions collapsed', async function () {
    render(<GitHubSyncCard />)
    const dialog = await openIntegration()
    await within(dialog).findByText('No changes to synchronize in this branch.')
    expect(within(dialog).getAllByRole('link', { name: 'owner/paper' })).to.have.length(1)
    expect(within(dialog).getAllByText('GitHub branch')).to.have.length(1)
    expect(within(dialog).queryByRole('button', { name: 'Change branch' })).to.equal(null)
    expect(within(dialog).getByRole('button', { name: 'Global Sync' })).to.exist
    expect(within(dialog).getByRole('button', { name: 'Sync current branch' }).hasAttribute('disabled')).to.equal(true)
    expect(within(dialog).queryByText('No local file changes since the Sync comparison commit.')).to.equal(null)
    expect(within(dialog).queryByText('No new commits in GitHub since last merge.')).to.equal(null)
    for (const name of ['Unlink', 'Unlink GitHub repository', 'Git graph', 'Archived documents and discussions']) {
      expect(within(dialog).queryByRole('button', { name })).to.equal(null)
    }
    const tools = within(dialog).getByRole('button', { name: 'More actions' })
    expect(tools.getAttribute('aria-expanded')).to.equal('false')
    fireEvent.click(tools)
    expect(tools.getAttribute('aria-expanded')).to.equal('true')
    expect(within(dialog).getAllByRole('button', { name: 'Unlink GitHub repository' })).to.have.length(1)
    expect(within(dialog).queryByRole('button', { name: 'Unlink' })).to.equal(null)
    fireEvent.click(tools)
    expect(within(dialog).queryByRole('button', { name: 'Unlink GitHub repository' })).to.equal(null)
    expect(post).not.to.have.been.called
  })

  it('keeps synchronization metadata in a collapsed details section', async function () {
    render(<GitHubSyncCard />)
    const dialog = await openIntegration()
    const summary = await within(dialog).findByText('Sync details')
    const details = summary.closest('details')!
    expect(details.open).to.equal(false)
    fireEvent.click(summary)
    expect(details.open).to.equal(true)
    expect(within(details).getByRole('link', { name: 'aaaaaaa' }).getAttribute('href')).to.equal(`https://github.com/owner/paper/commit/${'a'.repeat(40)}`)
    expect(post).not.to.have.been.called
  })

  it('preserves branch identity and a single unlink action for legacy connections', async function () {
    get.withArgs('/project/root/github-sync/branches').resolves({ linked: false, canUnlink: true })
    get.withArgs(stateUrl).resolves({
      mergeStatus: 'clean', repoFullName: 'owner/paper', defaultBranchName: 'legacy-main',
      canPush: true, canUnlink: true, hasIndependentBranches: false,
    })
    render(<GitHubSyncCard />)
    fireEvent.click(screen.getByRole('button', { name: /GitHub.*Sync with a GitHub repository/i }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText('legacy-main')
    expect(within(dialog).getAllByRole('link', { name: 'owner/paper' })).to.have.length(1)
    expect(within(dialog).getAllByRole('button', { name: 'Unlink GitHub repository' })).to.have.length(1)
    expect(within(dialog).queryByRole('button', { name: 'Unlink' })).to.equal(null)
    expect(within(dialog).queryByRole('combobox')).to.equal(null)
  })
})
