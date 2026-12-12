import { expect } from 'chai'
import sinon from 'sinon'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as editorManager from '@/features/ide-react/context/editor-manager-context'
import * as fetchJSON from '@/infrastructure/fetch-json'
import * as navigation from '../../frontend/js/branch-navigation'
import GitHubUnlink from '../../frontend/js/components/github-unlink'

describe('Owner-selected GitHub unlink', function () {
  let get: sinon.SinonStub
  let remove: sinon.SinonStub
  let navigate: sinon.SinonStub
  const plan = { repoFullName: 'owner/paper', branches: [
    { projectId: 'root', branchName: 'main' }, { projectId: 'draft', branchName: 'draft' },
  ] }
  beforeEach(function () {
    sinon.stub(editorManager, 'useEditorManagerContext').returns({ openDocs: {
      awaitBufferedOps: sinon.stub().resolves(), hasUnsavedChanges: () => false,
    } } as unknown as ReturnType<typeof editorManager.useEditorManagerContext>)
    get = sinon.stub(fetchJSON, 'getJSON').resolves(plan)
    remove = sinon.stub(fetchJSON, 'deleteJSON').resolves({ projectId: 'draft' })
    navigate = sinon.stub(navigation, 'navigateToBranch').callsFake(async (_docs, request) => { await request() })
    render(<GitHubUnlink projectId="root" />)
  })
  afterEach(function () { cleanup(); sinon.restore() })
  async function open() {
    fireEvent.click(screen.getByRole('button', { name: /unlink github repository/i }))
    return screen.findByRole('combobox', { name: 'Branch to keep' })
  }
  async function select() {
    fireEvent.change(await open(), { target: { value: 'draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Review unlink selection' }))
  }

  it('loads the local plan only when opened and requires an explicit branch choice', async function () {
    expect(get).not.to.have.been.called
    await open()
    expect(get).to.have.been.calledOnceWith('/project/root/github-sync/unlink-plan')
    expect(screen.getByRole('button', { name: 'Review unlink selection' }).hasAttribute('disabled')).to.equal(true)
    expect(remove).not.to.have.been.called
  })

  it('confirms exactly one keeper and the complete displayed membership before unlinking', async function () {
    await select()
    screen.getByText(/Keep “draft” as a standalone project/)
    expect(screen.getAllByRole('listitem').map(item => item.textContent)).to.deep.equal(['main'])
    expect(remove).not.to.have.been.called
    fireEvent.click(screen.getByRole('button', { name: 'Confirm unlink and branch selection' }))
    await waitFor(() => expect(remove).to.have.been.calledOnceWith('/project/root/github-sync', {
      body: { confirmed: true, keepProjectId: 'draft', expectedProjectIds: ['root', 'draft'] },
    }))
    expect(navigate).to.have.been.calledOnce
  })

  it('invalidates confirmation when the chosen branch changes', async function () {
    await select()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'root' } })
    expect(screen.queryByRole('button', { name: 'Confirm unlink and branch selection' })).not.to.exist
    expect(screen.getAllByRole('listitem').map(item => item.textContent)).to.deep.equal(['draft'])
    expect(remove).not.to.have.been.called
  })

  it('leaves all branches untouched on cancellation', async function () {
    await select()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(remove).not.to.have.been.called
    expect(navigate).not.to.have.been.called
  })

  it('does not send unlink if buffered-edit-safe navigation refuses to proceed', async function () {
    navigate.rejects(new Error('Unacknowledged edits'))
    await select()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm unlink and branch selection' }))
    await screen.findByText('Unacknowledged edits')
    expect(remove).not.to.have.been.called
  })

  it('blocks duplicate submits and cancellation during unlink', async function () {
    let release!: (value: object) => void
    remove.returns(new Promise(resolve => { release = resolve }))
    await select()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm unlink and branch selection' }))
    await waitFor(() => expect(remove).to.have.been.calledOnce)
    expect(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).to.equal(true)
    expect(screen.getByRole('combobox').hasAttribute('disabled')).to.equal(true)
    release({ projectId: 'draft' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).to.equal(false))
  })

  it('refreshes a stale plan and requires a new selection instead of deleting newly discovered branches', async function () {
    remove.rejects(new Error('The branch selection changed'))
    await select()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm unlink and branch selection' }))
    await screen.findByText('The branch selection changed')
    get.resolves({ ...plan, branches: [...plan.branches, { projectId: 'new', branchName: 'new' }] })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await screen.findByRole('option', { name: 'new' })
    expect(screen.getByRole('button', { name: 'Review unlink selection' }).hasAttribute('disabled')).to.equal(true)
    expect(remove).to.have.been.calledOnce
  })

  it('shows local authorization failures without enabling confirmation', async function () {
    get.rejects(new Error('Only the owner can unlink this project'))
    fireEvent.click(screen.getByRole('button', { name: /unlink github repository/i }))
    await screen.findByText('Only the owner can unlink this project')
    expect(screen.getByRole('button', { name: 'Review unlink selection' }).hasAttribute('disabled')).to.equal(true)
    expect(remove).not.to.have.been.called
  })
})
