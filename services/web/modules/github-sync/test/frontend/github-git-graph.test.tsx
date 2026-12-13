import { expect } from 'chai'
import sinon from 'sinon'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { act } from 'react'
import * as fetchJSON from '@/infrastructure/fetch-json'
import * as theme from '@/shared/hooks/use-active-overall-theme'
import { resetMeta } from '../../../../test/frontend/helpers/reset-meta'
import GitHubGitGraph from '../../frontend/js/components/github-git-graph'
import { createSnapshotProvider } from '../../frontend/js/git-graph-provider'
import type { GitGraphResponse } from '../../frontend/js/types/git-graph'

const sha = (letter: string) => letter.repeat(40)
const data: GitGraphResponse = {
  repoFullName: 'owner/paper',
  currentBranch: 'draft',
  lastSyncCommit: sha('a'),
  branchesTruncated: false,
  historyTruncated: false,
  maxBranches: 10,
  commitsPerBranch: 100,
  page: {
    repositoryName: 'owner/paper',
    hasMore: false,
    head: sha('d'),
    commits: [
      {
        oid: sha('d'),
        parents: [sha('b'), sha('c')],
        message: 'Merge changes',
        kind: 'commit',
      },
      {
        oid: sha('c'),
        parents: [sha('a')],
        message: 'Side edit',
        kind: 'commit',
      },
      {
        oid: sha('b'),
        parents: [sha('a')],
        message: 'Main edit',
        kind: 'commit',
      },
      { oid: sha('a'), parents: [], message: 'Initial commit', kind: 'commit' },
    ],
    refs: [
      { name: 'refs/heads/draft', target: sha('d'), kind: 'current' },
      { name: 'refs/heads/side', target: sha('c'), kind: 'head' },
    ],
  },
}

describe('Read-only Git graph', function () {
  let originalScrollTo: typeof HTMLElement.prototype.scrollTo
  beforeEach(function () {
    resetMeta()
    sinon.stub(theme, 'useActiveOverallTheme').returns('light')
    // Browser APIs missing from the shared JSDOM bootstrap.
    globalThis.customElements = window.customElements
    originalScrollTo = HTMLElement.prototype.scrollTo
    HTMLElement.prototype.scrollTo = () => {}
    globalThis.CSS =
      window.CSS ?? ({ escape: (value: string) => value } as typeof CSS)
  })

  afterEach(function () {
    cleanup()
    HTMLElement.prototype.scrollTo = originalScrollTo
    sinon.restore()
  })

  it('filters a downloaded graph by reachability without changing branches', async function () {
    const details = sinon.stub()
    const provider = createSnapshotProvider(data.page, details)
    const result = await provider.getHistory({ refs: ['refs/heads/side'] })
    expect(result.commits.map(c => c.oid)).to.deep.equal([sha('c'), sha('a')])
    expect(await provider.getHistory()).to.equal(data.page)
    expect(details).not.to.have.been.called
    expect(provider.compare).to.equal(undefined)
    expect(provider.getFileDiff).to.equal(undefined)
  })

  it('loads only on opening and uses the real library to draw merge edges and highlight Sync base', async function () {
    const get = sinon
      .stub(fetchJSON, 'getJSON')
      .resolves({
        commit: data.page.commits[3],
        refs: [],
        changes: [],
        hasMoreFiles: false,
      })
    get.withArgs('/project/project/github-sync/graph').resolves(data)
    const post = sinon.stub(fetchJSON, 'postJSON')
    render(<GitHubGitGraph projectId="project" />)
    expect(get).not.to.have.been.called
    fireEvent.click(screen.getByRole('button', { name: 'Git graph' }))
    await screen.findByText('owner/paper')
    await waitFor(() =>
      expect(
        document
          .querySelector('web-git-graph')
          ?.shadowRoot?.querySelectorAll('.row').length
      ).to.equal(4)
    )
    const graph = document.querySelector('web-git-graph')!
    expect(graph.shadowRoot!.querySelectorAll('.merge').length).to.equal(1)
    expect(
      graph.shadowRoot!.querySelectorAll('svg path').length
    ).to.be.greaterThan(0)
    expect(graph.avatars).to.equal(false)
    await act(async () => {
      graph.refs = ['refs/heads/side']
    })
    expect(graph.data.commits).to.have.length(2)
    fireEvent.click(screen.getByRole('button', { name: 'Show Sync base' }))
    await waitFor(() =>
      expect(
        graph
          .shadowRoot!.querySelector('.row.selected')
          ?.getAttribute('data-oid')
      ).to.equal(sha('a'))
    )
    expect(graph.refs).to.have.length(0)
    expect(graph.data.commits).to.have.length(4)
    expect(post).not.to.have.been.called
    expect(get.firstCall.args[0]).to.equal('/project/project/github-sync/graph')
    await waitFor(() =>
      expect(get).to.have.been.calledWith(
        `/project/project/github-sync/graph/commit/${sha('a')}`
      )
    )
  })

  it('explains partial history and local edits separately from real Git commits', async function () {
    sinon
      .stub(fetchJSON, 'getJSON')
      .resolves({ ...data, historyTruncated: true, lastSyncCommit: sha('f') })
    render(<GitHubGitGraph projectId="project" />)
    fireEvent.click(screen.getByRole('button', { name: 'Git graph' }))
    await screen.findByText(/This is a partial history/)
    screen.getByText(/Unpublished Overleaf edits and discussions/)
    await screen.findByText('This commit is outside the loaded snapshot.')
    expect(screen.queryByRole('button', { name: 'Show Sync base' })).to.equal(
      null
    )
  })

  it('requires the viewer connection without disabling Overleaf navigation', async function () {
    sinon
      .stub(fetchJSON, 'getJSON')
      .rejects(
        new fetchJSON.FetchError(
          'Unauthorized',
          '/graph',
          undefined,
          undefined,
          { code: 'github_auth_required' }
        )
      )
    render(<GitHubGitGraph projectId="project" />)
    fireEvent.click(screen.getByRole('button', { name: 'Git graph' }))
    await screen.findByText(/Connect your own GitHub account/)
    expect(
      screen
        .getByRole('link', { name: 'Link to your GitHub account' })
        .getAttribute('href')
    ).to.equal('/user/github-sync/oauth2')
    expect(document.querySelector('web-git-graph')).to.equal(null)
  })
})
