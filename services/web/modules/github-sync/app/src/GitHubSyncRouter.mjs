import logger from '@overleaf/logger'

import GitHubSyncController from './GitHubSyncController.mjs'
import AuthenticationController from '../../../../app/src/Features/Authentication/AuthenticationController.mjs'
import AuthorizationMiddleware from '../../../../app/src/Features/Authorization/AuthorizationMiddleware.mjs'

export default {
  apply(webRouter) {
    logger.debug({}, 'Init github-sync router')
    // start the GitHub OAuth flow by redirecting to GitHub authorization page
    webRouter.get(
      '/user/github-sync/oauth2',
      AuthenticationController.requireLogin(),
      GitHubSyncController.oauth2
    )

    // callback for GitHub OAuth flow
    webRouter.get(
      '/user/github-sync/oauth2/callback',
      AuthenticationController.requireLogin(),
      GitHubSyncController.oauth2Callback
    )

    // unlink GitHub account
    webRouter.post(
      '/user/github-sync/unlink',
      AuthenticationController.requireLogin(),
      GitHubSyncController.unlink
    )

    // get user git connection status
    webRouter.get(
      '/user/github-sync/status',
      AuthenticationController.requireLogin(),
      GitHubSyncController.getConnectionStatus
    )

    // get git user name and user's organizations
    webRouter.get(
      '/user/github-sync/orgs',
      AuthenticationController.requireLogin(),
      GitHubSyncController.getUserAndOrgs
    )

    // list user's repos
    webRouter.get(
      '/user/github-sync/repos',
      AuthenticationController.requireLogin(),
      GitHubSyncController.listUserRepos
    )

    // list branches for a repository
    webRouter.get(
      '/user/github-sync/branches',
      AuthenticationController.requireLogin(),
      GitHubSyncController.listRepoBranches
    )

    // create a new project from git server repo
    webRouter.post(
      '/project/new/github-sync',
      AuthenticationController.requireLogin(),
      GitHubSyncController.importRepo
    )

    // export project to git server
    webRouter.post(
      '/project/:project_id/github-sync/export',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanWriteProjectContent,
      GitHubSyncController.exportProject
    )

    // get project sync state
    webRouter.get(
      '/project/:project_id/github-sync/state',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanWriteProjectContent,
      GitHubSyncController.getProjectState
    )

    // get overview of the coming merge:
    // merge state (clean or diverged), unmerged commits, is OL version changed?
    webRouter.get(
      '/project/:project_id/github-sync/merge/overview',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanWriteProjectContent,
      GitHubSyncController.getMergeOverview
    )

    // merge OL project with Git server repo
    webRouter.post(
      '/project/:project_id/github-sync/merge',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanSyncProject,
      GitHubSyncController.gitMerge
    )

    webRouter.post(
      '/project/:project_id/github-sync/accept-history',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanSyncProject,
      GitHubSyncController.acceptHistory
    )

    webRouter.post(
      '/project/:project_id/github-sync/global/plan',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanSyncProject,
      GitHubSyncController.globalSyncPlan
    )
    webRouter.post(
      '/project/:project_id/github-sync/global/branch',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanSyncProject,
      GitHubSyncController.globalSyncBranch
    )
    webRouter.post(
      '/project/:project_id/github-sync/global/delete-branch',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanSyncProject,
      GitHubSyncController.deleteRemovedBranch
    )

    // The graph is read-only, but requires the viewer's own GitHub read access.
    webRouter.get(
      '/project/:project_id/github-sync/graph',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanReadProject,
      GitHubSyncController.getGitGraph
    )
    webRouter.get(
      '/project/:project_id/github-sync/graph/commit/:sha',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanReadProject,
      GitHubSyncController.getGitGraph
    )
    // Navigation and discovery do not require a GitHub account or write access.
    webRouter.get(
      '/project/:project_id/github-sync/archive',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanReadProject,
      GitHubSyncController.listArchivedDocuments
    )
    webRouter.get(
      '/project/:project_id/github-sync/archive/:doc_id',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanReadProject,
      GitHubSyncController.getArchivedDocument
    )
    webRouter.get(
      '/project/:project_id/github-sync/branches',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanReadProject,
      GitHubSyncController.listProjectBranches
    )

    // Navigate to independent storage for the branch; legacy links retain their switch.
    webRouter.post(
      '/project/:project_id/github-sync/branch',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanReadProject,
      GitHubSyncController.changeBranch
    )

    // unlink Git repo from Git server
    webRouter.get(
      '/project/:project_id/github-sync/unlink-plan',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanReadProject,
      GitHubSyncController.getUnlinkPlan
    )
    webRouter.delete(
      '/project/:project_id/github-sync',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanSyncProject,
      GitHubSyncController.unlinkRepo
    )
  },
}
