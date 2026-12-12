# Configurable builds: execution foundation

This is the first local increment for the configurable-build requirements in
`REQUIREMENTS_SIMPLIFIED.md`. It is an **internal execution API**, not an enabled
feature. Neither the compile HTTP schema nor the web UI invokes it yet. The
existing Compile route still uses its existing workspace and runner.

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
accepted-history-version selection belong to the future caller, before execution.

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
pair the correct PDF and SyncTeX; this increment does not validate archive content.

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

1. Connect the accepted full history/docupdater snapshot and blob resolution.
   Do not use the explicitly insecure ResourceWriter incremental resource list
   as a source manifest. Wire compile locking, concurrency, metrics and Stop.
2. Add shared scenario/settings persistence with editor-only modification,
   per-user project selection and the Compile context menu.
3. Connect the usual output cache and PDF/log UI, including latexmk log files,
   missing-SyncTeX warning and source↔PDF path mapping. `/compile` is an explicit
   mapping anchor, not yet a completed navigation integration.
4. Verify a build image supplies shell, `make`, `just` and the required LaTeX
   tools, and supports this runner without relying on its old entrypoint.
5. Add real-container tests for isolation, limits, cancellation, permissions,
   artifact delivery and TeX/SyncTeX behavior. Current Docker tests use mocks;
   they validate requested options and lifecycle, not kernel isolation.

No requirements checkbox is marked complete by this foundation alone. No build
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
  test/unit/js/OutputFileFinder.test.js test/unit/js/SynctexOutputParser.test.js
```

Local verification on 2026-12-12: **238 tests passed in 12 files**, including
42 new tests in three files. CLSI `types:check`, nine JS/MJS syntax checks and
`git diff --check` passed. The initial new test run failed because the
implementation modules did not exist.

The broader unit run is not green: five unchanged ConversionController tests
fail, also when run alone with its filesystem and conversion dependencies mocked.
ContentCacheManager's suite attempts to use a hard-coded `/overleaf` directory
and fails with EACCES; it is not rerun without permission or a separate fixture
portability fix. These unrelated tests are not changed in this increment.
