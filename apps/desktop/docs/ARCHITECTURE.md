# Desktop architecture and trust boundaries

## Data flow

```text
Vite webview
   │ narrow typed invoke commands; no filesystem capability
   ▼
Tauri command boundary
   ├── native picker ──► PDF importer ──► app-owned documents/
   ├── native picker ──► .zfig validator ──► app-owned handoff/inbox/
   ├── fixed loopback GET ──► Zotero 10 Local API
   ├── metadata only ──► SQLite
   └── credential ref ──► Credential Manager / Keychain
```

The webview receives document names, hashes, package summaries and sanitized attachment metadata. It never receives imported file bytes, app-owned absolute paths, stored API secrets, raw model responses or Zotero authentication material.

## Command surface

| Command                   | External state                                       | Boundary                                                          |
| ------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------- |
| `import_local_pdf`        | Reads a user-selected PDF, writes an app-owned copy  | Native picker; type, size and header validation; SHA-256          |
| `probe_zotero_local_api`  | GET to loopback                                      | Fixed host/port/path family; no redirect; capped JSON             |
| `list_zotero_attachments` | GET or reads SQLite cache                            | Integer-only query; cache key includes `Zotero-Server-ID`         |
| `import_zfig_package`     | Reads a user-selected archive, writes app-owned copy | Full archive/manifest/hash/state validation                       |
| `export_zfig_package`     | Writes a user-selected new file                      | Source must be a database-indexed app-owned package; no overwrite |
| credential commands       | Writes/deletes one OS keyring entry                  | Validated profile ID; secrets never returned                      |

There is deliberately no generic `read_file`, `write_file`, `http_request`, SQL, shell or JavaScript extension command.

## Storage

The Tauri app data directory contains:

```text
state.sqlite3
documents/<generated UUID>.pdf
handoff/inbox/<generated UUID>.zfig
```

SQLite stores filenames, content hashes, sizes, timestamps, package summaries and sanitized Zotero attachment JSON. It does not store credentials, PDF contents, formula image Base64, raw provider responses or absolute source paths.

`zotero_http_cache` has composite primary key `(server_id, cache_key)` and a foreign key to `zotero_cache_partitions`. A changed server ID creates a new partition rather than returning entries from the prior Zotero instance.

## Network policy

The current Rust client constructs its own URL from a compile-time base and integer pagination. It accepts only `http://127.0.0.1:23119`, disables redirects and exposes GET only. A future Provider client belongs in a separate module and must not reuse this exception: provider traffic must use HTTPS, except explicit loopback HTTP profiles.

## Portable package policy

The validator recognizes `.zfig` schema v1 and both purposes:

- `review-task` may contain provisional cases;
- `final-results` must select an approved candidate and contain a matching human `accept` review.

It does not extract entries to disk. It rejects absolute/parent/backslash/drive paths, directories, symbolic links, unknown compression methods, duplicate entries, files not referenced by `manifest.json`, missing files and mismatched hashes. Limits are 512 MiB archive, 5,000 entries, 128 MiB per entry, 1 GiB expanded total, 4 MiB per case and 1 MiB manifest.

## Planned shared-core seam

The desktop app should consume the same versioned FormulaCase, Provider Adapter and `.zfig` contract as the Zotero plugin. During extraction, Rust continues to own file/database/keyring/network capabilities while shared TypeScript owns provider-neutral workflow and review state. Any cross-language codec needs fixture-driven compatibility tests before release.
