# Formula Forge embedded layout model card

## Model identity

- Runtime ID: `optimized-q8-6c25a56c`
- Repository: `darknoah99/DocLayout-YOLO-DocStructBench-onnx`
- Pinned repository revision:
  `4d795932fe90de7156b36683e075139beff350e1`
- Declared model-repository license: Apache-2.0
- Upstream implementation: DocLayout-YOLO, AGPL-3.0
- Runtime file:
  `doclayout-yolo-docstructbench-q8-6c25a56c.onnx`
- Runtime size: 19,505,323 bytes
- Runtime SHA-256:
  `6c25a56caf796a074e26def15eea9018686836155fd9e15e5e0950e9c08a4cac`

The machine-readable source URL, revision, license, managed location, variant,
size, and hash are authoritative in `model-manifest.json`.

## Intended use

Formula Forge uses this model locally to propose page regions for figures,
tables, display formulae, captions, and related document-layout elements. Model
output is post-processed by Formula Forge and remains subject to user review.
It is not intended to establish mathematical correctness, provenance, document
authenticity, or accessibility semantics.

## Input and output

- Input tensor: `images`, shape `[1, 3, 640, 640]`
- Output tensor: `output0`, shape `[1, 14, 8400]`
- ONNX opset: 12
- Quantization: dynamic UINT8 Q8

The source artifact was `optimized-q8-d5d1e664`, 20,552,482 bytes, SHA-256
`d5d1e664fbe639e716be7011aa7493b40f4ab498374b2157988c2ea41bf70daf`.
Formula Forge generated the distributed file with:

```text
onnx.utils.extract_model(source, target, ["images"], ["output0"])
```

This removes unused outputs without retraining or changing the retained input
and output contract. The recorded comparison used 15 pages from five PDFs and
reported bitwise-identical retained tensors and final detections.

## Limitations

Detection quality depends on document layout, language, scan quality, PDF crop
boxes, rotation, and the post-processing heuristics. Small, unusual,
multicolumn, scanned, or heavily stylized regions can be missed or assigned an
incorrect class or crop. Formula recognition and human approval are separate
workflows; this layout model does not produce approved LaTeX.

## Distribution controls

Formula Forge ships exactly one ONNX model. Source and XPI verification require
the exact path, file name, size, SHA-256, and `quantized: true` value recorded in
`model-manifest.json`. A model replacement requires a new hash-bearing ID and
file name, updated notices, and a new quality comparison.
