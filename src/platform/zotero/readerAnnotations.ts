import {
  getGeneratedAnnotationKind,
  isGeneratedResultAnnotationData,
} from "./annotations";
import { createZoteroClipboardAdapter } from "./clipboard";
import { createZoteroSaveFileAdapter } from "./filePicker";
import type { PdfReader } from "./reader";
import {
  readerHostAdapter,
  type ReaderHostAnnotationData,
  type ReaderHostAnnotationManager,
} from "./readerHostAdapter";

export type ReaderAnnotationData = ReaderHostAnnotationData;
export type ReaderAnnotationManagerCompat = ReaderHostAnnotationManager;

export function getReaderAnnotationManager(
  reader: PdfReader,
): ReaderAnnotationManagerCompat {
  return readerHostAdapter.requireAnnotationManager(reader);
}

export function getReaderAnnotations(
  reader: PdfReader,
): readonly ReaderAnnotationData[] {
  return readerHostAdapter.getAnnotations(reader);
}

export function getGeneratedReaderAnnotations(
  reader: PdfReader,
): ReaderAnnotationData[] {
  const generated: ReaderAnnotationData[] = [];
  for (const annotation of getReaderAnnotations(reader)) {
    if (isGeneratedResultAnnotationData(annotation)) generated.push(annotation);
  }
  return generated;
}

export function getReaderAnnotationKind(
  annotation: ReaderAnnotationData,
): "figure" | "formula" | "table" | undefined {
  return getGeneratedAnnotationKind(annotation);
}

export async function copyReaderAnnotationImage(
  reader: PdfReader,
  image: string,
): Promise<void> {
  void reader;
  createZoteroClipboardAdapter().copyPngDataURL(image);
}

export async function saveReaderAnnotationImage(
  reader: PdfReader,
  image: string,
): Promise<void> {
  void reader;
  const files = createZoteroSaveFileAdapter();
  const path = await files.chooseSavePath({
    filterLabel: "PNG image (*.png)",
    filterPattern: "*.png",
    suggestedName: "formula-forge-image.png",
    title: "Save Formula Forge image",
  });
  if (!path) return;
  await files.writeFileAtomically(path, decodePngDataURL(image));
}

export async function navigateToReaderAnnotation(
  reader: PdfReader,
  annotation: ReaderAnnotationData,
): Promise<void> {
  if (!annotation.position) return;
  await readerHostAdapter.navigate(reader, { position: annotation.position });
}

function decodePngDataURL(source: string): Uint8Array {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/]+=*)$/i.exec(source);
  if (!match) throw new Error("Cannot save an invalid PNG data URL");
  const binary = atob(match[1]);
  if (!binary.length) throw new Error("Cannot save an empty PNG image");
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
