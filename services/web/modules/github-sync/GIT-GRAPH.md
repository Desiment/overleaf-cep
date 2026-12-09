# Read-only GitHub graph

The independent-branch selector has a **Git graph** button. It opens a wide
dialog with a lazily loaded, ready-made Web Git Graph component. The component
owns lane layout, SVG drawing, search, branch filters and commit selection; this
module supplies data and a React wrapper, not another renderer.

## Library choice

`@web-git-graph/web` and its protocol package are pinned to **1.0.7** (MIT).
They have no React runtime dependency and work with the existing React 18.3.1.
The library's internal controls are English; the host dialog has English and
Russian translations. Avatars are disabled, so viewing does not request
Gravatar images. No external graph service or iframe is used.

The initially proposed `@tomplum/react-git-log@2.5.0` was rejected after a render
probe. Despite its declared React >=18 support, its published bundle embeds the
React 19 JSX runtime (`react.transitional.element`), and React 18.3.1 rejects its
elements. No React upgrade, patched renderer or fork was introduced.

## Access and read-only boundary

- Both graph routes require login and the existing project read authorization:
  `GET /project/:project_id/github-sync/graph` and
  `GET /project/:project_id/github-sync/graph/commit/:sha`.
- Requests use **the viewing user's own server-side GitHub token**. The owner's
  branch-import grant is not used. Users without their own GitHub connection can
  still use the ordinary branch selector and archives, but must connect an
  account with repository read access to view the graph.
- The repository comes from the project's Sync state, resolved by stable ID for
  grouped projects. The client cannot choose an arbitrary repository for these
  endpoints. Responses contain no token and use `Cache-Control: no-store`.
- Viewing, searching, filtering and refreshing do not import, switch branches,
  run Sync, pause editing, update Sync state, or make GitHub writes.
- A graph branch filter filters the downloaded snapshot only. It is not the
  Overleaf branch selector. The **Show Sync base** action clears that view filter
  and highlights the real comparison commit, if it is in the snapshot.
- Unpublished Overleaf edits and discussions are described separately, not
  inserted into the graph as fictitious commits or refs.

## Deliberate first-version limits

- At most ten branch heads, always including the current Overleaf branch, and
  the first 100 GitHub history entries per head. Requests have concurrency three.
  Branch discovery uses a single bounded page, not an unbounded repository crawl.
- Commits are deduplicated and ordered child-before-parent before handing them
  to the library. Unknown boundary parent IDs are retained, not turned into
  artificial root commits. The dialog labels a partial snapshot explicitly;
  there is no misleading load-more control.
- Branches only, no Git tags. A comparison commit outside the snapshot remains
  linked to GitHub but cannot be highlighted in the graph.
- The library's commit details use a separate read-only request for metadata and
  up to 100 changed-file summaries. Truncation is labelled. No file patch is sent
  to the client, and compare/diff providers are not installed; use the commit's
  GitHub link for file diffs. No clone, local Git checkout or database migration.
- The modal opts into Shadow DOM traversal for its focus trap. Other modals keep
  their existing default focus behavior.

## Verification

Focused tests cover merge parent preservation, topological ordering despite
commit-date skew, bounded history, viewer identity, route authorization, metadata
mapping, lazy loading, filtering, Sync-base selection, and no frontend POSTs.
The rendering test uses the real library in JSDOM, including its merge row and
SVG edges, not a stub graph.

Final focused checks (2026-12-09): **80 backend tests** passed (GitHub Sync
module plus UpdateMerger), and **48 frontend/UI tests** passed (module tests,
editor comments, ShareJS reconnect transforms and eight one-off UI smoke checks).
The frontend run still logs JSDOM's missing `Range.getClientRects` during editor
layout; it is not evidence that browser layout works. TypeScript reports **166
diagnostics**, none in `modules/github-sync` or the changed shared `ol-modal.tsx`;
the repository-wide type check is not clean. Syntax, locale JSON and diff checks
passed.

A focused Webpack build uses the project's loaders/resolver and produces a
separate renderer chunk (minification disabled, entry-size warnings only).
It does not replace a full production build or live
GitHub/browser QA. Before deployment, verify real merge histories, scrolling,
keyboard focus inside the Shadow DOM, theme switching and both user access modes
in a browser. No deployment is part of this feature.
