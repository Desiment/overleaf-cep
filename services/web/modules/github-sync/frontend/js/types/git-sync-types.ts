export type GitSyncModalStatus =
  | 'loading'
  | 'need-export'
  | 'cannot-export'
  | 'need-auth'
  | 'need-permission'
  | 'merge-overview'
  | 'confirm-unlink'
  | 'unlink-unavailable'
  | 'run-merge'
  | 'run-merge-resolved'
  | 'run-accept-history'
  | 'show-conflict'

export type ProjectSyncState = {
  protected?: boolean
  head?: string
  reconciliation?: boolean
  conflictPaths?: string[]
  canPush?: boolean
  hasIndependentBranches?: boolean
  hasMultipleBranches?: boolean
  canUnlink?: boolean
  lastSyncCommit?: string
  lastSyncAt?: string | null
  mergeStatus:
    | 'clean'
    | 'conflict'
    | 'diverged'
    | 'deleted'
    | 'need-export'
    | 'need-permission'
  repoFullName: string
  defaultBranchName: string
  unmergedBranchName: string | null
  isOwner?: boolean
  ownerEmail?: string
}
