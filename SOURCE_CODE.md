# Corresponding source and rebuild record

Formula Forge is distributed under AGPL-3.0-or-later. Every manually
distributed XPI must remain paired with the source archive, release manifest,
notices, Windows test report, and `SHA256SUMS.txt` produced by the local release
tools. The corresponding versioned source archive is
paired with each manually distributed XPI.

## Source identity

The source archive is generated from the exact Git commit recorded in
`RELEASE-MANIFEST.json` and in the XPI's `formula-forge-build.json`. It is not a
copy of the current working directory. The annotated version tag points to that
same commit and records hashes for the release manifest, checksum file, XPI,
and Windows report.

Formula Forge currently has no public source or binary release remote. The
versioned `*-source.zip` contained in the same local release bundle is the
corresponding source offered with the XPI. The upstream Zotero Figure repository
is attribution and upstream-source information only.

## Rebuild prerequisites

- Windows x64 for the currently supported release claim
- Git
- Node.js `22.23.2` for the exact compatibility gate
- Node.js `24.20.0` for the exact canonical release builder
- npm with lockfile installation support

From a clean checkout of the recorded commit:

```text
Node 22.23.2: npm ci
Node 22.23.2: npm run release:verify -- --compatibility
Node 24.20.0: npm ci
Node 24.20.0: npm run release:verify
Node 24.20.0: npm run release:candidate
```

The Node `22.23.2` compatibility run creates one clean detached checkout, runs
the complete check/build/XPI gate, and writes a machine-readable receipt bound
to the commit and tree. The Node `24.20.0` canonical run creates two detached
temporary worktrees. Each runs `npm ci`, each builds the XPI and source ZIP, and
each runs the actual XPI inspection; the gate requires byte-identical pairs.
`release:candidate` refuses to proceed
unless the exact Node 22 receipt and the Node 24 double-checkout result match the
current clean commit. The working-tree mode is explicitly development-only.

`release:candidate` writes immutable `candidate-N` records under
`../local-releases/formula-forge/.candidates/<version>/`. `release:bundle`
prepares `../local-releases/formula-forge/<version>/{artifacts,history}`.
`release:tag` verifies the source ZIP from the annotated tag, creates and
restores a full Git bundle, and only then writes terminal
`RECORD-COMPLETE.json`; the outer `INDEX.json` is rebuilt from completed
records. `release:backup` requires an explicit destination. None of these
commands push, publish to npm, create a GitHub Release, or generate an automatic
update manifest.

The beta.12 version spec selects the explicit
`beta-minimum-single-platform-v1` report profile. Its release claim is limited
to Windows 11 x64 build 26200 with Zotero 10.0.1 and requires lifecycle
(install, enable, restart, uninstall/reinstall), core smoke, one complete user
flow, a zero-hit credential-canary scan, and that single platform pass. Windows
10, Zotero 10.0.0, and other Zotero 10.0.x patches are recorded as unclaimed
and deferred to RC validation. The original four-environment/seven-check
`windows-full-matrix-v1` validator and template remain available for RC and
full releases.

`release:tag` performs a clean commit-based XPI/source preflight before it
creates the tag and repeats both checks from the tag afterwards. A tag is never
moved, deleted, or recreated by the release tools. A transient environment,
I/O, or npm failure may be retried only while the tag, refs, prepared record,
and artifacts remain byte-identical. If recovery requires any code or artifact
change, or a hash/semantic check fails, that version is permanently abandoned
and the fix is released under the next version (for example, beta.13).

Before tagging, the repository ref inventory must contain only `main`,
`stabilize/0.1.0-beta.12`, and the recorded upstream/baseline tags. Temporary
branches, stashes, notes, replace refs, and unrelated tags must be removed from
the release repository so they cannot enter the all-refs Git bundle. Later
versions also allow immutable historical release tags only when their tag
objects are bound by a verified `RECORD-COMPLETE.json`; a failed release tag may
be retained only through an explicit tag/object binding in that later version's
release spec.

Set `FORMULA_FORGE_CREDENTIAL_CANARY` to the test credential before release
verification. Formal verification also requires
`FORMULA_FORGE_ZOTERO_PROFILE_ROOT` and `FORMULA_FORGE_ZOTERO_DATA_ROOT` to name
two distinct, existing roots from the real Windows/Zotero test installation.
Additional roots may be supplied through `FORMULA_FORGE_CANARY_SCAN_ROOTS`
using the platform path separator. The gate
scans every blob reachable from local Git refs, worktree inputs, prefs, logs,
results, cases, diagnostics, `.zfig`, gallery ZIPs, XPI/source archives, and
release records for raw, JSON-escaped, Base64/Base64URL, and UTF-16 forms.

Exact JavaScript dependency versions and registry integrity hashes are in
`package-lock.json`. The embedded ONNX file, its pinned source revision, and its
pre- and post-transformation hashes are in `model-manifest.json` and
`docs/MODEL_CARD.md`.
