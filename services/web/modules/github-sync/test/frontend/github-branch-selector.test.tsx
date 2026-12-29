import { expect } from 'chai'
import sinon from 'sinon'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import * as editorManager from '@/features/ide-react/context/editor-manager-context'
import * as fetchJSON from '@/infrastructure/fetch-json'
import * as navigation from '../../frontend/js/branch-navigation'
import GitHubBranchSelector from '../../frontend/js/components/github-branch-selector'

describe('GitHubBranchSelector', function () {
  beforeEach(function () {
    sinon.stub(editorManager, 'useEditorManagerContext').returns({
      openDocs: {
        awaitBufferedOps: sinon.stub().resolves(),
        hasUnsavedChanges: () => false,
      },
    } as unknown as ReturnType<typeof editorManager.useEditorManagerContext>)
  })

  afterEach(function () {
    cleanup()
    sinon.restore()
  })

  it('offers branch navigation without a GitHub connection check', async function () {
    const get = sinon
      .stub(fetchJSON, 'getJSON')
      .resolves({
        linked: true,
        currentBranch: 'main',
        branches: ['main', 'B'],
      })
    const post = sinon
      .stub(fetchJSON, 'postJSON')
      .resolves({ projectId: 'branch-b' })
    const navigate = sinon
      .stub(navigation, 'navigateToBranch')
      .callsFake(async (_docs, request) => {
        await request()
      })
    render(<GitHubBranchSelector projectId="root" refreshKey={false} />)
    const select = await screen.findByRole('combobox', {
      name: 'GitHub branch',
    })
    fireEvent.change(select, { target: { value: 'B' } })
    fireEvent.click(screen.getByRole('button', { name: 'Change branch' }))
    await waitFor(() => expect(navigate).to.have.been.calledOnce)
    expect(get).to.have.been.calledOnceWith(
      '/project/root/github-sync/branches'
    )
    expect(post).to.have.been.calledOnceWith(
      '/project/root/github-sync/branch',
      { body: { branchName: 'B' } }
    )
  })

  it('hides the selector for ungrouped projects', async function () {
    sinon.stub(fetchJSON, 'getJSON').resolves({ linked: false })
    const { container } = render(
      <GitHubBranchSelector projectId="root" refreshKey={false} />
    )
    await waitFor(() => expect(container.childElementCount).to.equal(0))
  })

  it('only offers Change branch for a different selection and refreshes without a mutation', async function () {
    const get = sinon.stub(fetchJSON, 'getJSON').resolves({
      linked: true, currentBranch: 'main', branches: ['main', 'B'],
    })
    const post = sinon.stub(fetchJSON, 'postJSON')
    render(<GitHubBranchSelector projectId="root" refreshKey={false} />)
    const select = await screen.findByRole('combobox', { name: 'GitHub branch' })
    expect(screen.queryByRole('button', { name: 'Change branch' })).not.to.exist
    fireEvent.change(select, { target: { value: 'B' } })
    expect(screen.getByRole('button', { name: 'Change branch' })).to.exist
    fireEvent.change(select, { target: { value: 'main' } })
    expect(screen.queryByRole('button', { name: 'Change branch' })).not.to.exist
    fireEvent.click(screen.getByRole('button', { name: 'Refresh branches' }))
    await waitFor(() => expect(get).to.have.been.calledTwice)
    expect(post).not.to.have.been.called
  })

  it('offers Global Sync only when the server grants the Sync ACL', async function () {
    const get = sinon.stub(fetchJSON, 'getJSON').resolves({ linked: true, canSync: false, branches: ['main'], currentBranch: 'main' })
    const { rerender } = render(<GitHubBranchSelector projectId="root" refreshKey={false} />)
    await screen.findByRole('option', { name: 'main' })
    expect(screen.queryByRole('button', { name: 'Global Sync' })).not.to.exist
    get.resolves({ linked: true, canSync: true, branches: ['main'], currentBranch: 'main' })
    rerender(<GitHubBranchSelector projectId="root" refreshKey={true} />)
    await screen.findByRole('button', { name: 'Global Sync' })
  })

  it('retains the selector when only local branches are available', async function () {
    sinon
      .stub(fetchJSON, 'getJSON')
      .resolves({
        linked: true,
        currentBranch: 'main',
        branches: ['main', 'B'],
        remoteUnavailable: true,
      })
    render(<GitHubBranchSelector projectId="root" refreshKey={false} />)
    await screen.findByRole('option', { name: 'B' })
    screen.getByText(/GitHub branch discovery is unavailable/)
  })

  it('offers owner unlink even when GitHub is unavailable', async function () {
    sinon.stub(fetchJSON, 'getJSON').resolves({ linked: true, canUnlink: true, branches: ['main'], currentBranch: 'main', remoteUnavailable: true })
    render(<GitHubBranchSelector projectId="root" refreshKey={false} />)
    fireEvent.click(await screen.findByRole('button', { name: 'More actions' }))
    await screen.findByRole('button', { name: /unlink github repository/i })
  })

  it('offers local unlink for an owner of a legacy single-branch connection', async function () {
    sinon.stub(fetchJSON, 'getJSON').resolves({ linked: false, canUnlink: true })
    render(<GitHubBranchSelector projectId="legacy" refreshKey={false} />)
    await screen.findByRole('button', { name: /unlink github repository/i })
    expect(screen.queryByRole('combobox')).not.to.exist
  })

  it('shows a navigation error and allows retry without leaving the editor', async function () {
    sinon
      .stub(fetchJSON, 'getJSON')
      .resolves({
        linked: true,
        currentBranch: 'main',
        branches: ['main', 'B'],
      })
    sinon
      .stub(navigation, 'navigateToBranch')
      .rejects(new Error('edits still buffered'))
    render(<GitHubBranchSelector projectId="root" refreshKey={false} />)
    fireEvent.change(await screen.findByRole('combobox'), {
      target: { value: 'B' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change branch' }))
    await screen.findByText('edits still buffered')
    expect(
      screen
        .getByRole('button', { name: 'Change branch' })
        .hasAttribute('disabled')
    ).to.equal(false)
  })
})
