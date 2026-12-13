# Configurable builds: execution and backend integration

These are the first four local increments for the configurable-build requirements
in `REQUIREMENTS_SIMPLIFIED.md`: isolated execution, gated backend integration,
shared scenario settings/UI, and [warning/log presentation with build-specific
SyncTeX mapping](../web/app/src/Features/Compile/BUILD-SCENARIOS.md).
The gated web editor resolves the selected persisted scenario and invokes the CLSI
runner. Requests without `compile.options.build` retain the legacy CLSI path.
The new mode is disabled by default and has not been deployed.

## Backend request contract

Both web and CLSI require `ENABLE_SNAPSHOT_BUILDS=true`; CLSI additionally requires
`SANDBOXED_COMPILES=true`. These gates do not select a scenario or enable Docker.
An internal caller selects the new mode with:

```json
{
  "compile": {
    "options": {
      "build": { "rootFile": "main.tex", "outputdir": "pdf", "auxdir": "aux" },
      "syncType": "history-full",
      "historyId": "42",
      "compiler": "pdflatex",
      "timeout": 60,
      "compileGroup": "standard"
    },
    "rootResourcePath": "main.tex",
    "baseHistoryVersion": 0,
    "rawSnapshot": { "files": { "main.tex": { "content": "..." } } },
    "rawChangeOperations": [],
    "globalBlobs": []
  }
}
```

`build: {}` selects standard latexmk. An optional `build.script` selects a custom
shell script. Only `script`, `rootFile`, `outputdir` and `auxdir` are accepted in
`build`; image, compiler, group and timeout remain ordinary compile options.
The selected file is `rootResourcePath`. HTTP timeout is in seconds and is parsed
into milliseconds as on the legacy route. Only `-file-line-error` is supported
in the optional compiler flags list. Draft, PNG conversion, checkpointing,
legacy check modes, mixed resource lists and CLSI-cache requests are rejected.

`SnapshotResourceLoader` reconstructs the complete snapshot with editor-core and
applies all supplied history operations. It loads text, range metadata and binary
dependencies only from the configured filestore, verifies Git blob hashes and
rejects redirects. Empty blobs do not require a lookup. Missing blobs fail the
build; no partial manifest, mutable workspace, GitHub fetch or incremental-history
cache is substituted. `.gitignore` does not filter the snapshot. Tracked deletions
are omitted from compilation text, as on the legacy history path.

Each downloaded or materialized file is limited by `maxUploadSize`. Downloaded
bytes and materialized bytes each have an aggregate limit of six times that value.
The normal HTTP request-body bound still applies. The loader processes files
sequentially and drains outstanding text/range reads before releasing the job.

Web `ClsiManager` flushes accepted edits and obtains a full history snapshot for
every selected build, regardless of the previous incremental baseline. Failure
does not fall back to legacy resource preparation. A selected script is not sent
to the shadow backend. Its returned version does not advance the legacy workspace
baseline, and its result is not published to the separate CLSI workspace cache.

`SnapshotCompileManager` runs under the existing project/user lock and concurrency
policy. Stop cancels resource reads or execution and waits for lock release.
Pending cache writes drain before release; Stop or timeout during that wait wins
over a successful process status. An active snapshot job also prevents replacement
after a lock expiry. The total deadline is process timeout plus the existing
two-minute loading grace; the runner separately enforces process timeout.

Validated artifacts are copied through the ordinary `OutputCacheManager` before
snapshot disposal. Returned file records do not expose private host paths. Snapshot
log archival reads the durable output cache; legacy archival still reads its old
source so private strace files remain archived without becoming public outputs.
Per-user retention uses the persistent output directory identity. Failure,
termination and timeout are not reclassified as success merely because a PDF exists.
Warnings and a `snapshotBuild` marker are forwarded through the web response.
The browser shows navigation warnings beside the displayed PDF and in the normal
log panel. Snapshot stdout/stderr are included as plain text in the raw log viewer,
bounded to 1 MiB per stream; full collected files remain downloadable.

## Internal contract

`SnapshotBuildRunner.runSnapshotBuild(request, consume)` accepts:

- `resources`: a **complete authoritative snapshot**, with unique normalized
  relative `path` values and resolved `content` strings or Buffers. This must
  include accepted unpublished edits and the already materialized pinned
  dependencies. No GitHub reads, URL downloads or Sync occur in this runner.
- `selectedFile`, and `configuration` containing `compiler`, `rootFile`,
  `outputdir`, `auxdir`. Defaults are `pdflatex`, the selected file, `.` and `.`.
  Only these four configuration fields are serialized for scripts. Never pass
  a database Project object or credentials as build configuration.
- Optional `script` (POSIX shell, at most 64 KiB); its absence selects latexmk.
- The existing administrative `image`, `compileGroup`, and timeout in
  milliseconds (default 60000, maximum 600000), plus an optional AbortSignal.

Every call writes fresh copies under `compilesDir/snapshot-<random>/source`.
There is no `.gitignore` filter, hard-link sharing, incremental resource reuse,
or copy from an earlier compilation directory. It never writes to Overleaf
documents or publishes build artifacts to GitHub. Resource download limits and
accepted-history-version selection are enforced by the backend adapter above.

The container sees only:

| Container path | Contents | Access |
| --- | --- | --- |
| `/compile` | This build's source snapshot; initial working directory | read/write |
| `/output` | Initially empty delivery directory | read/write |
| `/runner` | Server-created script file, outside the project tree | read-only |

The private parent and the host-side `results` directory are not mounted.
CLSI and the non-root image user must have compatible shared-group ownership,
as for existing sandboxed compiles. Writable directories use mode 0770 and
source files use 0660; helper scripts in project contents are not automatically
made executable. They can be invoked with `sh` or another installed interpreter.

Custom execution uses this argv, with no interpolation or placeholder replacement:

```text
/bin/sh /runner/build.sh <selectedFile> <configuration-JSON> /output
```

Thus `$1`, `$2`, `$3` are exactly the three specified arguments. The script must
deliver `output.pdf` and, if available, its matching `output.synctex.gz` to `$3`.
Overleaf does not choose another PDF in that directory. The script is trusted to
pair the correct PDF and SyncTeX. Header/path validation is described below;
Overleaf cannot prove that a supplied archive describes the supplied PDF.

Standard execution starts latexmk at `/compile`, with `-jobname=output` and
`-synctex=1`, without `-cd`. If the snapshot contains root `latexmkrc` or
`.latexmkrc`, no `-outdir` or `-auxdir` is added. Otherwise the validated relative
directory settings are passed as separate argv entries. Latexmk loads its root
configuration normally. The standard collector reads `outputdir/output.pdf`,
then searches for `output.synctex.gz` in `outputdir` and `auxdir`, in that order.
It refuses an output PDF path already present in the input manifest rather than
reporting an input artifact as newly compiled. Choose another output directory
for such a project. No R/Markdown preprocessing is implemented in this new path.

## Isolation, limits and process lifecycle

Snapshot builds require `SANDBOXED_COMPILES=true`. There is no local-command
fallback. Both standard and custom builds use `DockerOptions.getContainerOptions`
and the existing compile-group resource overrides, image allowlist/registry
mapping, runtime and security profiles. Snapshot mode accepts only documented
resource override keys in `BuildSandbox.js`; other overrides fail closed rather
than weakening isolation. A positive memory limit and non-root image user are
required. The admin-supplied image and profiles remain trusted configuration.

Real-container QA found that the bundled seccomp profile must allow `setpgid`
for Docker's init process. This process-group syscall is now allowed; network
and namespace-administration syscalls remain denied. No capabilities or network
access are added, and custom administrator profiles are not rewritten.

Each build creates a new container. Network access is disabled both via
`NetworkDisabled` and `NetworkMode: none`; capabilities are dropped and
`no-new-privileges` is set. Its root filesystem is read-only, with a bounded
temporary `/tmp`. It does not inherit the server process environment. Only
the image-specific PATH, HOME, CLSI and explicitly listed TeX search/settings
variables are supplied from CLSI configuration. Images must not contain secrets;
image tool availability and UID/GID compatibility require deployment QA.

There is one shared policy correction affecting **legacy Docker compiles too**:
the previous purported "1 Gb" limit was `1024 ** 4` at the obsolete top-level
`Memory` field. The shared default is now `HostConfig.Memory = 1024 ** 3` (1 GiB).
Existing `HostConfig.Memory` group overrides still take precedence. Audit live
memory requirements before release; large ordinary compiles may need an explicit
larger limit. The legacy `Readonly` branch now initializes `Volumes` before use.

Any nonzero process exit fails the build, including codes other than 1. Success
also requires a nonempty explicit PDF. Missing SyncTeX returns `synctex-missing`
without failing the PDF. An AbortSignal or wall-clock timeout terminates the
container through forced removal, including child processes. stdout and stderr
are retained (each capped at 2 MiB), even for nonzero exits. Container creation
and initial attachment are Docker control-plane operations; the execution timer
starts after attachment, before starting the process.

An optional `output.log` is retained even after a failed process. Standard builds
search `auxdir`, then `outputdir`; custom scripts can deliver it beside the PDF.
An unusable optional log produces `build-log-unavailable`, not a PDF failure.

Results are read only after container removal. The collector refuses symlink
parents, symlink files, hard-linked files and special files. It enforces the
existing `maxUploadSize` per result file, copies only explicit artifacts to the
unmounted results directory, and returns their canonical names and host paths.
No arbitrary recursive output discovery is used.

`consume` receives status, logs, artifacts, warnings, exit code/error and the
stable container source root `/compile`. It must copy results to the normal
output cache before returning. The snapshot is removed afterward, including
on cache failure. If Docker cannot confirm container removal, no result is
consumed and the snapshot is retained; safe orphan cleanup remains follow-up
work. This API has no durable job-resumption guarantee.

## What remains before enabling the feature

1. Validate source↔PDF navigation with real TeX/SyncTeX and browser sessions,
   including detached windows, renamed sources, nested outputs and custom cwd
   changes. Mapping is implemented locally but CLI execution is mocked in tests.
2. Verify a build image supplies shell, `make`, `just` and the required LaTeX
   tools, and supports this runner without relying on its old entrypoint.
3. Add real-container tests for isolation, limits, cancellation, permissions,
   artifact delivery and TeX/SyncTeX behavior. Current Docker tests use mocks;
   they validate requested options and lifecycle, not kernel isolation.

Scenario persistence/selection and successful-PDF/missing-SyncTeX warning behavior
are marked locally complete; full build delivery/navigation and isolation QA remain partial. No build
image, infrastructure, production configuration or example teaching repo was
changed. No Docker daemon was invoked by the new unit tests.

## Local verification

Focused regression command (from the repository root):

```sh
TMPDIR=/tmp/opencode yarn workspace @overleaf/clsi test:unit \
  test/unit/js/BuildPlan.test.js test/unit/js/BuildSnapshot.test.js \
  test/unit/js/BuildSandbox.test.js test/unit/js/DockerRunner.test.js \
  test/unit/js/LatexRunner.test.js test/unit/js/CompileManager.test.js \
  test/unit/js/CompileController.test.js test/unit/js/RequestParser.test.js \
  test/unit/js/Schemas.test.js test/unit/js/HistoryResourceWriter.test.js \
  test/unit/js/OutputFileFinder.test.js test/unit/js/SynctexOutputParser.test.js \
  test/unit/js/SnapshotResourceLoader.test.js test/unit/js/SnapshotBuildRequest.test.js \
  test/unit/js/SnapshotCompileManager.test.js test/unit/js/SnapshotPipeline.test.js \
  test/unit/js/SnapshotSynctex.test.js
```

Backend integration verification on 2026-12-12: **275 tests passed in 16 files**
(foundation baseline: 238 tests in 12 files). CLSI `types:check`, syntax checks
for all 27 changed JS/MJS/CJS files and `git diff --check` passed.
The pipeline tests use real temporary files and the
real snapshot/runner/output cache, with mocked Docker and filestore. They verify
post-disposal PDF/log retrieval, delayed archival and failed-process log delivery.
The initial loader test run failed before its implementation existed.

The three web Compile unit suites report **189 passed, six failed**. The six
failures concern existing parameter-validation expectations in CompileController;
all six also reproduce with the committed HEAD controller loaded instead of the
modified source. New full-history/gate/no-fallback/no-shadow/baseline/warning tests
pass. These unrelated validation failures are not changed here.
Web `type-check:backend` is blocked by TS1128 at line 509 of
`test/unit/src/LinkedFiles/LinkedFilesController.test.mjs`; that file's Git blob
matches HEAD exactly. It is not modified as part of this build integration.

The subsequent result/navigation increment passes **291 CLSI tests in 17 files**,
including `SnapshotSynctex.test.js`, and CLSI `types:check`. Its web and browser
results and release limitations are recorded in [SNAPSHOT-SYNCTEX.md](SNAPSHOT-SYNCTEX.md).

The broader unit run is not green: five unchanged ConversionController tests
fail, also when run alone with its filesystem and conversion dependencies mocked.
ContentCacheManager's suite attempts to use a hard-coded `/overleaf` directory
and fails with EACCES; it is not rerun without permission or a separate fixture
portability fix. These unrelated tests are not changed in this increment.
