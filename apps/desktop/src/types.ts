export interface AppInfo {
  databaseSchemaVersion: number;
  name: string;
  version: string;
}

export interface DocumentRecord {
  id: string;
  importedAtMs: number;
  originalName: string;
  sha256: string;
  sizeBytes: number;
}

export interface ZfigPackageRecord {
  direction: "import";
  entryCount: number;
  id: string;
  importedAtMs: number;
  packageId: string;
  purpose: "review-task" | "final-results";
  sha256: string;
  sizeBytes: number;
}

export interface ZoteroProbe {
  apiVersion: number;
  serverId: string;
}

export interface ZoteroAttachment {
  data: {
    contentType?: string;
    filename?: string;
    itemType?: string;
    linkMode?: string;
    parentItem?: string;
    title?: string;
  };
  key: string;
  version: number;
}

export interface ZoteroAttachmentPage {
  attachments: ZoteroAttachment[];
  fetchedAtMs: number;
  fromCache: boolean;
  serverChanged: boolean;
  serverId: string;
}

export interface CommandError {
  code?: string;
  message?: string;
}
