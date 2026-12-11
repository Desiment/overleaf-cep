# Independent GitHub branches — stages 1–4

## Scope

These stages provide independent branch storage, editor branch navigation,
shared membership/authorization, shared compiler/spelling settings, and a
branch-local write pause around Sync using ordinary ShareJS reconnection, and
the stage-4 happy-path file/discussion integration described below. They do
**not** implement branch-protection policy. Subsequent read-only submodule
support is described in [SUBMODULES.md](SUBMODULES.md). Historical checkmarks
in the requirements are not test results.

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
token. Main-repository Sync continues to use the initiating user's own token;
submodule reads use the current project owner's token as described separately.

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

## Stage 3: reuse ordinary disconnect/reconnect

The existing `gitSync` lock serializes Sync for a storage project. Inside that
lock, Sync calls the private document-updater `write-pause` endpoint. This sets
a flag alongside the existing pending-project-updates queue, drains accepted
operations using `processOutstandingUpdatesWithLock`, and flushes loaded documents.
Real-time checks the flag atomically when enqueueing an operation. While paused,
it disconnects without acknowledging that operation or emitting an OT error.
The client's normal inflight/pending queues remain intact.

The branch-only `githubSync:pause` event disconnects other connected clients.
Project joins return 503 while paused; real-time translates this into the existing
`retry` response. Project-authorized mutating HTTP requests also return 503 for
the paused storage project. Internal Sync calls can still update documents.
Other branch projects have different queues and remain available.

Sync's existing UpdateMerger → setDocument path produces versioned OT operations.
The pause is removed in `finally`. The ordinary connection retry then rejoins
the project/documents, calls `catchUp`, and flushes remaining local operations.
There is no page reload, new client queue, custom reconciliation, or extra ack
protocol. Existing reconnect/OT guarantees and limitations apply. Local operations
sent only after resuming are not part of the Sync snapshot just published.

This is the happy path, not crash recovery. The pause has no automatic expiry;
if the Sync process dies before cleanup, an operator must inspect the operation
and clear the pause via the private DELETE `write-pause` endpoint before resuming.
HTTP requests already executing when the pause begins are not drained by this
mechanism.

## Stage 4: content Sync and branch-local discussions

See [Git ignore behavior](GITIGNORE.md) for root/nested `.gitignore`, ignored
local files, and protection of files omitted during import.

`SnapshotFiles` compares only exported file contents and paths with Git blob
hashes, including empty text files. History versions, comment ranges, messages,
and discussion statuses do not count as Git changes. Identical local/remote
snapshots do not create a commit or update documents. Outgoing changes are read
from the paused history snapshot; a successful local-only publication does not
re-import that snapshot into Overleaf.

The existing GitHub merge mechanism is retained by explicit user decision:
create a temporary branch, merge and validate there before updating the target,
delete it after success,
or leave it for manual conflict resolution. A conflicting merge leaves the local
documents untouched. Stage 4 does not add a different conflict-resolution UI.
This temporary branch is an approved exception to the earlier wording of
`sync::06` in the requirements documents.

`ProjectSnapshotApplier` applies incoming and merged contents through existing
editor operations. GitHub's compare result supplies established renames; these
move/rename the same entity before applying text edits. Existing documents use
`setDocument` and normal diff/OT transformation in both ShareJS and history-OT.
Unchanged documents are skipped. No discussion data is imported from GitHub or
another branch. An unidentified delete/add pair involving a discussed document
stops rather than silently guessing its identity. Rename detection is limited to
the GitHub compare result; large or ambiguous rename sets are not a new inference
project in this stage.

Deletion uses the normal editor soft-delete path. GitHub doc-to-binary replacements
first soft-delete the previous document, preserving it in docstore with its ID,
text and ranges. A later file at that path receives a new ID. The branch selector
offers a read-only archive listing deleted documents, their source, discussion
anchors, messages, authors and statuses. Its GET endpoints require login and
project read access, not a GitHub token. Opening the archive does not join the
document updater, restore the tree entry or attach threads to a new document.
The archive uses existing docstore retention; no separate permanent backup or
restore workflow is introduced.

Users who can edit the Overleaf project and read GitHub but cannot push can run
receive-only Sync. Compatible local/remote changes are merged locally with
`git merge-file` (already installed in the CE image), without any GitHub writes.
Binary and incompatible edits stop before local application. After receiving,
`lastSyncCommit` identifies the received remote baseline; `lastSyncVersion` is
the processed local history snapshot, not proof of publication. Content comparison
against that remote SHA keeps local changes pending and lets a later writer
publish them. Final branch-protection enforcement remains out of scope.

During the pause, HTTP discussion writes still receive 503. New-comment/reply
forms retain their input on errors; message editing now also retains its draft
until a successful save. The user can retry after reconnect. History-OT discussion
operations use its ordinary queue. Thread data reloads on ordinary reconnect to
show saved messages/status events missed while disconnected. There is no new HTTP
retry queue, acknowledgement protocol, or crash-recovery mechanism; existing
in-flight request/reconnect limitations still apply.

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
- Truncated Git trees are rejected rather than treating absent entries as
  deletions. Legacy ungrouped connections must be re-imported to use submodules.
- There is no crash recovery or multi-service transaction. A failure after project
  creation can leave an unregistered project/group for manual inspection. The
  operation reports failure; it must not be blindly retried as if it succeeded.
- Stage 4 covers ordinary receive/publish/compatible merge, established renames,
  soft deletions and type replacements. Full recovery after partial application,
  rewritten Git history, and complex rename collisions are not certified here.
  Returning to a materialized branch does not edit its documents at all.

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

Stage-4 verification (2026-12-08; no new test files):

- GitHub module and existing UpdateMerger unit checks: **72 passed**.
- Existing branch navigation, editor comments and reconnect frontend checks:
  **43 passed**.
- Existing editor-core comment/range and text-diff checks: **57 passed**;
  ranges-tracker checks: **15 passed**.
- One-off happy-path smoke checks passed for content/noop detection, receive,
  same-ID rename/move, editor deletion calls, publication without re-import,
  temporary-branch merge, receive-only merge followed by publication, and archive
  reading. External APIs/editor storage were mocked; local `git merge-file` and
  the archive's existing history-OT range conversion were executed directly.
- Frontend TypeScript check: **197 diagnostics**. This includes a nullable `data`
  diagnostic on the new receive-only pending-changes condition in
  `git-sync-merge-overview-modal.tsx`. Check failures were reported and left
  unchanged as requested. This is not a clean TypeScript build.
- JavaScript syntax, locale JSON parsing and `git diff --check` passed.

These checks do not replace the two-user live GitHub/browser verification in
stage 5, especially archive rendering, rejected message draft retention, and
comment anchors after reconnect. No migration or deployment was performed.

## UI completion (2026-12-08)

The Sync modal now identifies the current branch, its comparison commit and the
last completed Sync time. `lastSyncAt` is optional and is recorded only after a
successful Sync, including a no-op or receive-only Sync. Existing connections and
new imports show "Not recorded yet" until that happens; no historical time is
inferred or backfilled. The comparison commit is not labelled as publication of
all local work: receive-only Sync can leave local files pending.

Local file changes and incoming commits are shown separately. Receive-only users
get a receive action without a commit-message field. No-change actions are
disabled; grouped multi-branch unlink is not offered. A failed status read offers
retry, not unlink. While Sync runs, the modal cannot be dismissed; errors stop the
spinner and offer a status check rather than replaying the write. Completion
reloads the full state, preserving owner/permission metadata. The existing
temporary-branch conflict flow names the actual target branch. Rewritten-history
recovery remains unsupported in this UI and its Sync action is disabled.

For grouped branches, A → B → A reopens the same internal projects without
importing or replacing documents. Saved messages, replies, authors, statuses and
document anchors remain branch-local. Discussions are fetched by project ID;
navigation does not copy them between branches. This does **not** promise that
unsent comment-form drafts survive page navigation. Legacy in-place branch
retargeting is not the independent-branch model and has no new guarantee here.

Verification: **72 existing backend tests** and **43 existing frontend tests**
passed, including reopening the same branch IDs, editor comments and reconnect.
Eight one-off JSDOM UI checks passed for publication, no-change state, receive-only
pending work, receiving with local work, loading retry, conflict target text,
post-Sync metadata refresh and archive anchors/messages. Two one-off mocked
backend checks passed for unlink/permission metadata and completed-Sync time.
No new test files were added to the repository. TypeScript reports **166**
diagnostics (down from 197), **none in `modules/github-sync`**. This is not a clean
repository-wide type check. Syntax, locale JSON and diff checks passed.

These are component/unit checks with mocked persistence and GitHub, not the live
two-user browser verification below. No migration, deployment or push was run.

## Production rollout gate (not executed by this change)

The optional [read-only Git graph](GIT-GRAPH.md) is a separate viewer. It does not
run Sync or change branch storage and requires the viewer's own GitHub access.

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
   Stage 3 requires the updated web, real-time, and document-updater services
   together; the private write-pause endpoints and queue gate must all be present.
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
   For stage 3, run Sync with two tabs on the same branch and local buffered edits.
   Confirm temporary disconnection, automatic rejoin without page reload, and
   retention of those edits after incoming GitHub changes. Another branch must
   remain editable. This uses the existing recovery path, not a new protocol.
7. Revoke/disconnect the owner GitHub token. Local branches must still open;
   new remote imports must fail without affecting local work. Test that a Sync
   initiated by another user never publishes using the owner's credentials.
8. Confirm multi-branch unlink and grouped-project deletion are refused without
   data loss. Inspect web/real-time logs for failed shared-event delivery.

If the gate fails, stop new imports and investigate. Do not automatically revert
to the old application against grouped data, drop indexes, remove branches, or
retry an import with an unknown outcome. Restoration is a separately approved
operation. Add the separate submodule smoke checks in [SUBMODULES.md](SUBMODULES.md)
before deploying that feature. Deferred recovery/policy work remains future work.
