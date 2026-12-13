# Read-only GitHub submodules

Subsequent increments add [owner-selected unlink](UNLINK.md) and
[gitlink-preserving copy publication](SUBMODULE-EXPORT.md). The verification
results below describe the original submodule increment.

## Access and visibility

Public and private GitHub dependencies are resolved at the gitlink's pinned
commit, including nested submodules. Dependency reads use the **current root
project owner's** GitHub token. The owner must be able to fetch every pinned
dependency. An inaccessible dependency stops import before archive/project
creation and stops Sync before project file application or target-branch
publication. There is no separate repository/SHA approval record or dialog.
Main-repository publication still uses the initiating user's token, including
the existing receive-only behavior for users without publication access.

All project participants are trusted. They can view, download, export and compile
dependency sources, including private sources, and those sources may remain in
project history and build output. The import/export disclosure states this.
Removing a dependency or revoking GitHub access does not erase historical copies.

## Storage and editor behavior

- `.gitmodules` remains a parent-repository file. Change submodule configuration
  and pinned commits in GitHub, then use project Sync; local `.gitmodules` edits
  or deletion are rejected by Sync while dependencies are present.
- Dependency contents are binary `File` records with
  `linkedFileData.provider = 'github_submodule'`, repository, commit and original
  path. The existing linked-file viewer supplies text/binary previews, link icon
  and download. The header links to the pinned source; per-file Refresh is hidden.
- The shared `overleaf-editor-core` history schema also accepts this provider
  and preserves its pinned commit, repository, paths and import timestamp.
  Real VPS import exposed this missing integration: document-updater rejected
  the metadata with HTTP 400, surfaced by web as HTTP 500. Schema regression
  tests cover the same metadata with and without the timestamp.
- Dependency files cannot be edited, uploaded over, restored over, deleted,
  renamed or moved through the editor. The server also protects ancestor folder
  operations and move destinations. A request's `source` value does not bypass
  the guard; only operation-local server state permits internal Sync writes.
  Folder/multi-selection actions can still be offered by the UI and rejected by
  the backend. Dependency file dragging and context menus are disabled.
- `githubSyncProjectStates.submodulePaths` is optional and branch-local. No
  migration or bulk project rewrite is required. Fresh imports materialize the
  dependency plan before recording `lastSyncVersion`.
- Comparison maps use virtual `gitlink:<sha>` values, not dependency file blobs.
  Outgoing trees retain real gitlinks through GitHub's `base_tree`. Both base
  gitlink roots and stored dependency roots exclude materialized files from
  publication. Copying a project with linked dependency files does not allow
  exporting those files as ordinary files into a new GitHub repository.
- Additions cannot claim existing ordinary local files. Updates/removals replace
  linked metadata and remove obsolete dependency contents through normal editor
  operations. A dependency becoming an ordinary parent file loses its linked
  identity, even when its bytes are unchanged.

## Resolution and merge ordering

`SubmoduleTree` uses Git's config parser with `--no-includes` for `.gitmodules`.
It does not clone, execute hooks or run `git submodule update`. HTTPS, GitHub SSH
syntax and Git-relative URLs normalize to GitHub API repository addresses;
other hosts/transports are not supported. Each dependency blob is prefetched,
bounded and verified against its advertised size and Git blob hash before
application. Dependency paths must satisfy the editor's path rules. Symlinks,
cycles and truncated trees are rejected.

The graph is bounded by 8 traversal levels (including the root), 64 submodules,
`Settings.maxEntitiesPerProject` tree entries and `6 * Settings.maxUploadSize`
bytes across the root tree and dependencies. `.gitmodules` reads additionally
have a 1 MiB cap. These are conservative bounds; directories count as entries.
Dependency `.gitignore` and `.gitmodules` files are retained as linked files,
not used to omit tracked dependency contents.

Sync validates the incoming pinned graph even for no-op requests. Two-way merges
are made on a uniquely named temporary branch against the previously fetched
remote SHA. The merged graph is validated before a non-force update of the
target branch. Success removes the temporary branch; merge/ref conflicts retain
it. A later validation/network failure can also leave a temporary branch for
inspection, but does not publish an unvalidated graph to the target branch.

## Deliberate limitations

- Legacy ungrouped connections must be re-imported to use submodules. Existing
  materialized branch navigation still requires no GitHub request.
- Owner-selected unlink now retains dependency sources, read-only boundaries
  and available pinned metadata locally. Copy publication requires complete
  metadata, including empty roots; legacy copies without pins still fail closed.
  See [UNLINK.md](UNLINK.md) and [SUBMODULE-EXPORT.md](SUBMODULE-EXPORT.md).
- There is no cross-service transaction or crash recovery. Storage/network
  failure during application can leave a partial update or an unregistered
  imported project; inspect it rather than blindly retrying. This change does
  not fix `ArchiveManager`, rewritten-history recovery or branch protection.
- Administrator archive-filter overrides can still omit parent files. Default
  filters retain `.gitmodules` and `.gitignore` as editable parent documents.
- Do not roll back to an older Sync writer against materialized dependencies:
  it does not understand their publication/read-only rules.

## Verification

From the repository root:

```sh
yarn workspace @overleaf/web test:unit modules/github-sync/test/unit \
  test/unit/src/Editor/EditorController.test.mjs \
  test/unit/src/Uploads/FileTypeManager.test.mjs \
  test/unit/src/ThirdPartyDataStore/UpdateMerger.test.mjs \
  test/unit/src/Project/ProjectGetter.test.mjs
```

Optional frontend regression command (not run during the stage-1 review):

```sh
NODE_ENV=test TZ=GMT yarn workspace @overleaf/web exec mocha \
  --timeout 10000 --exit --require ./test/frontend/bootstrap.js \
  'modules/github-sync/test/frontend/*.{ts,tsx}' \
  test/frontend/features/file-view/components/file-view-header.test.tsx
```

Tests cover recursive pinned resolution, owner credentials, preflight failure,
import ordering, gitlink preservation, no flattened publication, receive-only
updates, collisions, removal/type transitions, actual callback/promisified editor
guards, linked-file UI and the real browser translation loader. Git config/ZIP
parsing runs locally; GitHub and project services are mocked.

Stage-1 baseline review, 2026-12-11:

- The backend command above passed: 295 tests in 20 files.
- Reviewed owner-token dependency reads, initiating-user publication, pinned
  materialization, gitlink preservation, editor guards and `.gitignore` policy.
- Reviewed the relocated `test/frontend/github-submodule-file.test.tsx`, its
  imports, required file props, assertions and frontend test discovery. No
  frontend/UI tests were run, as requested for this stage.
- Production Babel transformation passed for the eight changed frontend source
  files and the relocated test. Node syntax checks passed for 23 changed/new
  JS/MJS files; parsing passed for all three changed locale/bundle JSON files.
  These checks do not replace TypeScript checking or a full application build.
- Diff whitespace checks passed. No image build, live GitHub/service check,
  push or deployment was performed. Unrelated archive work was not included.

Before a separately approved rollout, independently test a disposable repository
with public, private and nested submodules in two browsers. Check owner-token
revocation, a receive-only collaborator, compilation/download/history, forbidden
folder/upload/restore operations, pinned updates, two-way merge races/conflicts,
and A → B → A with unchanged branch-local discussions. Unit/JSDOM checks do not
replace this live GitHub and service verification. This change does not deploy.
