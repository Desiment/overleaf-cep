import type {
  GitGraphCommitDetails,
  GitGraphPage,
} from '@web-git-graph/protocol'
import type { GitGraphProvider } from '@web-git-graph/web'

// Filter only the downloaded snapshot. This does not navigate Overleaf branches.
export function createSnapshotProvider(
  page: GitGraphPage,
  getDetails: (sha: string) => Promise<GitGraphCommitDetails>
): GitGraphProvider {
  return {
    async getCapabilities() {
      return {
        protocolVersion: '1',
        history: true,
        details: true,
        compare: false,
        diff: false,
        workingTree: false,
        stashes: false,
        maxPageSize: page.commits.length,
      }
    },
    async getHistory(request) {
      if (!request?.refs?.length) return page
      const byId = new Map(page.commits.map(commit => [commit.oid, commit]))
      const pending = page.refs
        .filter(ref => request.refs!.includes(ref.name))
        .map(ref => ref.target)
      const reachable = new Set<string>()
      while (pending.length) {
        const oid = pending.pop()!
        if (reachable.has(oid)) continue
        reachable.add(oid)
        pending.push(...(byId.get(oid)?.parents || []))
      }
      return {
        ...page,
        commits: page.commits.filter(commit => reachable.has(commit.oid)),
      }
    },
    async getCommitDetails(_repositoryId, revision) {
      if (revision.kind !== 'commit')
        throw new Error('Only GitHub commits are available')
      return getDetails(revision.oid)
    },
  }
}
