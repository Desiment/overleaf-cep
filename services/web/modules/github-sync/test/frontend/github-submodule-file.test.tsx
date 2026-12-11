import { expect } from 'chai'
import sinon from 'sinon'
import { cleanup, render, screen } from '@testing-library/react'
import * as projectContext from '@/shared/context/project-context'
import * as fileTreeContext from '@/shared/context/file-tree-data-context'
import FileViewHeader from '@/features/file-view/components/file-view-header'

describe('GitHub submodule linked-file header', function () {
  beforeEach(function () {
    sinon.stub(projectContext, 'useProjectContext').returns({
      projectId: 'project',
    } as ReturnType<typeof projectContext.useProjectContext>)
    sinon.stub(fileTreeContext, 'useFileTreeData').returns({
      fileTreeReadOnly: false,
    } as ReturnType<typeof fileTreeContext.useFileTreeData>)
  })

  afterEach(function () {
    cleanup()
    sinon.restore()
  })

  it('shows pinned provenance and download, without independent Refresh', function () {
    const commit = 'b'.repeat(40)
    render(<FileViewHeader file={{
      _id: 'dependency', id: 'dependency', type: 'file', selected: false,
      name: 'my style.sty', hash: 'blob',
      created: '2026-12-10T00:00:00Z',
      linkedFileData: {
        provider: 'github_submodule', repo: 'owner/private-lib', commit,
        path: 'folder/my style.sty', submodulePath: 'vendor/lib',
      },
    }} />)
    const source = screen.getByRole('link', { name: /owner\/private-lib/ })
    expect(source.getAttribute('href')).to.equal(
      `https://github.com/owner/private-lib/blob/${commit}/folder/my%20style.sty`
    )
    screen.getByText(/Read-only dependency/)
    expect(screen.getByRole('link', { name: 'Download' }).getAttribute('href'))
      .to.equal('/project/project/blob/blob')
    expect(screen.queryByRole('button', { name: /refresh/i })).to.equal(null)
  })
})
