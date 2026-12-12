# Isolated VPS QA

This stack uses synthetic accounts and explicitly approved test repositories.
It is not production deployment.
It binds only `127.0.0.1:8088`; MongoDB, Redis and browser control have no
published ports. Do not mount existing data, credentials or application configs.
The app's Docker socket grants host-level control: use a dedicated QA machine.
The browser has no socket or host-home mount and runs as UID 1000 with Chromium's
sandbox explicitly enabled. Its pinned upstream seccomp profile permits user
namespaces. Adjustments: clone3 returns ENOSYS for glibc fallback, and chroot is
allowed for Chromium's own user namespace without granting host capabilities.

On the authorized QA host, with Docker/Compose and Python 3 installed:

MongoDB 8 requires a compatible host kernel. Linux 6.19 through 7.0.13 is
affected by [SERVER-121912](https://jira.mongodb.org/browse/SERVER-121912).
Ubuntu's `uname -r` is not the upstream version: check `/proc/version_signature`.
Do not bypass MongoDB's startup guard. A kernel update and reboot require approval
when they can interrupt existing host services.

```sh
# From a clean checkout of the reviewed feature commit:
cp server-ce/.dockerignore .dockerignore
sudo docker build -f server-ce/Dockerfile -t overleaf-qa:<commit> .
sudo docker build -f deploy/qa/Dockerfile.tex -t overleaf-qa-tex:2025.5 deploy/qa
python3 deploy/qa/prepare.py /absolute/new/qa-data overleaf-qa:<commit>
sudo chown 1000:1000 /absolute/new/qa-data/artifacts
sudo chown 1000:1000 /absolute/new/qa-data/accounts.json
sudo docker compose -f deploy/qa/compose.yaml config --quiet
sudo docker compose -f deploy/qa/compose.yaml build browser
sudo docker compose -f deploy/qa/compose.yaml up -d --wait web
sudo docker compose -f deploy/qa/compose.yaml exec -T -w /overleaf/services/web web \
  /sbin/setuser www-data node /qa/create-accounts.mjs < /absolute/new/qa-data/accounts.json
sudo docker compose -f deploy/qa/compose.yaml run --rm browser
sudo docker compose -f deploy/qa/compose.yaml exec -T -w /overleaf/services/clsi \
  -e QA_SERVER_SENTINEL=must-not-reach-build web \
  /sbin/setuser www-data node /qa/snapshot-smoke.mjs
sudo docker compose -f deploy/qa/compose.yaml run --rm browser node /qa/scripts/browser-builds.mjs
```

Use the generated `.env` only on the QA host; never commit or print its secrets.
Also keep `accounts.json` private and set its owner to browser UID 1000. Account
creation is a one-time bootstrap: do not recreate or reset existing accounts.
The preparation step refuses existing state. Do not run `down -v`, prune, host
upgrades, firewall changes or unrelated service restarts as part of this test.
Keep the host's existing relay script and services outside this workspace.

## Manual GitHub Sync smoke check

For browser access from your computer, keep this tunnel open:

```sh
ssh -N -L 8088:127.0.0.1:8088 vps-plain
```

Create a dedicated GitHub OAuth App with homepage `http://localhost:8088` and
callback `http://localhost:8088/user/github-sync/oauth2/callback`. The callback
is opened by your browser through the tunnel; no public ingress is required.
In the QA host's private `deploy/qa/.env`, set `QA_SITE_URL=http://localhost:8088`,
`GITHUB_SYNC_ENABLED=true`, `GITHUB_SYNC_CLIENT_ID` and `GITHUB_SYNC_CLIENT_SECRET`.
Keep that file mode 0600. Recreate only the QA app:

```sh
sudo docker compose -f deploy/qa/compose.yaml config --quiet
sudo docker compose -f deploy/qa/compose.yaml up -d --no-deps --wait web
```

Open `http://localhost:8088/login`, sign in with the QA account and connect GitHub
from account settings. Do not mix localhost and 127.0.0.1 during OAuth. Automated
browser tests still use the internal `overleaf.test` alias.

Check the main workflows on an explicitly agreed repository: import the current
GitHub state, inspect branches/files and compile, publish reviewed local updates,
then run Sync/Global Sync and check an edit published back from Overleaf. Review
branch deletions and rewritten history before publishing; do not use a mirror
push. Broad workflow smoke checks are the current QA scope, not an exhaustive
browser or adversarial test matrix. Do not trace real GitHub authorization or
publish artifacts containing credentials or repository contents.

After the owner connects GitHub, the opt-in browser helpers exercise the import
dialog, branch navigation and a course `just build` scenario:

```sh
sudo docker compose -f deploy/qa/compose.yaml run --rm --no-deps -T \
  -e QA_GITHUB_REPO=owner/agreed-repository -e QA_GITHUB_BRANCH=main \
  browser node /qa/scripts/browser-github-import.mjs
sudo docker compose -f deploy/qa/compose.yaml run --rm --no-deps -T \
  -e QA_GITHUB_REPO=owner/agreed-repository \
  -e QA_GITHUB_BRANCHES=week-08,week-09 \
  -e QA_COURSE_SOURCE=src/seminars/seminar-01.tex \
  browser node /qa/scripts/browser-github-course.mjs
```

These commands import into QA and save a shared scenario there; they never push
to GitHub. On a subsequent run with recorded branch IDs, add
`-e QA_TEX_IMAGE=overleaf-qa-tex:2025.5` to select the advertised image through the
project settings API. Existing projects retain their saved image when the server
default changes. The second helper is specific to the teaching template's `justfile`
and `project/build` output layout, not a generic product requirement. The import
helper refuses to repeat an import recorded in private `github-import.json`.
If import fails after project creation, inspect the project list before retrying:
an unlinked partial import may remain. Do not delete it automatically.

The browser smoke test checks page rendering and enabled Chromium sandboxes. The
build UI test covers login, project creation, right-click scenario settings,
snapshot compilation and PDF rendering. The direct CLSI smoke test exercises real
Docker/TeX, literal argv, installed tools, network namespace/resource settings,
standard/custom/nested outputs, forward/reverse SyncTeX after snapshot disposal,
failure, missing SyncTeX, timeout and Stop. These are bounded functional checks,
not an adversarial security audit. The broader matrix in
`services/clsi/SNAPSHOT-SYNCTEX.md` describes additional coverage, not a required
gate for the current trusted-user smoke check.
Record exact app and image revisions with results. Keep artifacts private: traces
can include cookies and test-account credentials. Do not publish raw traces.

## Verified workflow results (2026-12-12)

- Real Docker matrix: standard latexmk, nested output/config, literal custom
  arguments and tools, changed working directory, PDF without SyncTeX, nonzero
  exit, timeout and Stop. Forward/reverse SyncTeX worked after snapshot disposal.
- Basic browser smoke: login, project creation, scenario dialog, snapshot compile
  and rendered PDF.
- Approved course repository: imported `main` and pinned submodules; navigated
  `week-08` and `week-09` using their existing project IDs. After the separately
  approved course push, Global Sync discovered 15 branches. Sampled execution
  updated `week-08`, required separate history acceptance for `week-09`, and
  imported the new `week-10`. No unpublished Overleaf edits existed in those
  two existing branches before Sync; their GitHub heads were unchanged by Sync.
- Course `src/seminars/seminar-01.tex` compiled through the shared
  `Course just build (no solutions)` scenario and rendered in the browser with
  `overleaf-qa-tex:2025.5`. The follow-up successful run used app
  `overleaf-qa:bfda7d34f5-synctex-bookkeeping` and also verified translated
  scenario labels, reuse of recorded branch project IDs, and both SyncTeX
  directions through the web API. It delivered PDF and SyncTeX without warnings.
  Reverse lookup returned the seminar source rather than a system PGF library.
- Import fixes: shared history metadata now accepts pinned GitHub submodules
  (`c73a58eae1`), and the upload filter preserves `.latexmkrc.*` (`6f273b41f3`).
  Browser translation extraction is fixed in `3292b9ed91`.
  Focused local verification: 48 schema tests, editor-core types, 71 web tests,
  QA script syntax and clean whitespace checks.

The TeX image includes CMU fonts, Cyrillic/science packages, extra fonts (including
`esvect`), generic packages (including `advice`, pulled in by `texlive-extra-utils`),
and Memoize's Perl dependencies and PATH entry points. These are build-environment
dependencies, not edits to the course sources. Existing partial failed imports
were preserved rather than deleted.

The course scenario also works around LuaTeX 1.18 recording PGF fading forms as
duplicate page-1 SyncTeX entries. It prefixes the selected file in the disposable
snapshot with `\synctex=0\AtBeginDocument{\synctex=1}`, without adding a newline.
Source files and their line numbers are unchanged in the editor/repository.
This disables navigation within the preamble, not within the document body.
See [the reproduction and limits](../../services/clsi/SNAPSHOT-SYNCTEX.md).
CLSI ignores generated `.mmz.log` and `.xsim` bookkeeping alongside `.aux`, but
continues to map supplied files and warn on ambiguity or other generated sources.
Follow-up verification: 78 focused CLSI tests in five suites, CLSI types, script
syntax, and the real browser course build/navigation check passed. The new
bookkeeping regression failed before the mapper fix and passed afterward.

Not covered by this smoke: publication of a new Overleaf edit back to GitHub,
live branch deletion and group lifecycle, execution across all 15 branches,
detached PDF window and the embedded agent. The broader frontend/backend/CLSI
suites are not claimed green; this record covers only the focused checks above.
