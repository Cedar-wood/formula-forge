# Windows/macOS acceptance checklist

This checklist distinguishes source review from release evidence. Checkmarks must be collected independently on current Windows and macOS hosts; the repository snapshot alone is not proof of platform compatibility.

## Automated gates on each platform

- [ ] Dependency review is complete and generated npm/Cargo lockfiles are committed before release.
- [ ] `npm ci` and `npm run build` complete without warnings promoted to errors after that lockfile gate.
- [ ] `cargo fmt --check` succeeds.
- [ ] `cargo check --all-targets` succeeds with the repository's minimum Rust version.
- [ ] `cargo clippy --all-targets -- -D warnings` succeeds.
- [ ] `npm run tauri:build` produces the native package format for that host.
- [ ] Release binary contains no test credential, source PDF, `.zfig` fixture or developer path.

## File boundary

- [ ] Canceling each native picker changes no state.
- [ ] Valid PDF imports once; importing identical bytes returns the existing record.
- [ ] Renamed non-PDF, empty file, directory, changing file and file over 2 GiB are rejected safely.
- [ ] Source absolute path is absent from SQLite and UI state.
- [ ] Interrupted import leaves no visible document and only removable internal `.partial` state.
- [ ] `.zfig` traversal, symlink, duplicate path, oversized entry, expansion bomb, CRC/hash mismatch and unreferenced file fixtures are rejected.
- [ ] `final-results` without a matching human approval is rejected.
- [ ] Export refuses an existing destination and never reads a frontend-supplied source path.

## Zotero 10 Local API

- [ ] With Local API disabled or Zotero closed, probe returns a safe actionable error without retry storm.
- [ ] With Zotero 10 running, probe captures `Zotero-Server-ID` and API version.
- [ ] Attachment listing sends GET only and never reads `zotero.sqlite`.
- [ ] A 3xx response is not followed.
- [ ] Non-JSON, missing server ID, invalid attachment structure and response over 8 MiB are rejected.
- [ ] Cached entries are returned only when the caller names the exact server ID.
- [ ] Switching Zotero profiles/server IDs never exposes the previous partition as current data.

## Credentials

- [ ] Windows entry is visible in Credential Manager and absent from SQLite, logs and crash diagnostics.
- [ ] macOS entry is visible in Keychain and prompts/access-controls as expected.
- [ ] Save is read-after-write verified; existence check does not return the value.
- [ ] Delete is idempotent.
- [ ] Rejected IDs and oversized secrets never create entries.
- [ ] API key text is cleared from the webview immediately after save/delete.

## Lifecycle and packaging

- [ ] First launch initializes schema v1; repeated launch is idempotent.
- [ ] App data persists across a normal application upgrade.
- [ ] A database with newer `user_version` is refused rather than silently downgraded.
- [ ] Windows MSI/NSIS install, launch, upgrade and uninstall are exercised on Windows 10 and 11.
- [ ] macOS app is signed, notarized, installed, upgraded and removed on both Intel (if supported) and Apple Silicon targets.
- [ ] Accessibility keyboard navigation and 200% scaling retain access to every action.

## Deferred product gates

These are intentionally not satisfiable by the present boundary skeleton and block a product release, not source review of this scaffold:

- [ ] Shared formula-domain fixtures round-trip identically between Zotero and desktop.
- [ ] MuPDF/ONNX local PDF detection passes the common benchmark.
- [ ] OpenAI-compatible and Anthropic contract suites pass using mock servers and redacted diagnostics.
- [ ] CodeMirror/KaTeX human review workflow enforces approved-only final output.
- [ ] Signed `.zfig` handoff is verified end to end with the Zotero 10 XPI.
