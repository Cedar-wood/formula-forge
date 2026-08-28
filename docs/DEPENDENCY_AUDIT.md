# Dependency and model distribution audit

This is an engineering release gate, not legal advice. It records the evidence
used by the build and the checks that still require a release owner.

| Component                  | Local evidence                                      | Declared upstream license            | Release treatment                                                                                                           |
| -------------------------- | --------------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Zotero Figure source       | `package.json`, root `LICENSE`                      | AGPL-3.0-or-later                    | Publish corresponding source with every distributed build.                                                                  |
| MuPDF.js 1.28.0            | `node_modules/mupdf/package.json`                   | AGPL-3.0-or-later                    | Compatible with the project's AGPL route; a proprietary build would require a separate Artifex license.                     |
| DocLayout-YOLO source code | official repository `LICENSE`                       | AGPL-3.0                             | Preserve attribution; the plugin is already distributed under AGPL.                                                         |
| Embedded ONNX conversion   | `model-manifest.json`, `docs/MODEL_DISTRIBUTION.md` | Model repository declares Apache-2.0 | Preserve the pinned source URL/revision, transformation recipe, original and derived hashes, and model-card license notice. |

Release must stop if the embedded ONNX bytes, source revision, declared license,
size, or SHA-256 no longer match the recorded provenance. The build already
checks the embedded path, size, hash, quantized flag and one-model-only rule;
the release owner must additionally retain a copy of the upstream model card
and review dataset-specific terms before public redistribution.

Primary upstream references:

- [MuPDF releases and licensing](https://mupdf.com/releases)
- [DocLayout-YOLO source license](https://github.com/opendatalab/DocLayout-YOLO/blob/main/LICENSE)
- [Pinned ONNX model repository](https://huggingface.co/darknoah99/DocLayout-YOLO-DocStructBench-onnx)
