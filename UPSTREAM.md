# Upstream provenance

Formula Forge is an independent derivative of Zotero Figure. It is not an
official Zotero project, and the upstream author does not maintain or endorse
Formula Forge.

## Imported upstream snapshot

- Project: Zotero Figure / PDF Figure
- Repository: <https://github.com/MuiseDestiny/zotero-figure>
- Declared author: Polygon
- Version: `1.0.1`
- Confirmed upstream commit:
  `4aaf837506848b7b01216eae8c3cf97078df7602`
- Confirmed upstream tree:
  `f6199ba275903f1a7020ee40033dd08b8c5ef8ad`
- Imported source archive SHA-256:
  `5fae8dba7ef6c144a0feb1048cd9ca7e78e6818772a34729c7696b3e751bb2a3`
- Local import commit: `4f4252cc4f4e246a9aa3ca543ba1f4122b354c69`
- Local import tag: `upstream/zotero-figure-1.0.1`
- Import date: 2026-08-28
- Formula Forge baseline modification snapshot date: 2026-08-28

The source archive, upstream commit, imported tree, and local import commit are
recorded in the annotated local tag. The first Formula Forge baseline is local
commit `a350e2b68630529977976839d081c61672f32ff2`, tagged
`baseline/formula-forge-0.1.0-beta.10`.

## Major Formula Forge changes

Formula Forge retains portions of the upstream Zotero add-on scaffolding,
Zotero integration, PDF analysis pipeline, and user-interface structure. The
derivative introduces an independent plugin identity and persistence
namespaces, bundled and integrity-checked layout-model distribution, MuPDF
rendering, formula provider adapters and secure credential handling, formula
case and review workflows, gallery and batch workflows, result-maintenance and
portable-package services, and extensive correctness and lifecycle tests.

The exact change set is inspectable locally with:

```text
git diff upstream/zotero-figure-1.0.1..baseline/formula-forge-0.1.0-beta.10
```

Later Formula Forge release tags extend that baseline. Do not use the upstream
repository as a Formula Forge download, update, issue-reporting, or support
channel.

## License

The imported upstream source and Formula Forge are distributed under
AGPL-3.0-or-later. See `LICENSE`, `THIRD_PARTY_NOTICES.md`, and
`SOURCE_CODE.md`.
