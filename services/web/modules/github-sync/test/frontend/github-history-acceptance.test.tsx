import { expect } from 'chai'
import sinon from 'sinon'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as fetchJSON from '@/infrastructure/fetch-json'
import GitSyncMergeOverviewModal from '../../frontend/js/components/modals/git-sync-merge-overview-modal'

describe('GitHub history acceptance overview', function () {
  afterEach(function () {
    cleanup()
    sinon.restore()
  })

  function show(overview: object) {
    const get = sinon.stub(fetchJSON, 'getJSON').resolves(overview)
    const post = sinon.stub(fetchJSON, 'postJSON')
    const accept = sinon.stub()
    const status = sinon.stub()
    render(<GitSyncMergeOverviewModal
      projectId="project"
      projectSyncState={{ repoFullName: 'owner/paper', defaultBranchName: 'main', mergeStatus: 'clean', unmergedBranchName: null, canPush: true }}
      handleHide={() => {}}
      setModalStatus={status}
      commitMessage=""
      setCommitMessage={() => {}}
      onAcceptHistory={accept}
    />)
    return { get, post, accept, status }
  }

  it('only accepts the displayed SHA after a second, explicit click', async function () {
    const head = 'a'.repeat(40)
    const { accept, post } = show({ commits: [], diverged: true, isProjectUpdated: true, head })
    fireEvent.click(await screen.findByRole('button', { name: 'Accept new history and transfer unpublished edits' }))
    expect(accept).not.to.have.been.called
    expect(screen.getByText(new RegExp(head))).to.exist
    expect(screen.getByRole('button', { name: 'Sync' }).hasAttribute('disabled')).to.equal(true)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm acceptance of new history' }))
    expect(accept).to.have.been.calledOnceWith(head)
    expect(post).not.to.have.been.called
  })

  it('invalidates confirmation when status is refreshed', async function () {
    const { accept, get } = show({ commits: [], diverged: true, isProjectUpdated: false, head: 'a'.repeat(40) })
    fireEvent.click(await screen.findByRole('button', { name: 'Accept new history and transfer unpublished edits' }))
    get.resolves({ commits: [], diverged: true, isProjectUpdated: false, head: 'b'.repeat(40) })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await screen.findByRole('button', { name: 'Accept new history and transfer unpublished edits' })
    expect(accept).not.to.have.been.called
  })

  it('does not Sync or offer history acceptance for a deleted branch', async function () {
    const { post, accept } = show({ commits: [], diverged: false, deleted: true, isProjectUpdated: null })
    await screen.findByText(/This branch was deleted on GitHub/)
    expect(screen.getByRole('button', { name: 'Sync' }).hasAttribute('disabled')).to.equal(true)
    expect(screen.queryByText('No unpublished Overleaf changes')).not.to.exist
    expect(accept).not.to.have.been.called
    expect(post).not.to.have.been.called
  })

  it('shows receive-only after a live protection change', async function () {
    const { post, status } = show({ commits: [{ sha: 'a', message: 'Remote edit', author: { name: 'author', email: '', date: '' } }], diverged: false, protected: true, isProjectUpdated: true })
    const button = await screen.findByRole('button', { name: 'Receive from GitHub' })
    expect(button.hasAttribute('disabled')).to.equal(false)
    expect(post).not.to.have.been.called
    fireEvent.click(button)
    await waitFor(() => expect(status).to.have.been.calledWith('run-merge'))
  })

  it('uses a single empty-state message only when both sides are known to have no changes', async function () {
    show({ commits: [], diverged: false, isProjectUpdated: false })
    await screen.findByText('No changes to synchronize in this branch.')
    expect(screen.queryByText('No local file changes since the Sync comparison commit.')).not.to.exist
    expect(screen.queryByRole('heading', { name: 'Recent commits in GitHub' })).not.to.exist
    expect(screen.getByRole('button', { name: 'Refresh' })).to.exist
    expect(screen.getByRole('button', { name: 'Sync' }).hasAttribute('disabled')).to.equal(true)
  })

  it('does not describe unknown local changes as synchronized', async function () {
    show({ commits: [], diverged: false, isProjectUpdated: null })
    await screen.findByText('No new commits in GitHub since last merge.')
    expect(screen.queryByText('No changes to synchronize in this branch.')).not.to.exist
    expect(screen.queryByText('No local file changes since the Sync comparison commit.')).not.to.exist
  })
})
