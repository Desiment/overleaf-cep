# Single-branch Sync: stage 2

Implemented locally against `REQUIREMENTS_SIMPLIFIED.md`. This is not a
deployment or live GitHub acceptance report.

## Status and explicit actions

`BranchSyncStatus.mjs` verifies repository access before looking up the branch.
A missing branch is `deleted`, not rewritten history. An inaccessible repository
is an access error, not evidence that a branch was deleted. Status reads do not
update Sync markers or project contents. Each Sync inspects the branch again.

Ordinary Sync refuses rewritten history. `POST /github-sync/accept-history`
requires `confirmed: true` and the displayed `expectedHead`. The server validates
the SHA and rechecks it inside the existing project Sync lock. The UI requires
two clicks and clears confirmation when status is refreshed.

Legacy in-place branch switching is disabled. Independent branch navigation
continues to open separate projects; it does not receive new files into an
already imported branch.

## Reconciliation

`RewrittenHistory.mjs` compares the actual Git tree at `lastSyncCommit`, current
Overleaf contents, and the new GitHub head. `lastSyncVersion` is **not** a clean
Git baseline: it can contain unpublished receive-only edits. Compatible local
changes are applied on the new head, without restoring old Git ancestry. With
no publication rights, the resulting edits remain local.

For incompatible edits with publication rights, a temporary branch is created
on the new GitHub head. Conflicting paths contain local choices, including
deletions. **These are proposals, not resolved conflicts.** GitHub may allow
merging without a native conflict warning. The UI lists affected paths and
requires manual review and resolution on GitHub before continuation. The target
branch and Overleaf contents are not changed when the proposal is created.

Continuation verifies that the proposal commit is an ancestor of the current
target. Use a merge that retains that ancestry; squash/rebase merging is not
recognized by this check. Edits present at `conflictVersion` are considered
handled by manual resolution. Only subsequent local changes are replayed.
Ordinary temporary-branch conflicts use the same continuation path.

Snapshot application retains the existing document-operation, archive and
discussion-preservation behavior. Established renames retain document IDs.
Ignored local files are preserved. Dependency reads use the owner token;
publication uses the initiating user's token and retains gitlinks.

## Branch protection

Any GitHub branch reported as `protected` is read-only for everyone, including
the owner. Protection checks use owner read credentials. Guards cover editor
operations, HTTP content mutations, discussion routes, and real-time edit/review
authorization. The private real-time check requires private API authentication.
The original Overleaf ACL is still required; GitHub rights do not grant access.

Joining a protected branch gives read-only UI permissions with comments
disabled. An unavailable protection check also disables editing, with a distinct
message. Reading and compilation remain available. Explicit Sync uses the
original project write ACL and can receive into protected branches, but never
publishes them. Internal snapshot operations use the existing operation-local
write bypass; a client-supplied source name does not enable it.

## Current limitations and release checks

- The old clean Git baseline must still be readable from GitHub. There is no
  independent durable baseline store. If it is unavailable, reconciliation
  fails without substituting a possibly dirty local snapshot.
- Protection checks are uncached and add GitHub/web requests to linked-project
  writes. Measure latency and API usage with concurrent editors before release.
- Reopen the editor after changing protection to refresh join-time UI privileges.
  Existing writable sessions recheck protection before edits/reviews.
- Live checks must cover force-push acceptance, compatible and conflicting edits,
  ordinary/manual conflict continuation, protected owner/collaborator editing,
  receive-only Sync, compilation, and preservation of discussions and pinned
  private dependencies. No live checks, push or deployment were performed here.
- Global Sync, lifecycle operations, builds, agents and the separate Git Bridge
  restriction remain outside this increment.

## Verification

Local verification on 2026-12-11 passed 431 web backend tests in 23 files,
162 focused real-time tests in 3 files, and 4 stage-2 frontend tests. Static
checks passed Babel transformation of 9 changed/new TypeScript sources and
tests, syntax checks for 28 JavaScript modules/tests, parsing of 3 JSON files,
and `git diff --check`.

Focused verification commands (run from the repository root unless noted):

```sh
TMPDIR=/tmp/opencode yarn workspace @overleaf/web test:unit \
  modules/github-sync/test/unit \
  test/unit/src/Editor/EditorController.test.mjs \
  test/unit/src/Editor/EditorHttpController.test.mjs \
  test/unit/src/Authorization/AuthorizationMiddleware.test.mjs \
  test/unit/src/Uploads/FileTypeManager.test.mjs \
  test/unit/src/ThirdPartyDataStore/UpdateMerger.test.mjs \
  test/unit/src/Project/ProjectGetter.test.mjs

TMPDIR=/tmp/opencode yarn workspace @overleaf/real-time test:unit --run \
  test/unit/js/AuthorizationManager.test.js \
  test/unit/js/WebApiManager.test.js \
  test/unit/js/WebsocketController.test.js

# From services/web; does not run the stage-1 submodule UI test.
NODE_ENV=test TZ=GMT TMPDIR=/tmp/opencode yarn mocha --timeout 10000 --exit \
  --require test/frontend/bootstrap.js \
  modules/github-sync/test/frontend/github-history-acceptance.test.tsx
```

The complete real-time unit run has three failures in unchanged
`DocumentUpdaterManager.test.js`: its Redis mock lacks `eval`, which the existing
queue implementation uses. The remaining 334 tests passed in that run.
Full web TypeScript checking reports 166 diagnostics outside the stage-2 changed
files. These broad checks are not green and must not be reported as passing.
