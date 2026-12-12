# Group deletion and restoration

This is the first implemented part of the Global Sync/group-lifecycle stage.
Global Sync, confirmed removal of deleted-remote branches, owner-selected unlink,
and the separate Git Bridge restriction are not implemented by this increment.
The subsequent Global Sync increment is documented in [GLOBAL-SYNC.md](GLOBAL-SYNC.md).

## Whole-project deletion

The normal project deletion entry point now delegates a GitHub-group member to
`GroupLifecycle.deleteGroup`. It checks that every registered branch exists and
points to the expected root before starting deletion. The operation pauses all
branch writes using the existing document-updater mechanism and reconnect event.
Native `ProjectDeleter.deleteProject` then runs for children first and the root
last, keeping the shared ACL available during child deletion.

Each `DeletedProject` stores its ordinary project snapshot plus a membership
manifest (`githubSyncGroup`: group ID, root project ID, branch project IDs).
All members share the same deletion timestamp and therefore the same configured
retention cutoff. Deletion metadata uses the current root's ownership and ACL,
not stale raw child ACL fields. Branch snapshots retain their own document,
history and sharing-token identities; shared tokens are not copied into every
live branch on restoration.

The group and per-branch Sync records remain in their existing collections during
soft deletion. No OAuth credentials are copied. Project access checks still need
an active Project/root, so these records alone do not grant access. GitHub is not
contacted, and the repository is not changed. The deletion confirmation describes
that the operation includes all Overleaf branches.

Account deletion enumerates only root/standalone projects. It does not separately
delete children with stale stored owner fields after a group ownership transfer.

## Restoration

Calling native `undeleteProject` for any retained member restores the group.
Before restoring anything, the operation verifies the complete set of retained
snapshots, group/Sync membership and root links, and rejects active or expired
members. It then uses native restoration for the root first and for each child.
Existing IDs, history references, branch links, Sync baselines, conflict state
and dependency metadata are retained. The normal restoration naming policy is
unchanged. No import, Sync or GitHub request is performed.

Administrative restoration to a different owner changes ownership on all
restored projects and clears the old owner's delegated branch-import permission.
It does not reuse that owner's GitHub credentials. Restoration to the same owner
retains the existing delegation.

The separately agreed **unlink** policy is different: discarded branches will
restore as standalone projects without their old repository/group association.
Unlink remains blocked for multi-branch projects in this increment.

## Expiration and operation boundaries

Expiration of any retained member runs native expiration for the whole group,
including its existing document, history, discussion and audit cleanup. The
membership manifest is removed with each expired snapshot; group and Sync records
are removed after expiration. The module expiration hook uses
`SyncStateManager.expireProjectState`, not the user-facing guarded unlink method,
so dependency metadata does not block retention cleanup.

A group lifecycle lock serializes delete/restore/expire operations for that
group. A server-owned `AsyncLocalStorage` context permits the native per-project
operations only for listed members. Request fields cannot select this bypass.
Standalone operations keep their existing behavior.

This is not a distributed transaction or a general crash-recovery mechanism.
Failures after partial deletion/restoration/expiration can still require
administrative recovery. The preflight checks refuse incomplete groups rather
than declaring a partial group restored. Concurrent imports/Sync/lifecycle work
and recovery from arbitrary service failures remain outside the specified happy
path; no new guarantees are implied.

## Verification

Focused backend tests cover orchestration, native-deleter delegation, preserved
identities and state, effective deletion ACLs, schema serialization, expiration,
owner changes, scoped bypasses, and refusal of incomplete groups. Existing
single-branch Sync, protection, dependency and project regressions are included.
Frontend tests check that project deletion confirmations describe the group scope.

Local verification results:

- Backend: **495 tests passed in 27 files** using the command below from the
  repository root.
- Frontend: **6 tests passed** in the three deletion-button suites below.
- Syntax checks: all **9 changed/new JS/MJS files** passed `node --check`.
- Babel: all **4 changed TSX files** transformed successfully with the existing
  production Babel configuration. All **3 changed JSON files** parsed.
- `git diff --check` passed.
- `yarn type-check --pretty false` in `services/web` remains non-green:
  **166 diagnostics**, none in this increment's changed files. This is not a
  clean full-project TypeScript result.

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
  test/unit/src/ThirdPartyDataStore/UpdateMerger.test.mjs
```

From `services/web`:

```sh
NODE_ENV=test TZ=GMT TMPDIR=/tmp/opencode yarn mocha \
  --timeout 10000 --exit --require test/frontend/bootstrap.js \
  test/frontend/features/project-list/components/table/project-tools/buttons/delete-projects-button.test.tsx \
  test/frontend/features/project-list/components/table/project-tools/buttons/delete-leave-projects-button.test.tsx \
  test/frontend/features/project-list/components/table/cells/action-buttons/delete-project-button.test.tsx
```

Before release, run live delete → restore → open both branches → compile checks
with an owner and collaborator. Verify discussions, history, private dependency
files, an outstanding conflict, and retention cleanup in an isolated test
environment. No live deletion, restoration, push or deployment was performed
during implementation.
