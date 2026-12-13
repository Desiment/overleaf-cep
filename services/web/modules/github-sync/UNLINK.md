# Owner-selected GitHub unlink

Implemented locally after Global Sync. This increment does not implement Git
Bridge restrictions, gitlink-preserving copy publication, tree hiding, custom
builds, the embedded agent or deployment.

## Local selection and explicit confirmation

The owner chooses exactly one **already stored Overleaf branch**. Unlink does
not import unopened GitHub branches or contact GitHub. The local unlink action
is available from the branch selector even when GitHub authorization/discovery
fails. Legacy single-branch connections use the same local selection flow.
Disconnecting or reauthorizing the user's GitHub account remains a separate
operation; unlink does not read, remove or change account credentials.

`GET /project/:project_id/github-sync/unlink-plan` returns the repository label
and stored branch identities only after checking current ownership. The UI lists
the discarded branches, requires a branch selection, then displays a second
explicit confirmation describing deletion and standalone restoration.
Changing selection or refreshing the plan invalidates the confirmation.

`DELETE /project/:project_id/github-sync` now requires:

- `confirmed: true` (not a truthy string);
- one `keepProjectId`;
- `expectedProjectIds`: the complete displayed membership, without duplicates.

The service rechecks ownership, complete active membership, root links and the
confirmed selection under the group lifecycle lock before modifying anything.
Missing members, an unregistered child, a foreign keeper or changed membership
refuse the operation. Protected GitHub branches do not prevent local unlink;
the route uses the ordinary Sync ACL without a GitHub content-write check, and
the service restricts it further to the owner.

The browser uses buffered-edit-safe navigation: wait for acknowledgements before
the request, and navigate to the returned keeper project only after its existing
navigation guard succeeds. Controls and dialog dismissal are disabled while the
operation runs. A server error remains visible; it is not shown as success.

## Preserving the selected branch and discarded snapshots

All members are paused with the existing document-updater/reconnect mechanism.
Discarded children are soft-deleted first and the old root last if it is not the
keeper. Each uses native `ProjectDeleter` inside the server-owned, project-scoped
standalone lifecycle context. Deleted members share one deletion timestamp.

If the keeper is a child, it receives the effective root ACL/shared settings,
name, project-list visibility, shared tokens, pending invitation records and
tags. Its files, IDs, root document, Overleaf history and discussions are not
replaced. The kept root requires no authority transfer. The connection's group
and all branch Sync records are removed after the local operations complete.

Each discarded snapshot preserves its own files/history/discussions and the
effective participants/settings. It contains neither a root link nor a group
recovery manifest. Native restoration therefore returns an independent project,
without a GitHub connection or automatic Sync. Whole-group deletion retains its
separate whole-group restoration semantics.

The group share links stay with the keeper. If the old root is discarded, its
snapshot receives new tokens so restoring it cannot duplicate the keeper's
links. Other discarded branches retain their own distinct tokens. This reuses
the authority-transfer and standalone-snapshot logic introduced for Global Sync.

## Dependencies after unlink

Removing Sync state must not remove dependency protection. The kept project and
discarded snapshots retain `readOnlyDependencyPaths`, a branch-local list of
paths taken from the old `submodulePaths`. It contains no repository/group
identity, Sync baseline or credentials. Existing file metadata still records
the pinned dependency provenance; source files and their history are retained.

The editor guard uses these retained boundaries when there is no Sync state,
including ancestor operations and empty dependency directories. Ordinary paths
remain editable and GitHub branch-protection lookups are not performed on the
unlinked project. This also fixes dependency-boundary retention for standalone
snapshots produced by Global Sync's individual branch removal.

The subsequent [gitlink-preserving export increment](SUBMODULE-EXPORT.md) permits
publication when the branch has complete `readOnlyDependencies` metadata. Unlink
retains this provenance independently of Sync state, including empty roots.
Old projects without complete pins remain blocked before repository creation;
materialized dependency files are never published as ordinary parent files.

## Limits and verification

As with the previous lifecycle increments, this is not a distributed transaction.
Failures after partial deletion or authority transfer may require administrative
recovery. Concurrent import/Sync/unlink and arbitrary crash resumption remain
outside the specified happy path. No new automatic recovery is claimed.

Backend tests cover local owner checks, literal confirmation, full membership
checks, root/child/single-branch keepers, shared authority transfer, standalone
snapshots, legacy unlink, retained dependency protection and no-flattening export.
Frontend tests cover selection, second confirmation, cancellation, stale-plan
refresh, busy controls and navigation refusal with unacknowledged edits.

Local verification on 2026-12-12:

- Backend regression: **584 tests passed in 30 files**.
- Frontend regression: **32 tests passed in 5 suites**.
- Static checks: **17 JS/MJS syntax checks**, **8 TSX Babel transformations**,
  **3 JSON parses** and `git diff --check` passed.
- Full web TypeScript check: **166 diagnostics, none in changed files**. The
  full type check is not green; passing focused checks do not replace live QA.

Run the backend regression from the repository root:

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

Run the frontend regression from `services/web`:

```sh
NODE_ENV=test TZ=GMT TMPDIR=/tmp/opencode yarn mocha \
  --timeout 10000 --exit --require test/frontend/bootstrap.js \
  modules/github-sync/test/frontend/github-unlink.test.tsx \
  modules/github-sync/test/frontend/github-global-sync.test.tsx \
  modules/github-sync/test/frontend/github-branch-selector.test.tsx \
  modules/github-sync/test/frontend/github-history-acceptance.test.tsx \
  modules/github-sync/test/frontend/branch-navigation.test.ts
```

Independent live QA is required before release: unlink while keeping a root and
a child, with an owner and collaborator; inspect files, discussions, history,
permissions, share links and compilation; restore discarded branches and verify
they are standalone. Include private/nested and empty dependencies, protected
branches, disconnected GitHub credentials and retention cleanup. No live unlink,
restoration, GitHub mutation, build, push or deployment was performed here.
