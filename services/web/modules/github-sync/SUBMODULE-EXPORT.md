# Publishing copies with pinned submodules

Implemented locally after file-tree visibility. The existing **Export to GitHub**
action can publish an unlinked project or project copy without flattening its
materialized dependencies. No new UI or automatic publication is introduced.

## Provenance and lifecycle

The Project schema now retains branch-local `readOnlyDependencies`: top-level
`path`, dependency `repo`, pinned `commit`, and `parentRepo` for resolving the
original relative URL. It contains no credentials, group identity or Sync
baseline and does not reconnect the project to its former parent repository.
`readOnlyDependencyPaths` retains write boundaries, including empty roots.

Import records these fields from the fully resolved graph. Incoming Sync updates
them with the applied snapshot and clears them when dependencies are removed.
An explicit no-op Sync also records provenance for existing linked projects.
Navigation and status inspection do not populate it or contact dependencies.

Project duplication copies this metadata and linked files, but not the GitHub
connection. Unlink and standalone deletion/restoration retain the branch's own
metadata. Keeping a child branch does not copy another branch's dependency pins.
Nested dependencies stay encoded in the pinned dependency repositories: only
top-level links belong in the new parent tree.

## Publication

1. Require the current project owner and an unlinked project. Keep rejecting
   incomplete pin metadata, unknown linked files and mismatched boundaries.
2. Read the current accepted local snapshot, including unpublished parent edits.
   Require `.gitmodules` to describe the retained paths and repositories.
3. Use Git's config parser/writer with `--no-includes`. Convert relative URLs to
   absolute GitHub URLs so a new parent name or owner cannot retarget them. Keep
   section names and unrelated configuration keys. Absolute URLs remain
   unchanged. Do not execute submodule commands, hooks or config includes.
4. Validate the entire pinned graph, including private/nested dependencies, with
   the exporting owner's token before creating any repository or editing local
   configuration. Reuse dependency path, size, depth and blob-integrity checks.
   No access to the former parent repository or its owner's credentials is needed.
5. If URLs changed, update only this project's `.gitmodules` through the normal
   editor/history operation and capture the resulting history version. The source
   project of a copy is untouched. This prevents a false local configuration
   change on the next Sync.
6. Publish ordinary parent blobs subject to `.gitignore`, plus `.gitmodules` and
   top-level Git tree entries with `type: commit`, `mode: 160000` and the retained
   SHA. Ignore rules cannot drop these existing dependency references. Never read
   materialized dependency contents from local history for blob upload; nested
   `.gitignore` files inside dependencies are not parent publication rules.
7. Record the new repository group and its branch-local dependency roots, initial
   Git commit and accepted local history version. Later Sync retains the usual
   dependency protection and initiating-user publication policy.

Initial export remains owner-only, so the owner is also the publishing initiator.
Neither server-created repositories nor GitHub mutations are performed merely by
copying, unlinking, revealing files or browsing the project.

## Limits and verification

Old copies/unlinked projects without complete pin provenance remain blocked.
Leaf files alone cannot identify empty roots or reliably reconstruct the complete
graph. No pin is guessed from the current GitHub branch. For an existing linked
source, an explicit no-op Sync can record metadata before a new copy is made;
otherwise import the source again. This is not a bulk migration or relinking flow.

Publication is not a distributed transaction. Failure after configuration
normalization can leave the canonical URLs in local history; later failure after
repository creation can leave a partially published repository. No automatic
rollback, remote deletion or recovery guarantee is added. Concurrent export/edit
and arbitrary crash recovery remain outside the specified increment.

Local verification on 2026-12-12:

- Backend regression suite: **663 passing tests in 36 files**, including Sync,
  lifecycle/unlink, Git Bridge, copy/restore, editor and visibility regressions.
- Existing frontend regression suite: **45 passing tests in 6 suites**. No
  frontend code changed in this increment.
- **17 JS/MJS syntax checks** and `git diff --check` passed. The full web TypeScript
  check was not rerun; its previous 166 diagnostics remain an outstanding
  repository-wide verification limitation, not a green check for this increment.
- The new export tests failed before implementation. Coverage includes metadata
  validation, empty/nested/private dependencies, owner credentials, URL rewriting,
  preflight refusals, Git tree wire format, copy/schema preservation, Sync metadata
  updates and a clean first-Sync content comparison after export.

Focused backend command, from the repository root:

```sh
TMPDIR=/tmp/opencode yarn workspace @overleaf/web test:unit \
  modules/github-sync/test/unit/SubmoduleExport.test.mjs \
  modules/github-sync/test/unit/GitHubSyncHandler.test.mjs \
  modules/github-sync/test/unit/GitHubApiClient.test.mjs \
  modules/github-sync/test/unit/GitHubProjectImporter.test.mjs \
  modules/github-sync/test/unit/GitIgnoreSync.test.mjs \
  test/unit/src/Project/ProjectDuplicator.test.mjs \
  test/unit/src/Project/ProjectDeleter.test.mjs
```

Tests use real Git config parsing/writing and dependency resolution with mocked
GitHub, persistence and editor operations. Independent live QA is still needed:
copy to another owner/organization, inspect the new Git tree for `160000` entries,
verify no dependency blobs were published, then exercise no-op and incoming Sync,
read-only folders, compilation, unlink and standalone restoration. No real GitHub
repository creation, push or deployment was performed during this increment.
