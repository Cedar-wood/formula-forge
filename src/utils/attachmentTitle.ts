export interface AttachmentTitleSource {
  attachmentFilename?: null | string;
  getDisplayTitle(): string;
  key: string;
}

const GENERIC_ATTACHMENT_TITLES = new Set([
  "full text",
  "full text pdf",
  "fulltext",
  "pdf",
  "pdf full text",
  "pdf 全文",
  "全文",
  "全文 pdf",
]);

/**
 * Zotero often names automatically downloaded attachments "PDF" or "Full
 * Text" (localized as "全文"). Those labels describe the file type rather
 * than identify the attachment, so use the real filename when it is available.
 */
export function resolveAttachmentTitle(
  attachment: AttachmentTitleSource,
): string {
  const displayTitle = attachment.getDisplayTitle().trim();
  const filename = attachment.attachmentFilename?.trim();
  if ((!displayTitle || isGenericAttachmentTitle(displayTitle)) && filename) {
    return filename.replace(/\.pdf$/i, "") || filename;
  }
  return displayTitle || filename || attachment.key;
}

export function isGenericAttachmentTitle(title: string): boolean {
  const normalized = title
    .normalize("NFKC")
    .trim()
    .toLocaleLowerCase()
    .replace(/[._-]+/g, " ")
    .replace(/\s+/g, " ");
  return GENERIC_ATTACHMENT_TITLES.has(normalized);
}
