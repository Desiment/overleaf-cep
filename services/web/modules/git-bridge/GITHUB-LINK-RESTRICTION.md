# Git Bridge exclusion for GitHub-linked projects

Implemented locally. This restriction does not disable GitHub Sync, browser
editing, source downloads or compilation. It applies to Git Bridge access only.

## Request policy

`GitBridgeAuthMiddleware.mjs` continues to validate the PAT and the existing
Overleaf read/write ACL. Before invoking a project controller, it now checks
local persisted linkage on **every request**:

- Any `githubSyncProjectStates` record blocks access. This includes legacy
  single-branch connections, roots, children and temporary branch projects.
- A project's `githubSyncRootProjectId` marker also blocks access if its branch
  state is missing.
- A `githubSyncProjectGroups` record naming the project as its root also blocks
  access if the root's branch state is missing.

A linked project returns HTTP **403** for both reading and writing, including
when its owner has a valid PAT and full Overleaf permissions. The policy does
not inspect GitHub credentials, contact GitHub, resolve remote protection, or
depend on `GITHUB_SYNC_ENABLED`. Database errors use the existing HTTP 500 path
and do not invoke the controller.

The existing router applies this middleware to all four project API routes:

| Method | Route | Permission |
| --- | --- | --- |
| GET | `/api/v0/docs/:project_id` | read |
| GET | `/api/v0/docs/:project_id/saved_vers` | read |
| GET | `/api/v0/docs/:project_id/snapshots/:version` | read |
| POST | `/api/v0/docs/:project_id/snapshots` | write |

No project contents, history metadata or snapshot download URLs are generated
by these controllers after a denial; the write controller does not accept or
start an update.

PAT validation at `/oauth/token/info` remains account-level. Token creation,
listing and deletion are unchanged. Existing tokens are not revoked globally:
they still work for unlinked projects with the required Overleaf ACL. After
successful unlink or standalone restoration removes all linkage, the same
per-request check permits Git Bridge again. Retained dependency boundaries are
not a GitHub connection; existing dependency write guards remain unchanged.

## Git transport and limits

Source inspection confirms that the Java `WLRepositoryResolver.open` calls
`Bridge.getUpdatedRepo`, which calls the web metadata endpoint before returning
any repository, including one already present in its cache. A 403 is propagated
as a forbidden response rather than serving that repository. Snapshot writes
are checked separately by the web POST route. No Java or proxy changes are made.

This is not a cache purge or a way to retract previously downloaded contents.
It does not add atomic coordination with a link operation that occurs during an
already-running Git request, or revoke snapshot URLs issued before that link.
The existing Git integration card is unchanged; Git clients receive the existing
authorization-error presentation, not a new translated explanation.

## Verification

Local verification on 2026-12-12:

- Before the implementation, the new middleware suite had **15 failures and
  8 passes**, confirming that linked projects were not being rejected.
- After implementation, **612 backend tests passed in 32 files**, including
  **28 new Git Bridge tests**. Route tests use the real authorization middleware
  with mocked PAT/ACL/database dependencies and controller spies.
- The tests cover read and write denial, legacy/group connections, incomplete
  group markers, previously issued PATs across link/unlink, ordinary ACL denial,
  missing/invalid authentication, database failure and all four route guards.
- JS/MJS syntax checks and `git diff --check` passed.

Run the focused tests from the repository root:

```sh
TMPDIR=/tmp/opencode yarn workspace @overleaf/web test:unit \
  modules/git-bridge/test/unit
```

The broader regression also includes `modules/github-sync/test/unit` and the
ProjectDeleter, ProjectGetter, ProjectGroupMiddleware, EditorController,
EditorHttpController, AuthorizationMiddleware, FileTypeManager, UpdateMerger
and Mongodb unit suites.

No live Git transport, Java test suite, UI test, deployment or GitHub mutation
was run for this increment. Before release, independently verify Git access to
standalone projects and denial for linked legacy/root/child projects with an
existing PAT, including an already-cached repository, then verify access after
unlink. Unit tests and source inspection do not replace this end-to-end check.
