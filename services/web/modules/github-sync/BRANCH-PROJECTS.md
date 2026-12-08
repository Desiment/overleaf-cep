# Independent GitHub branches — stages 1 and 2

## Scope

These stages provide independent branch storage, editor branch navigation,
shared membership/authorization, and shared compiler/spelling settings. They do
**not** implement the new Sync pause/resume protocol, branch-protection policy,
or submodules. Historical checkmarks in the requirements are not test results.

New imports and exports use this model. Existing connections are left unchanged;
there is no automatic migration or merging of independent projects.

## Storage

- `githubSyncProjectGroups` holds the connection: `rootProjectId`, stable GitHub
  `repositoryId`, and the current `repoFullName`. A repository name is an address,
  not its identity. Credentials remain in the existing per-user token store.
- The root is the original Overleaf project and stores the first imported branch.
  It is also the visible project and the authority for members and shared settings.
- Each additional branch is imported into a fresh Overleaf `Project`, marked with
  `githubSyncRootProjectId`. It is omitted from the owner's normal project list.
  No document IDs, history IDs, discussion IDs, sharing tokens, or member lists
  are copied from the root. The standard archive importer creates fresh documents
  and initializes a separate project history.
- Each `githubSyncProjectStates` record belongs to exactly one storage project.
  `groupId` links it to the shared connection. The existing `defaultBranchName`
  field means **this storage project's branch**, not the repository's default.
  Sync markers and conflict state remain branch-local.
- Grouped states do not store a second repository name. `getProjectState` resolves
  it from the group for the existing Sync code. Legacy states still store their
  own name. Updating a grouped state's branch or group identity is prohibited.

The root project ID is unique within the group collection. Grouped states have
unique `(groupId, defaultBranchName)` and `projectId` indexes. Repository IDs are
not globally unique: this stage does not merge unrelated users' projects or
deduplicate separate imports of the same repository.

Run the normal CE/Server Pro migration process before using the model:
`20261208000000_create_githubSyncProjectGroups_indexes` adds indexes only, including
the sparse `projects.githubSyncRootProjectId` index used for event fanout. It does
not rewrite existing data. Mongoose automatic index creation is disabled in this
application. The migration is shipped but is not run by this change.

## Internal API

`BranchProjectManager.createGroup(projectId, repository, branchName, syncState, importUserId)`
links an imported or exported root project to a repository and its initial branch.
The linking owner grants members read-only branch discovery/import through the
disclosure in the import/export UI. The group stores only the owner's ID; their
credential remains in the per-user token store. Export requires root ownership.

`getOrImportBranch(userId, projectId, branchName)` accepts either the root or a
branch project's ID. It requires authenticated Overleaf read access. Under a group-level
import lock it returns the existing branch project ID, or imports the requested
branch at a fixed commit into a fresh project. Existing branches can be reopened
without contacting GitHub, changing files, or advancing a Sync marker. A new
branch is fetched with the linking owner's read grant, using the repository ID to
resolve its current name. Failed imports are not registered as synchronized.
Access is checked again inside the lock and after import. A changed owner cannot
inherit the previous owner's grant. Already imported branches require no GitHub
token. Sync continues to use the initiating user's own token, never this grant.

`listBranches(projectId)` lists locally materialized branches without GitHub calls.
It is a trusted internal API, not an authorization boundary.

`GET /project/:project_id/github-sync/branches` requires login and project read
access. It combines local and remote names, without importing files. If GitHub or
the owner grant is unavailable, it returns local names with `remoteUnavailable`.
`POST /project/:project_id/github-sync/branch` returns the independent project ID.
Grouped requests never fall back to the legacy snapshot-replacement operation.
The selector is outside the GitHub-auth-gated Sync modal. It waits for buffered
editor operations both before requesting the branch and immediately before
navigation; if edits remain after ten seconds, it stays in the current editor.

## Shared access and settings

`ProjectGetter` overlays only the allowlisted ACL, sharing-token, compiler, and
spelling fields from the root, respecting projections. Missing root ACL fields
never fall back to stale branch values. A missing root fails closed. Documents,
history, discussions, root document, and sync markers stay branch-local.

Collaborator-management routes resolve the root before authorization and their
controllers. Invitations, leaving, access requests, member removal, and ownership
transfer therefore operate on one authority. Compiler/spelling writes resolve the
root in `ProjectOptionsHandler`; root-document writes do not. Only shared settings
and membership/revocation events fan out to all branch rooms. The existing real-time
service disconnects users on removal or changed privileges in those rooms.
This is not a durable event outbox: publication failures still require attention.

Navigation requires a signed-in user. Anonymous sharing-link navigation is not
implemented. Existing anonymous links continue to enter the root project.

## Deliberate interim restrictions

- The legacy in-place branch-switch service refuses grouped connections. Legacy
  connections retain their previous owner-only switch behavior.
- Disconnecting a group with multiple branches returns 409; no branch data is
  deleted. Deleting any grouped project or internal branch is also blocked before
  document flushing or archival. A single-branch group must be unlinked first.
  Multi-branch deletion/expiry and account-deletion interactions need a later
  lifecycle implementation; do not bypass the guard by deleting Mongo records.
- Older stage-1 groups without `importUserId` can reopen local branches but cannot
  import new ones. There is no grant-upgrade UI or automatic migration.
- Submodule or truncated Git trees are rejected, rather than importing a partial
  snapshot or treating absent entries as deletions.
- There is no crash recovery or multi-service transaction. A failure after project
  creation can leave an unregistered project/group for manual inspection. The
  operation reports failure; it must not be blindly retried as if it succeeded.
- Existing Sync behavior is otherwise unchanged. These stages do not claim that
  concurrent editing during Sync or comment anchors across incoming edits are
  fixed. Returning to a materialized branch does not edit its documents at all.

## Verification

From `services/web`:

```sh
yarn test:unit modules/github-sync/test/unit test/unit/src/Project/ProjectGetter.test.mjs
```

Frontend checks (also from `services/web`):

```sh
NODE_ENV=test TZ=GMT yarn exec mocha --timeout 10000 --exit \
  --require test/frontend/bootstrap.js 'modules/github-sync/test/frontend/*.test.*'
```

Unit tests cover schema/indexes, import/reopen isolation, authorization checks,
revocation during import, owner read grants, root ACL/settings projections,
invitation lookup, shared event fanout, deletion guards, and legacy protection.
Frontend tests cover selection without GitHub auth and buffered edits before and
during import. Persistence and external services are mocked; frontend tests use
JSDOM. They do not certify multi-service durability or live UI behavior.

## Production rollout gate (not executed by this change)

The intended target is the nearly empty production instance, not a staging
instance. Deployment remains a separate approved operation.

1. Back up MongoDB and project/history/file storage, even if the instance seems
   empty. Record the current image and confirm a restore procedure. Do not mix
   old and new web processes after grouped projects are created: older code does
   not enforce the shared authorization model or deletion guards.
2. Build the application image and frontend bundle. Review the normal CE migration
   list inside the deployment network (`yarn run migrations list -t server-ce`);
   see `tools/migrations/README.md`. Container startup normally runs pending
   migrations. Confirm the new migration ran and inspect all four new indexes
   before allowing branch imports. No existing records are rewritten.
3. Use a disposable repository with two plain-file branches and no submodules.
   Import as the owner. Invite a second Overleaf user who has no GitHub account.
   Confirm that user can list and first-open the other branch. Concurrent first
   opens must produce one branch state/project, not two.
4. In two browsers, edit different branches, create a discussion in each, and
   navigate A → B → A. Confirm content, document/history IDs, and discussions are
   unchanged by reopening; verify navigation created no GitHub commit.
5. Change compiler/spelling from a branch. Confirm both existing tabs update and
   compile with the shared compiler; changing the root document must remain local.
   Invite, downgrade, and remove a user from a branch's sharing dialog. Confirm
   every open branch loses the old privileges and reconnect/direct API access is
   refused. A third, uninvited user must not discover/import or open private branches.
6. Interrupt the editing browser's connection with a buffered edit. A branch
   change must stay in the current editor and preserve that edit. Repeat while
   an import request is in flight. Restore connectivity and verify the edit saves.
7. Revoke/disconnect the owner GitHub token. Local branches must still open;
   new remote imports must fail without affecting local work. Test that a Sync
   initiated by another user never publishes using the owner's credentials.
8. Confirm multi-branch unlink and grouped-project deletion are refused without
   data loss. Inspect web/real-time logs for failed shared-event delivery.

If the gate fails, stop new imports and investigate. Do not automatically revert
to the old application against grouped data, drop indexes, remove branches, or
retry an import with an unknown outcome. Restoration is a separately approved
operation. The new Sync algorithm and submodule support remain future work.
