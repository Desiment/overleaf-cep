# Snapshot result navigation

Snapshot builds retain `output.snapshot.json` beside the PDF/SyncTeX in their
ordinary per-project/user/build output cache. The server creates this non-secret
sidecar in the unmounted results directory after the build container is removed.
It is omitted from the response's output-file list, but is not a secret: ordinary
authorized build-file retrieval can read it. It contains only the version, stable
container source root and pairs of original SyncTeX input names/project paths.
It contains no source text, credentials, scripts or host temporary paths.

The mapping is generated from the delivered `output.synctex.gz` and the complete
source manifest used by that build. The archive is not rewritten: byte anchors,
input tags and gzip contents stay intact. Input records before and after the
content header are supported. Decompression and metadata are bounded to 16 MiB;
relative-path candidate matching has a one-million-probe work limit. A malformed
archive or exceeded mapping bound disables navigation with a warning, not the PDF.

For standard latexmk, relative names resolve from `/compile`, its known cwd.
Absolute names under `/compile` are normalized and matched to exact manifest
paths, including pinned dependencies. TeX distribution files outside that root
are not project documents. Generated files absent from the source snapshot cannot
be navigation targets.

TeX's `.aux`, Memoize's `.mmz.log`, and XSIM's `.xsim` bookkeeping are also listed
as SyncTeX inputs. When absent from the manifest, they are ignored without a
warning rather than reporting a normal build as partially unmapped. Manifest
files with these suffixes still follow normal mapping, including ambiguity
checks; other unmapped generated sources still produce a warning.

A custom script may change directory. A relative input can be mapped only when
the possible source directories agree on one manifest file. Duplicate basenames
are not resolved by preference or by the current editor's root file. Ambiguous
or unmapped inputs produce `synctex-unmapped-inputs`; usable mappings remain
available. If none are usable, `synctex-unavailable` disables navigation. Custom
scripts can avoid ambiguity by passing absolute `/compile/...` source paths to
their TeX commands; users do not need to edit the SyncTeX archive. Mapping arbitrary
generated source trees or provenance lost by custom scripts is not implemented.

Both navigation directions use the displayed PDF's build ID, not current scenario
settings. Forward lookup uses the archive's original input name as one literal
argv argument. Reverse lookup accepts only recorded input names (and normalized
equivalents), returning manifest-relative paths to the ordinary editor API.
The output-cache queue protects both metadata reads and the SyncTeX invocation
from concurrent expiry. Snapshot navigation requires the sandboxed output-dir
runner and never downloads a substitute archive from the legacy workspace cache.

The browser also sends `snapshotBuild=true` on navigation requests. Web and CLSI
preserve that constraint: missing/expired metadata returns not-found instead of
falling back to the mutable legacy workspace, even if server settings have changed.
Legacy requests and archives without this marker retain the existing behavior.

The PDF stores its own navigation availability and warnings in the browser's
compile context, including detached-window state. A later failed build must not
replace the displayed PDF's navigation state. Missing/unusable SyncTeX prevents
navigation requests. Warnings appear only in the normal log entries and the
toolbar warning count, without requiring an `output.log`. There is no separate
banner over the PDF or change to the viewer layout. Unknown warning codes are not
rendered as arbitrary messages. Command stdout/stderr are shown as plain text in
the raw log, not interpreted as TeX diagnostics or HTML.

## LuaTeX/PGF fading compatibility in the QA course

The Debian QA image `overleaf-qa-tex:2025.5` uses LuaTeX 1.18. With TikZ's
`fadings` library, this engine records preamble PDF forms as multiple SyncTeX
page-1 blocks. `synctex edit` then selects a form in `pgflibraryfadings.code.tex`
instead of the document. This reproduces outside Overleaf with:

```tex
\documentclass{article}
\usepackage{tikz}
\usetikzlibrary{fadings}
\begin{document}
First paragraph of the actual document.

Second paragraph for reverse navigation.
\end{document}
```

Compile using `lualatex -synctex=1 main.tex`, then query
`synctex edit -o 1:160:140:main.pdf`. The unmodified example produced nine
`{1` records and returned the PGF library. Prefixing the input with
`\synctex=0\AtBeginDocument{\synctex=1}` produced one page record and returned
`main.tex`, line 7.

The course QA scenario applies this prefix only to its disposable snapshot,
without adding a newline, so original source line numbers are preserved.
It does not rewrite the SyncTeX archive or patch the course repository. This
is a scenario-level compatibility workaround, not a global compiler change:
preamble navigation is intentionally unavailable, and PDF forms created later
in a document or other TeX versions need separate checks. No upgrade fix in
newer LuaTeX versions is claimed.

The real course check now asserts no build warnings and exercises both navigation
directions through the normal web endpoints with the displayed build/editor IDs.
For `seminar-01.tex`, a lookup from line 30 and back returned the same source at
line 35 (the end of its exercise). PDF rendering also passed. Two generated
bookkeeping inputs (`seminar-01.mmz.log` and `seminar-01.xsim`) are omitted from
navigation without the previous misleading unmapped-input warning.

## Additional checks before production rollout

The unit pipeline uses real temporary files, gzip and the real output cache, but
mocks Docker and SyncTeX execution. Real standard/custom and course checks are
recorded in [QA results](../../deploy/qa/README.md). Those checks do not cover the
full matrix of repeated source names, pinned-dependency navigation, expired builds,
detached PDF windows, large archives or all image versions. The gate remains off
by default; the implementation is enabled on QA only, not production.

## Local verification (2026-12-12)

- 291 CLSI tests passed in 17 focused suites; `types:check` passed.
- 411 web backend tests passed in 29 suites, covering scenario settings,
  compile transport and existing GitHub/project lifecycle behavior.
- Five focused compile HTTP tests passed, including both navigation directions'
  snapshot identity. The full CompileController suite has 78 passing tests and
  the same six pre-existing parameter-validation failures.
- 16 frontend DOM/hook/request tests passed (seven result/navigation tests and
  nine scenario-editor tests). The existing harness `TimeoutNaNWarning` remains.
- Frontend type checking still reports 166 diagnostics; none occur in the changed
  result UI, output utility, SyncTeX hook, compile context or compile types.
- 17 changed/new JavaScript modules pass syntax checks. Locale JSON/key parity
  and `git diff --check` pass. No build image, live configuration or deployment
  was changed, and no example teaching repository was accessed.

The pipeline regression checks durable mapping after snapshot deletion. Unit
tests cover nested/absolute/dotted paths, pinned inputs, late input declarations,
ambiguous names, outside/generated files, malformed archives, expired metadata,
literal argv and no local/workspace-cache fallback. These are not measurements
of the actual SyncTeX CLI or Docker isolation.
