# GitHub Sync and `.gitignore`

The subsequent [file-tree visibility increment](FILE-TREE-VISIBILITY.md) reuses
this matcher to hide and reveal local files. It does not change the Sync rules
below, including publication of already tracked files.

## File rules

- The default archive filter retains root and nested `.gitignore` files, and
  the default editable filename list treats them as text documents. The same
  filter is used for archive size/entity validation and extraction. Ordinary
  ZIP uploads get this behavior too. Explicit administrator overrides of
  `FILE_IGNORE_PATTERN` still apply; other import filters are unchanged.
- `ignore@7.0.5` parses patterns. Directory traversal supplies nested scope and
  precedence; excluded parents cannot be reopened by a nested ignore file.
  Matching is case-sensitive, like a normal Linux Git worktree. Root/nested
  rules, negation, anchored paths, directory rules and escaped names are tested
  against `git check-ignore`. Server-global Git excludes are not consulted.
- Initial export, pending-change detection and publication exclude only **new
  untracked** ignored paths. A path in the comparison Git commit is tracked:
  its edits and intentional deletions still sync even if a rule matches it.
- Ignored local files remain in Overleaf, including during incoming snapshots,
  two-way merges and receive-only Sync. They do not create pending publication
  or empty commits. If incoming tracked content conflicts with ignored local
  content (including a file/directory collision), Sync stops with 409 before
  editing the project. Move or rename the local file before retrying.
- Receiving changes does not mark unpublished local edits/deletions as
  published. The existing temporary-branch merge flow is unchanged: successful
  merge removes the temporary branch; conflict retains it for manual resolution.

## Files omitted by earlier imports

`githubSyncProjectStates.unimportedPaths` records remote paths absent from the
saved local baseline. The first Sync initializes this optional field under the
existing Sync lock, before advancing any baseline. Overview computes the same
policy without writing state. No migration or bulk project rewrite is needed.

Absent omitted paths keep their Git hashes in the outgoing comparison, so they
do not become deletions. An omitted `.gitignore` supplies fallback rules from the
comparison commit. A locally present, edited or intentionally deleted ignore
file takes precedence over that fallback. Once an omitted path appears in the
current or saved local snapshot, it is no longer treated as omitted.

The explicit list is needed because `lastSyncVersion` can include receive-only
work. After initialization, a local deletion remains a deletion even when a
receive-only Sync advances that version without publishing it.

For connections created by older code, absence from both the saved local
baseline and current snapshot is conservatively treated as an import omission.
Old metadata cannot distinguish an actual omission from an unpublished deletion
already recorded in that baseline. This favors keeping the remote file. It
does not undo remote deletions made by older releases.

This does not automatically restore missing files in old projects. Omitted
files/rules remain on GitHub and can be materialized by the normal incoming
snapshot flow. Fresh imports retain `.gitignore` immediately.

## Scope and verification

This change covers ordinary import/export, no-op, publication, receiving and
merging. It does not add crash recovery, submodules, or rewritten-history
reconciliation. The backend now refuses the legacy diverged-history publisher
with 409, matching the existing UI restriction, rather than bypassing file
policy through that path. Existing queue pauses and editor update operations
are reused.

Run from the repository root:

```sh
yarn workspace @overleaf/web test:unit modules/github-sync/test/unit \
  test/unit/src/Uploads/FileTypeManager.test.mjs
```

The tests use real ignore parsing, Git's matcher and ZIP extraction, with mocked
GitHub, persistence and editor operations for Sync. Both CI workflows run them.
Before a separately approved rollout, review the data backup and perform a live
smoke check with ignored local work and a tracked ignored file in a disposable
repository. Do not use an older Sync implementation after rollback: it does not
honor this policy or the omission marker. Deployment is not part of this change.
