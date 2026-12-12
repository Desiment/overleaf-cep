# Gitignore file-tree visibility

Implemented locally after the Git Bridge restriction. This increment changes
presentation, not storage, compilation, authorization or Sync publication.

## Shared rules, current local sources

The matcher now lives in `app/src/Features/Project/GitIgnore.mjs`; the existing
GitHub Sync module path re-exports that same function. The `ignore` library still
parses patterns. Case sensitivity, root/nested scopes, negation, escaped patterns
and excluded-parent behavior are unchanged. The matcher also accepts a directory
flag so an empty directory can match a trailing-slash rule.

`FileTreeVisibility.mjs` walks the current branch's complete local tree and reads
only `.gitignore` sources. Text documents come from document-updater's current
accepted version, not an old history or GitHub snapshot. Binary/linked rule
files come from their existing local history blob hashes; no GitHub credentials
are needed. Root and nested `.gitignore` files are always hidden by default.
Other matching files and folders are hidden, including matching Git-tracked
files. This last point is **only a presentation rule**: tracked-file Sync keeps
its existing policy.

`GET /project/:Project_id/file-tree/visibility` validates the project ID, uses
the existing project-read ACL (including read-only and link-sharing access),
and returns `{ hiddenEntityIds: [...] }` with `Cache-Control: no-store`. It does
not invoke Sync, flush history, replace the tree or persist filter state. It is
a core editor route and does not depend on the optional GitHub Sync enable flag.

## Rendering and reveal

The visibility provider wraps the file-tree selection and action providers.
`FileTreeFolderList` filters rendered rows; the shared `FileTreeData` remains
complete. Compilation, downloads, file opening outside the tree, and other
consumers still see the full project. Hidden files retain their original rights,
including dependency read-only restrictions. No agent integration is added.

The toolbar offers **Show hidden files / Hide ignored files**, including for
read-only users. Reveal is local to this mounted tree and resets for another
branch/project; it is not a shared project setting. Non-matching dotfiles are
not hidden merely because their names begin with a dot.

Hidden entities are excluded from effective selection and Shift ranges, so
individual hidden items are not silently included in rename/delete/drag actions.
Ctrl/Command selection starts from the visible subset; Shift-click without a
visible selection selects only the clicked item, not an unanchored range.
Explicit operations on a visible parent folder still operate on that folder's
complete contents under the existing rules. The filter does not close or rewrite
the editor document. Folder sorting now uses a copied list rather than sorting
the shared tree's folder array in place.

The initial rule-file IDs are hidden while the full policy loads. Refresh runs:

- when the tree changes (creation, rename, move, deletion or replacement);
- after a local `.gitignore` save is acknowledged, with a 250 ms debounce;
- when the window regains focus;
- every 15 seconds after the previous request completes, to pick up saved rules
  changed by another collaborator, even when that rule document is not open.

Requests within one tree generation are serialized. Changing branch/tree,
entering the historical-tree view or unmounting cancels the old request and
discards late results. Trees without `.gitignore` make no visibility requests.
This is eventual UI refresh, not an atomic snapshot of concurrent edits.

If rules cannot be read, all rows are shown with a warning and automatic retry.
Historical snapshot trees are deliberately unfiltered rather than applying
current live rules to historical contents.

## Verification

Local verification on 2026-12-12:

- **624 backend tests passed in 34 files**, including the existing Gitignore
  comparison against Git, Sync, lifecycle, Git Bridge and editor regressions.
- **45 frontend tests passed in 6 suites**, including 13 visibility tests plus
  unlink, Global Sync, branch selector, history acceptance and navigation.
- **9 JS/MJS syntax checks**, **7 TSX Babel transformations**, **3 JSON parses**
  and `git diff --check` passed.
- The full web TypeScript check reports **166 diagnostics, none in changed
  files**. It is not a green full-project type check.

Focused backend tests, from the repository root:

```sh
TMPDIR=/tmp/opencode yarn workspace @overleaf/web test:unit \
  test/unit/src/Project/FileTreeVisibility.test.mjs \
  test/unit/src/Editor/FileTreeVisibilityRoute.test.mjs \
  test/unit/src/Editor/EditorHttpController.test.mjs \
  modules/github-sync/test/unit/GitIgnore.test.mjs
```

Focused frontend tests, from `services/web`:

```sh
NODE_ENV=test TZ=GMT TMPDIR=/tmp/opencode yarn mocha \
  --timeout 10000 --exit --require test/frontend/bootstrap.js \
  test/frontend/features/file-tree/file-tree-visibility.test.tsx
```

Frontend tests exercise the real visibility provider, list filtering, selection
and toggle with mocked network/editor context and lightweight leaf components.
They do not replace browser integration tests. Before release, independently
check toolbar layout, keyboard/range selection, drag/drop, an already-open hidden
document, read-only reveal, collaborator rule edits, linked/binary rule files,
compilation and tracked-file Sync. No live browser, build, GitHub mutation, push
or deployment was performed for this increment.
