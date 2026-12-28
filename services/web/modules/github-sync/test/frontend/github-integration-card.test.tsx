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
          defaultBranchName: 'main', canPush: true,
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

  it('keeps controls out of the integrations panel and mounts them inside the GitHub dialog', async function () {
    render(<GitHubSyncCard />)
    expect(screen.queryByRole('combobox')).to.equal(null)
    expect(screen.queryByRole('button', { name: 'Global Sync' })).to.equal(null)
    expect(get).not.to.have.been.called

    const dialog = await openIntegration()
    for (const name of ['Change branch', 'Global Sync', 'Unlink GitHub repository', 'Git graph', 'Archived documents and discussions']) {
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
    const sync = await within(dialog).findByRole('button', { name: 'Sync' })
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
})
