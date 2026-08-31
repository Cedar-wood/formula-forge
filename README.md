# Formula Forge

Extract figures, tables, and formulae from Zotero PDFs.

[English](README.md) | [简体中文](docs/README.zh-CN.md) | [Italiano](docs/README.it-IT.md) | [Русский](docs/README.ru-RU.md) | [日本語](docs/README.ja-JP.md) | [Español](docs/README.es-ES.md)

[![License: AGPL-3.0-or-later](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue)](LICENSE)

Formula Forge detects PDF figures, tables, display formulae, captions, and table footnotes. PDF reading, rendering, and layout detection run locally with the model bundled in the plugin.

## Project identity

Formula Forge is an independent AGPL-3.0-or-later derivative of [PDF Figure/Zotero Figure](https://github.com/MuiseDestiny/zotero-figure). It can be installed alongside the original and does not share preferences, results, or credentials by default. The upstream link is provided for attribution only; it is not a Formula Forge download or issue-reporting channel.

## Features

- Analyze PDFs locally without uploading pages or downloading a model at runtime.
- Review results in a dedicated Reader sidebar with combinable type filters that hide unavailable kinds, plus analysis progress.
- Copy, save, or pin an image; edit its caption or correct its crop in a dialog sized to the PDF page; open its PDF page; add it to a note; or remove it.
- Browse results from multiple documents in **Formula Forge Library**. New installations default to a document tree organized as Zotero document → PDF attachment → page, while the remembered waterfall and document-column comparison views remain available. Documents with the same title but different Zotero keys stay separate, and multiple PDF attachments under one Zotero item remain distinct. Tree nodes report result/review counts and local image size, and the right-hand grid follows the selected node.
- Select figure, table, and formula cards with one unified selection model. Copy or save the original stored PNG, copy source information, open the source PDF, or export up to 1,000 selected results / 256 MiB of source images as a STORE-mode ZIP with SHA-256 metadata. The ZIP includes `.tex` only for formulae that have been approved by a human; provisional formulae contribute their PNG and status only.
- Batch-analyze selected library items or PDF attachments, with optional note or Zotero annotation output.
- Translate captions when Zotero PDF Translate is installed.
- Optionally recognize formula LaTeX through user-managed OpenAI-compatible or Anthropic profiles. Select formula cards in the Figure Library or Formula Review queue and run a cancellable, progress-reporting batch; only selected formulae without LaTeX are processed, and the service revalidates the stored result before every request. Independent recognition runs create separate candidates; model review can accept, reject, abstain, or suggest a revision, while only a human can give final approval. Formula Review groups work as document → PDF → page → formula, uses a stable per-PDF review number alongside the detected paper reference, and supports direct CodeMirror editing with a KaTeX preview.
- Inspect the private result repository on demand from Preferences. The inventory reports space by library, document, and PDF and diagnoses verified maintenance candidates separately from corruption or unknown files. Reader results, individual Figure Library cards, the current Gallery selection, whole documents/PDFs, and explicitly selected verified candidates can be moved to a recoverable 30-day recycle bin; restore never overwrites newly analyzed data.
- Create Zotero notes with embedded PNG images that link back to the source PDF.
- Optionally mirror local results to Zotero image annotations for synchronization and interoperability.
- Use the interface in English, Simplified Chinese, Italian, or Russian.

## Requirements

- Zotero 10.
- A locally built Formula Forge XPI at `build/formula-forge.xpi`.
- Formula OCR only: network access, a compatible model endpoint, and your own provider API key (BYOK).

Java and `pdffigures2.jar` are not required.

## Installation

1. Run `npm run build` in this repository and locate `build/formula-forge.xpi`.
2. In Zotero, open `Tools > Plugins`, choose **Install Plugin From File...**, and select the XPI.
3. Restart Zotero if requested.

Formula Forge currently has no automatic update channel. Zotero 10 requires an
`update_url` in the install manifest, so the XPI uses the reserved, non-routable
placeholder `https://formula-forge.invalid/update.json`; no update manifest is
published there. Install each newer build manually after reviewing its source
and retaining a backup of local data.

## Entry Points

- **PDF Reader:** Open a PDF, select the Formula Forge icon in the left sidebar, and choose **Analyze figures, tables, and formulae**.
- **Figure Library:** Open `Tools > Formula Forge Library` to browse the document tree or switch to either legacy layout. Use card checkboxes to build a selection, recognize only its unconverted formulae, copy/save individual PNGs, or export the selected results as ZIP. Double-click a card to open its source PDF.
- **Batch Processing:** Select library items or PDF attachments, right-click, and open `Formula Forge >` to analyze them, add results to notes, or create annotations.
- **Formula Review:** Open `Tools > Formula Review` to include unrecognized formulae in the queue, convert a selected subset, then navigate by document/PDF/page and work through provisional, needs-revision, approved, rejected, or stale cases. Compare every candidate, edit LaTeX, copy the source crop or current editor text, and save a human approval or rejection. The review number is a stable per-PDF position; the separate paper reference comes from detection and is not replaced by a manual caption.
- **Preferences:** Open the Formula Forge preferences pane to manage the bundled model, annotation synchronization, OpenAI-compatible or Anthropic formula provider profiles, and on-demand local-storage inventory/recycle operations, or to open the Figure Library directly. **Convert existing formulae** remains available as a library-wide fallback; the Figure Library and Formula Review selection controls are the primary targeted workflow.

## Privacy

PDF parsing, rendering, layout detection, and local result storage stay on your computer. Local results and the 30-day recycle area do not use Zotero Sync unless you separately enable annotation mirroring. Gallery image copy/save and ZIP export read the stored PNGs directly; export manifests exclude absolute paths, credentials, provider responses, and image Base64.

Formula OCR is optional. Profile validation and formula work contact the endpoint you configure; recognition sends formula PNG crops, never full PDF pages, and model review sends the crop plus the selected candidate. Provider metadata contains only a `credentialRef`, never the key itself. The plugin uses Zotero's secure credential facility when a live write/read probe succeeds and otherwise keeps the key in session memory, so it must be re-entered after restart. Formula Forge uses the independent preference branch `extensions.zotero.formulaforge`, result directory `formula-forge/results`, and credential namespace. It does not inspect or migrate the original add-on's preferences automatically. Requests may incur provider charges.

## Documentation

- [Plugin introduction (Simplified Chinese)](docs/PLUGIN_INTRODUCTION.zh-CN.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Dependency and license audit](docs/DEPENDENCY_AUDIT.md)
- [AGPL-3.0-or-later license](LICENSE)
