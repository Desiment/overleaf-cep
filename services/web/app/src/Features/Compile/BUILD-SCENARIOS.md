# Shared build scenarios (local, gated)

This increment adds persistence and editor UI to the isolated executor described
in [SNAPSHOT-BUILDS.md](../../../../../clsi/SNAPSHOT-BUILDS.md). It is not deployed.
`ENABLE_SNAPSHOT_BUILDS=true` is required in both web and CLSI; CLSI must also use
sandboxed compiles. With the web gate disabled, the new controls are absent and
the browser's ordinary compile request is unchanged.

## User workflow

- Right-click Compile, or choose **Build scenarios** in its existing dropdown.
  Both open a selection/editing dialog, without compiling or Sync.
- The initial selection is standard `latexmk`. Logged-in readers can select a
  saved scenario; only editors can modify shared definitions. Protected branches
  do not permit definition changes, including by their owner. A failed protection
  lookup cannot grant editing. Anonymous builds use the standard scenario and
  cannot persist a personal selection.
- Definitions have a unique ID and name, optional shell script, `outputdir` and
  `auxdir`. Standard `latexmk` cannot be removed or supplied with a custom script;
  its name and directory settings can be edited. Custom scripts are required for
  other scenarios. The dialog explains the three literal arguments and fixed
  artifact delivery names. It is not a terminal or filesystem workspace.
- Saving definitions and selecting a scenario are separate actions. Editing does
  not select or execute the new script. Selection is disabled while definitions
  have unsaved edits. Removing a custom definition requires confirmation, then Save.
- The next compile resolves the user's current selection on the server. If another
  editor removed it, compilation fails rather than silently running a different
  scenario. Reopen the dialog and choose another. Existing auto-compile behavior
  is retained; changing settings or selection does not itself trigger auto-compile.
- A version conflict preserves the local draft. The user can copy those edits and
  explicitly reload the saved settings; stale data cannot overwrite another editor.
  Close discards unsaved local edits. English and Russian strings are supplied.

## Persistence and lifecycle

`Project.buildSettings = { version, scenarios }` and `Project.buildSelections`
(user ObjectId → scenario ID) live on the logical project's root authority.
Branches resolve that root rather than keeping independent stale definitions.
The preference is personal within that logical project, including its branches.
Neither setting belongs to Git history, source files, or GitHub Sync state.

Settings updates use optimistic version comparison plus an atomic Mongo filter.
Definition and selection writes acquire the same `githubGroupLifecycle` lock as
unlink/branch removal when linked, resolving current root authority inside it.
Standalone projects use a project-local settings lock. This prevents a concurrent
root transfer from copying an older settings snapshot over an accepted change.

Both fields participate in existing shared-authority transfer and deletion
snapshots: root promotion, unlink retaining a child, and whole-group restoration
retain them without replacing branch content/history. Ordinary project copies
inherit definitions but not other users' choices. No bulk migration is needed;
absent settings mean version zero and the built-in standard scenario.

Limits: 32 scenarios, 80 characters per name, 64 KiB of UTF-8 per custom script,
1 MiB for the definition list, and normalized relative directories (or `.`).
Directory search settings must match root `latexmkrc` when it is present.

## HTTP and compile integration

All routes use normal project authorization, pause checks and application CSRF
protection. The new settings routes enforce their schemas even during the legacy
request-validation logging rollout.

| Route | Authorization | Purpose |
| --- | --- | --- |
| `GET /project/:Project_id/build-scenarios` | Project read | Definitions, version, own selection, UI permissions |
| `PUT /project/:Project_id/build-scenarios` | Project content write and branch write policy | Replace versioned definitions |
| `POST /project/:Project_id/build-scenarios/selection` | Login and project read | Store only the session user's selection |

GET never exposes the complete preference map. Request bodies cannot select
another user's identity or another project's settings. Disabled gates return 404;
stale versions, removed selections and changed root authority fail with 409.

The gated browser adds only `useBuildScenario: true` to the normal compile body.
It does **not** send script source or arbitrary build settings. CompileManager
resolves the stored scenario before dropping user identity on installations with
shared compile slots. The selected file remains `rootResourcePath`; configuration
`rootFile` is resolved separately from the branch's configured main document.
Compilation does not fall back to legacy execution if scenario resolution fails.

Draft, PNG optimization, legacy check/checkpoint and workspace-cache options are
removed for this new path. Its draft menu is hidden. Existing compiler/image,
administrative limits, full-history preparation, Stop and output-cache integration
remain in effect. Requests without scenario intent still use the legacy path.

## Verification and remaining work

Unit coverage includes default/no-write reads, shared root resolution, personal
selection isolation, lifecycle locking, stale updates, removed selections,
definition validation, reader/protected-branch denial, compile intent and no
fallback. Lifecycle/copy regressions check setting preservation. DOM tests cover
right-click, disabled rollout, reader selection, script editing, conflicts,
explicit removal, and the compiler's gated request flag.

Scenario increment verified locally on 2026-12-12 (later result/navigation checks
are recorded in [SNAPSHOT-SYNCTEX.md](../../../../../clsi/SNAPSHOT-SYNCTEX.md)):

- 411 backend tests passed across 29 files (GitHub Sync, project authority/copy,
  scenario settings/controllers, CompileManager and ClsiManager).
- Three focused CompileController scenario/warning tests passed. The full pair
  of HTTP controller suites has 85 passing tests and six pre-existing
  parameter-validation failures; the new 404/409 response regressions pass.
- Nine browser DOM/request-construction tests passed. The harness still emits a
  `TimeoutNaNWarning`; this is not a real-browser or detached-window test.
- Frontend type checking reports 166 diagnostics, none in the new scenario UI,
  compile-button, compiler request or button-props changes. The overall check is
  not green. Backend type checking is blocked by a pre-existing parse error in
  `test/unit/src/LinkedFiles/LinkedFilesController.test.mjs:509`.
- A separate ProjectController unit run timed out at 120 seconds without test
  results. It is not counted as passed or diagnosed as a baseline failure.
- All 16 changed/new JavaScript modules pass syntax checks. Locale JSON and
  English/Russian scenario key parity, Pug compilation and gate-boolean
  rendering, and `git diff --check` also pass.

The HTTP error tests must import BuildScenarioError after the test bootstrap's
module reset, just as their controllers do. A top-level test import retains an
older constructor and incorrectly fails the production `instanceof` check.

No live Mongo/Redis, GitHub or Docker service is used by these tests. Before rollout,
verify real concurrent editors and lifecycle operations, browser/detached-PDF
behavior, request limits, image tools and container isolation. Warning presentation
and build-specific SyncTeX path mapping are now implemented locally; see
[SNAPSHOT-SYNCTEX.md](../../../../../clsi/SNAPSHOT-SYNCTEX.md). Real TeX/SyncTeX,
Docker and detached-window QA remain unfinished; ambiguous custom relative paths
are reported rather than guessed.
The existing gate stays disabled by default; no deployment or example teaching
repository was changed.
