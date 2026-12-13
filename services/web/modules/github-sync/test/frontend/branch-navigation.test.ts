import { expect } from 'chai'
import sinon from 'sinon'
import { navigateToBranch } from '../../frontend/js/branch-navigation'

describe('GitHub branch navigation', function () {
  function setup() {
    const docs = {
      awaitBufferedOps: sinon.stub().resolves(),
      hasUnsavedChanges: sinon.stub().returns(false),
    }
    const request = sinon.stub().resolves({ projectId: 'branch-b' })
    const navigate = sinon.spy()
    return {
      docs,
      request,
      navigate,
      run: () => navigateToBranch(docs, request, navigate, 'unsaved'),
    }
  }

  it('waits for acknowledgements before requesting and before navigating', async function () {
    const ctx = setup()
    await ctx.run()
    sinon.assert.callOrder(ctx.docs.awaitBufferedOps, ctx.request, ctx.navigate)
    expect(ctx.docs.awaitBufferedOps).to.have.been.calledTwice
    expect(ctx.navigate).to.have.been.calledOnceWith('/project/branch-b')
  })

  it('does not request a branch when edits remain buffered after the timeout', async function () {
    const ctx = setup()
    ctx.docs.hasUnsavedChanges.returns(true)
    await expect(ctx.run()).to.be.rejectedWith('unsaved')
    expect(ctx.request).not.to.have.been.called
    expect(ctx.navigate).not.to.have.been.called
  })

  it('stays in the current branch if edits made during import remain unsaved', async function () {
    const ctx = setup()
    ctx.request.callsFake(async () => {
      ctx.docs.hasUnsavedChanges.returns(true)
      return { projectId: 'branch-b' }
    })
    await expect(ctx.run()).to.be.rejectedWith('unsaved')
    expect(ctx.docs.awaitBufferedOps).to.have.been.calledTwice
    expect(ctx.navigate).not.to.have.been.called
  })

  it('waits for edits made during import to be saved before navigating', async function () {
    const ctx = setup()
    let acknowledge: () => void = () => {}
    ctx.docs.awaitBufferedOps.onSecondCall().callsFake(
      () =>
        new Promise<void>(resolve => {
          acknowledge = resolve
        })
    )
    const pending = ctx.run()
    await new Promise(resolve => setImmediate(resolve))
    expect(ctx.request).to.have.been.calledOnce
    expect(ctx.navigate).not.to.have.been.called
    acknowledge()
    await pending
    expect(ctx.navigate).to.have.been.calledOnce
  })

  it('does not navigate on a failed branch request', async function () {
    const ctx = setup()
    ctx.request.rejects(new Error('forbidden'))
    await expect(ctx.run()).to.be.rejectedWith('forbidden')
    expect(ctx.navigate).not.to.have.been.called
  })
})
