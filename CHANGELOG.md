# Changelog

## Unreleased

## 0.1.0-beta.12

- Add recoverable result-level removal to the Reader and Figure Library. A
  single result or the current selection of up to 1,000 results can be moved to
  the 30-day recycle bin; selections containing human-approved formulae require
  a second confirmation.
- Add `RecycleManifestV2` transactions that preserve each selected result,
  image, cache metadata, translations, and formula case without changing result
  schema v7. Exact state checks reject stale confirmations, interrupted moves
  are recovered on startup, and restore conflicts remain in the recycle bin
  instead of overwriting newer analysis data.
- Distinguish result batches from document/PDF maintenance operations in the
  Preferences recycle view, including result, approved-formula, and PDF counts.
- Handle canonical result image paths as separate Windows path components so
  Gallery and Reader recycle preparation reaches confirmation on Zotero 10.

## 0.1.0-beta.11

- Stabilize Formula Forge for the Windows/Zotero 10 release baseline without
  changing the plugin ID, persistent namespaces, result schema, or manual-only
  update policy.
- Establish auditable upstream attribution, third-party and model notices, and
  deterministic local release verification and bundle records.
- Add exact Node 22.23.2/24.20.0 gates, clean double-checkout builds, credential
  canary scanning, immutable candidate/history records, and restorable Git
  bundles for the local-only Windows release protocol.
- Keep the Figure Library document navigator and its search field visible when
  a search or filter has no matches, while preserving the full-page state for a
  genuinely empty library.
- Make Reader's whole-PDF "clear local results" action move the current PDF's
  complete result set into the 30-day recycle bin as one recoverable operation.
  Per-result deletion remains permanent in this release, and the Figure Library
  has no delete or recycle action.

## 0.1.0-beta.10

- Add scalable document/PDF search to the Figure Library and Formula Review navigator, including author, year, page, original formula number, and LaTeX matching with automatic path expansion.
- Apply Figure Library image-size changes immediately in document-tree and waterfall views without requiring a manual refresh, while preserving the visible scroll position.
- Clarify which selected formulae are eligible for first recognition and keep approved or already converted formulae behind the independent re-recognition workflow.
- Push completed gallery and automatic recognition results into an already-open Formula Review page with newest-wins update protection.
- Surface sanitized representative batch failures without exposing credentials, provider response bodies, or image payloads.

## 0.1.0-beta.9

- Fix Zotero 10 navigator rows overlapping at real application font scaling by removing unreliable multi-line clamp sizing and enforcing stable document, PDF, page, and result flow layout.
- Compact single-PDF branches so an automatically generated attachment filename does not repeat the parent document title, while preserving the full accessible attachment name.
- Keep gallery metrics and review statuses inside their own rows at narrow widths and high display scaling.

## 0.1.0-beta.8

- Rebalance the Figure Library document tree so document, attachment, page, and result information remain legible without compressed symbolic counters or colliding titles.
- Give PDF attachments meaningful labels, normalize generic `PDF`/`Full Text` names, and separate attachment type from the human-readable title.
- Consolidate selection, recognition, filtering, refresh, and view controls into a clearer responsive toolbar with explicit labels and state feedback.
- Refine the Formula Review navigator with stronger document/PDF/page/formula hierarchy, compact status summaries, stable controls, and improved narrow-window behavior.

## 0.1.0-beta.7

- Make the document tree the default Figure Library view, grouping results by Zotero document, PDF attachment, and page while preserving the existing waterfall and comparison layouts.
- Add unified selection across figures, tables, and formulae, selective recognition for unconverted formulae, original-PNG copy/save actions, source copying, and bounded ZIP export with approved-only LaTeX files.
- Strengthen Formula Review with stable per-PDF review numbering, immutable paper references, document/PDF/page navigation, multi-candidate selection, editable LaTeX, and screenshot copying.
- Add on-demand local-storage inventory, diagnostics, a 30-day recoverable recycle bin for whole documents/PDFs and verified maintenance candidates, conflict-safe restore, and expired-operation cleanup.
- Preserve the independent Formula Forge identity, Zotero 10 compatibility boundary, secure credentials, schema-v7 result storage, and the beta.5/beta.6 batch-recognition and newest-wins refresh behavior.

## 0.1.0-beta.6

- Expose a distinct gallery refresh control instead of hiding it beside the unrelated filter reset action.
- Rescan the currently active Zotero library on every gallery refresh and reveal newly indexed documents even when an older document filter was selected.
- Guard overlapping gallery refreshes so an older Zotero-library context cannot replace a newer snapshot.
- Hide repetitive library names in the Formula Review navigator when the current scope contains only one library, while retaining them for multi-library disambiguation.

## 0.1.0-beta.5

- Add selectable batch formula recognition to the Figure Library and Formula Review workbench.
- Include unrecognized formula images in the review queue without creating case files merely by opening the workbench.
- Revalidate each selected target before a provider call, deduplicate repeated targets, and skip formulae that already have LaTeX.
- Add provider disclosure, progress reporting, cancellation, and retry-safe selection state to both work surfaces.
