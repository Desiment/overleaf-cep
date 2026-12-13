import type { GitGraphPage } from '@web-git-graph/protocol'

export type GitGraphResponse = {
  repoFullName: string
  currentBranch: string
  lastSyncCommit: string | null
  branchesTruncated: boolean
  historyTruncated: boolean
  maxBranches: number
  commitsPerBranch: number
  page: GitGraphPage
}
