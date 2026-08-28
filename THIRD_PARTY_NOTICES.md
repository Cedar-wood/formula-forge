# Third-party notices

This notice identifies material distributed in the Formula Forge XPI. It is an
engineering inventory, not legal advice. Exact resolved package versions and
integrity values are recorded in `package-lock.json`.

| Component                                                   | Distributed version/revision                             | License                                        | Source                                                                 |
| ----------------------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------- |
| Zotero Figure / PDF Figure source                           | 1.0.1, commit `4aaf837506848b7b01216eae8c3cf97078df7602` | AGPL-3.0-or-later                              | <https://github.com/MuiseDestiny/zotero-figure>                        |
| MuPDF.js                                                    | 1.28.0                                                   | AGPL-3.0-or-later                              | <https://www.npmjs.com/package/mupdf/v/1.28.0>                         |
| Transformers.js                                             | 3.8.1                                                    | Apache-2.0                                     | <https://github.com/huggingface/transformers.js>                       |
| ONNX Runtime Web assets distributed through Transformers.js | 1.22 development build                                   | MIT                                            | <https://github.com/microsoft/onnxruntime>                             |
| KaTeX                                                       | 0.16.22                                                  | MIT                                            | <https://github.com/KaTeX/KaTeX>                                       |
| CodeMirror, language, and state packages                    | 6.0.2 / 6.12.4 / 6.7.1                                   | MIT                                            | <https://github.com/codemirror>                                        |
| `@codemirror/legacy-modes`                                  | 6.5.3                                                    | MIT                                            | <https://github.com/codemirror/legacy-modes>                           |
| Zotero Plugin Toolkit                                       | 5.1.0-beta.4                                             | MIT                                            | <https://github.com/windingwind/zotero-plugin-toolkit>                 |
| DocLayout-YOLO source                                       | revision recorded in `model-manifest.json`               | AGPL-3.0                                       | <https://github.com/opendatalab/DocLayout-YOLO>                        |
| DocLayout-YOLO DocStructBench ONNX conversion               | `4d795932fe90de7156b36683e075139beff350e1`               | Apache-2.0 as declared by the model repository | <https://huggingface.co/darknoah99/DocLayout-YOLO-DocStructBench-onnx> |

The XPI contains the project AGPL license and local copies of the direct
runtime-library license texts, including the ONNX Runtime and Zotero Plugin
Toolkit MIT notices. The embedded model's provenance, transformation, size, and
hashes are recorded in `MODEL_CARD.md` and `model-manifest.json`.

Corresponding Formula Forge source is provided as the versioned source archive
paired with each manually distributed XPI. See `SOURCE_CODE.md` for the binding
and rebuild procedure.
