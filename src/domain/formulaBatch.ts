export interface FormulaBatchTarget {
  attachmentKey: string;
  libraryID: number;
  resultID: string;
}

export function parseFormulaBatchEntryID(
  entryID: string,
): FormulaBatchTarget | undefined {
  const firstSeparator = entryID.indexOf(":");
  const secondSeparator = entryID.indexOf(":", firstSeparator + 1);
  if (firstSeparator <= 0 || secondSeparator <= firstSeparator + 1) {
    return undefined;
  }
  const libraryID = Number(entryID.slice(0, firstSeparator));
  const attachmentKey = entryID.slice(firstSeparator + 1, secondSeparator);
  const resultID = entryID.slice(secondSeparator + 1);
  if (!Number.isInteger(libraryID) || libraryID < 0 || !resultID) {
    return undefined;
  }
  return { attachmentKey, libraryID, resultID };
}
