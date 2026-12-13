# Global Sync

Implemented locally against `REQUIREMENTS_SIMPLIFIED.md`. This is the next
increment after whole-group deletion/restoration, not a deployment. Multi-branch
unlink, Git Bridge restrictions, tree hiding, custom builds and the agent remain
separate work.

Owner-selected unlink was added by the subsequent [unlink increment](UNLINK.md).

## Explicit action and branch results

The branch selector offers Global Sync to users with the normal Overleaf Sync
ACL. Protection of the current GitHub branch does not remove that permission:
ordinary Sync still enforces receive-only behavior for protected branches.
Opening the dialog does not perform discovery, import or Sync. Clicking
**Sync all branches** drains the current editor's buffered operations, captures
the GitHub branch list, and processes its branches sequentially.

The browser uses three authenticated POST endpoints:

- `global/plan`: read the complete paginated GitHub list and existing branch
  records. Return pending remote branches and retained local branches missing
  remotely. No files are imported, synced or deleted by this endpoint.
- `global/branch`: authorize the initiating user, verify their GitHub repository
  identity/read access, import the branch if needed using the existing delegated
  owner-read mechanism, and call ordinary `doGitMerge` for that branch as the
  initiating user. Parent publication never uses the owner's delegated token.
- `global/delete-branch`: require literal confirmation, current ownership, a
  matching branch/project/group and a fresh successful GitHub listing proving
  that the branch no longer exists, then remove only that representation.

All three paths are under `/project/:project_id/github-sync/`. Every request
checks permissions again; the earlier plan is not an authorization grant.

Separate branch requests avoid one HTTP request spanning all imports/Syncs.
The dialog must remain open; this is not a durable background job. Navigating
away or reloading can interrupt the client-side sequence. No automatic retry,
cross-branch transaction or crash-resumption guarantee is added.

All remote branches in the captured list are processed, including unopened,
`week-*` and temporary conflict branches. There is no special weekly ordering,
cross-branch merge or cascading rebase. Temporary branches created during this
run are discovered by the next run. Concurrent branch creation/deletion remains
outside the specified happy path.

Each result shows synchronized, no changes synchronized, conflict, separate
history confirmation required, deleted on GitHub, or not completed. A no-op with
receive-only access does not claim that unpublished local edits were published.
Errors remain visible per branch. No global success is inferred from partial
completion. Ordinary Sync keeps responsibility for protected branches, pinned
dependencies, gitignore, content/history preservation and conflict proposals.

Global Sync passes neither history-acceptance SHA nor a conflict-resolution
claim. The user opens the relevant branch to review and confirm rewritten
history or to continue the existing manual conflict workflow. Result navigation
uses the existing buffered-edit-safe navigation helper.

## Confirmed deletion and standalone restoration

Absent remote branches are skipped and retained unless the owner explicitly
confirms removal of each representation. A failed GitHub request is not evidence
that a branch was deleted. The warning names the branch, includes unpublished
work, and explains restoration. Cancel does not change content or Sync state.

The approved restoration policy differs from whole-group deletion: an individual
representation removed by Global Sync restores as a **standalone project** with
its branch-local files, IDs, history and discussions plus effective shared
participants/settings. Its snapshot has no `githubSyncRootProjectId` or group
recovery manifest, and its old Sync record is removed. Native restoration does
not contact GitHub, recreate a remote branch or restore the former connection.
Pinned dependency files retain their existing read-only metadata; publication
must not flatten them. The existing copy-publication guard remains in place.

Removal uses the existing group lifecycle lock, pauses branch writes and invokes
native deletion inside a server-owned, project-scoped lifecycle context. Request
fields cannot opt into standalone snapshots or bypass group guards.

If the removed branch stores the group's root authority, a surviving branch is
promoted. Only the shared ACL/settings, group name, list visibility and root links are transferred;
its files, root document, history and Sync/conflict/dependency state are untouched.
Pending invitation records and project-list tags follow the surviving root.
Existing group sharing tokens remain with the surviving group; the removed root's
standalone snapshot gets fresh tokens so restoration cannot duplicate those
links. A removed child keeps its own branch-local tokens, not the shared root's.
If the last representation is removed, the empty group is removed too.

Root transfer is not atomic across services. Partial deletion or transfer failure
can require administrative recovery, as with the previous lifecycle increment.
The single-branch removal path checks complete membership and valid root links
before it begins. Concurrent import/Sync/lifecycle operations remain excluded.

## Integration correction

Review found that the previous lifecycle increment used
`db.githubSyncProjectGroups`, but the native Mongo adapter did not expose that
collection. Its unit mocks had hidden the missing binding. This increment adds
the binding and an adapter regression test that failed before the fix. No live
group deletion/restoration had been claimed verified.

## Verification

- Backend regression: **562 tests passed in 29 files**.
- Frontend: **22 tests passed in 4 suites** (Global Sync, selector, history
  confirmation and buffered-edit-safe navigation).
- All **14 changed/new JS/MJS files** passed `node --check`; all **4 changed/new
  TSX files** passed Babel transformation; all **3 JSON files** parsed.
- `git diff --check` passed.
- Full web `yarn type-check --pretty false` remains non-green with **166
  diagnostics outside the changed files** and none in the changed files.

Backend command from the repository root:

```sh
TMPDIR=/tmp/opencode yarn workspace @overleaf/web test:unit \
  modules/github-sync/test/unit \
  test/unit/src/Project/ProjectDeleter.test.mjs \
  test/unit/src/Project/ProjectGetter.test.mjs \
  test/unit/src/Project/ProjectGroupMiddleware.test.mjs \
  test/unit/src/Editor/EditorController.test.mjs \
  test/unit/src/Editor/EditorHttpController.test.mjs \
  test/unit/src/Authorization/AuthorizationMiddleware.test.mjs \
  test/unit/src/Uploads/FileTypeManager.test.mjs \
  test/unit/src/ThirdPartyDataStore/UpdateMerger.test.mjs \
  test/unit/src/infrastructure/Mongodb.test.mjs
```

Frontend command from `services/web`:

```sh
NODE_ENV=test TZ=GMT TMPDIR=/tmp/opencode yarn mocha \
  --timeout 10000 --exit --require test/frontend/bootstrap.js \
  modules/github-sync/test/frontend/github-global-sync.test.tsx \
  modules/github-sync/test/frontend/github-branch-selector.test.tsx \
  modules/github-sync/test/frontend/github-history-acceptance.test.tsx \
  modules/github-sync/test/frontend/branch-navigation.test.ts
```

Before release, independently exercise multiple real GitHub branches and users,
private dependencies, protected/receive-only branches, rewritten history,
conflicts, deleted child/root/last branches and standalone restoration. Verify
history, discussions, participants, share links and retention with real services.
Local mocks and transformation checks do not replace that QA. No build, live
GitHub mutation, live project deletion/restoration, push or deployment was run.
