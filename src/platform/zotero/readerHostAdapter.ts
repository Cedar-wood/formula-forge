import type { PdfReader } from "./reader";

export type ReaderToolbarHandler =
  _ZoteroTypes.Reader.EventHandler<"renderToolbar">;

export interface ReaderToolbarRegistration {
  readonly active: boolean;
  readonly error?: Error;
  dispose(): Error | undefined;
}

export interface ExistingPdfReaderDocument {
  document?: Document;
  reader: PdfReader;
}

export interface ExistingPdfReaderProbe {
  readonly available: boolean;
  readonly error?: Error;
  readonly readers: readonly ExistingPdfReaderDocument[];
}

export interface ReaderHostCapabilities {
  readonly annotations: boolean;
  readonly attachment: boolean;
  readonly cropRendering: boolean;
  readonly iframeDocument: boolean;
  readonly instanceEnumeration: boolean;
  readonly lifecycle: boolean;
  readonly navigation: boolean;
  readonly sidebar: boolean;
}

export interface ReaderSidebarLease {
  readonly active: boolean;
  readonly error?: Error;
  release(): Error | undefined;
}

export interface ReaderHostAnnotationData {
  authorName?: string;
  comment?: string;
  id: string;
  image?: string;
  _hidden?: boolean;
  pageLabel?: string;
  position?: {
    pageIndex: number;
    rects?: number[][];
  };
  readOnly?: boolean;
  tags: Array<{ color?: string; name?: string; tag?: string }>;
  type: string;
}

export interface ReaderHostAnnotationManager {
  _annotations: ReaderHostAnnotationData[];
  _filter: {
    authors: string[];
    colors: string[];
    query: string;
    tags: string[];
  };
  render(): void;
}

interface ReaderImageRendererCompat {
  _renderAnnotationImage(annotation: unknown): Promise<unknown>;
}

interface ReaderViewCompat {
  _pdfRenderer?: ReaderImageRendererCompat;
}

interface ReaderInternalsCompat {
  _annotationManager?: ReaderHostAnnotationManager;
  _lastView?: ReaderViewCompat;
  _primaryView?: object;
  _state?: { sidebarView?: string };
  setSidebarView?: (view: string) => void;
}

interface ReaderApiCompat {
  _readers?: unknown;
  registerEventListener?: (
    type: "renderToolbar",
    handler: ReaderToolbarHandler,
    pluginID?: string,
  ) => void;
  unregisterEventListener?: (
    type: "renderToolbar",
    handler: ReaderToolbarHandler,
  ) => void;
}

interface ReaderInstanceCompat {
  _iframeWindow?: unknown;
  _internalReader?: ReaderInternalsCompat;
  _item?: Zotero.Item;
  _window?: unknown;
  navigate?: (location: unknown) => void | Promise<void>;
  type?: unknown;
}

interface ComponentsCompat {
  utils?: {
    cloneInto<T>(value: T, target: object): T;
  };
}

const NATIVE_SIDEBAR_VIEWS = new Set(["annotations", "outline", "thumbnails"]);

/**
 * The single Zotero Reader compatibility boundary. Reader private fields are
 * deliberately confined to this file so each optional host capability can
 * fail independently without taking down the gallery or review workbenches.
 */
export class ReaderHostAdapter {
  constructor(private readonly injectedReaderApi?: unknown) {}

  public getCapabilities(reader?: PdfReader): ReaderHostCapabilities {
    const api = this.tryReaderApi();
    return {
      annotations: Boolean(reader && this.getAnnotationManager(reader)),
      attachment: Boolean(reader && this.getAttachment(reader)),
      cropRendering: Boolean(reader && this.canRenderAnnotationImage(reader)),
      iframeDocument: Boolean(reader && this.getDocument(reader)),
      instanceEnumeration: Array.isArray(this.tryReaders(api)),
      lifecycle: this.hasReaderLifecycle(api),
      navigation: Boolean(reader && this.canNavigate(reader)),
      sidebar: Boolean(reader && this.canControlSidebar(reader)),
    };
  }

  public getAttachment(reader: PdfReader): Zotero.Item | undefined {
    try {
      return this.asReader(reader)._item;
    } catch {
      return undefined;
    }
  }

  public requireAttachment(reader: PdfReader): Zotero.Item {
    const attachment = this.getAttachment(reader);
    if (!attachment) {
      throw new Error("Zotero Reader attachment access is unavailable");
    }
    return attachment;
  }

  public getDocument(reader: PdfReader): Document | undefined {
    try {
      const iframeWindow = this.asReader(reader)._iframeWindow;
      if (!iframeWindow || typeof iframeWindow !== "object") return undefined;
      const document = (iframeWindow as { document?: unknown }).document;
      if (
        !document ||
        typeof document !== "object" ||
        typeof (document as { querySelector?: unknown }).querySelector !==
          "function"
      ) {
        return undefined;
      }
      return document as Document;
    } catch {
      return undefined;
    }
  }

  public isOwnedByWindow(
    reader: _ZoteroTypes.ReaderInstance,
    ownerWindow: Window,
  ): boolean {
    try {
      const readerWindow = this.asReader(reader)._window;
      return readerWindow === ownerWindow;
    } catch {
      return false;
    }
  }

  public probeExistingPdfReaderDocuments(
    ownerWindow: Window,
  ): ExistingPdfReaderProbe {
    let readers: unknown;
    try {
      readers = this.asReaderApi(this.resolveReaderApi())._readers;
    } catch (error) {
      return unavailableProbe(error);
    }
    if (!Array.isArray(readers)) {
      return unavailableProbe(
        new Error("Zotero Reader instance enumeration is unavailable"),
      );
    }

    const matches: ExistingPdfReaderDocument[] = [];
    for (const candidate of readers) {
      if (!this.isPdfReader(candidate)) continue;
      if (!this.isOwnedByWindow(candidate, ownerWindow)) continue;
      matches.push({
        document: this.getDocument(candidate),
        reader: candidate,
      });
    }
    return { available: true, readers: matches };
  }

  public registerToolbarListener(
    handler: ReaderToolbarHandler,
    pluginID: string,
  ): ReaderToolbarRegistration {
    let api: ReaderApiCompat;
    let register: ReaderApiCompat["registerEventListener"];
    let unregister: ReaderApiCompat["unregisterEventListener"];
    try {
      api = this.asReaderApi(this.resolveReaderApi());
      register = api.registerEventListener;
      unregister = api.unregisterEventListener;
    } catch (error) {
      return inactiveRegistration(error);
    }
    if (typeof register !== "function" || typeof unregister !== "function") {
      return inactiveRegistration(
        new Error("Zotero Reader toolbar event lifecycle is unavailable"),
      );
    }
    const unregisterListener = unregister;

    try {
      register.call(api, "renderToolbar", handler, pluginID);
    } catch (error) {
      return inactiveRegistration(error);
    }

    let active = true;
    return {
      get active() {
        return active;
      },
      dispose() {
        if (!active) return undefined;
        try {
          unregisterListener.call(api, "renderToolbar", handler);
          active = false;
          return undefined;
        } catch (error) {
          return toError(error);
        }
      },
    };
  }

  public getAnnotationManager(
    reader: PdfReader,
  ): ReaderHostAnnotationManager | undefined {
    try {
      return this.asReader(reader)._internalReader?._annotationManager;
    } catch {
      return undefined;
    }
  }

  public requireAnnotationManager(
    reader: PdfReader,
  ): ReaderHostAnnotationManager {
    const manager = this.getAnnotationManager(reader);
    if (!manager) {
      throw new Error("Zotero Reader annotation manager is unavailable");
    }
    return manager;
  }

  public getAnnotations(
    reader: PdfReader,
  ): readonly ReaderHostAnnotationData[] {
    return Array.from(this.requireAnnotationManager(reader)._annotations);
  }

  public async renderAnnotationImage(
    reader: PdfReader,
    annotation: unknown,
  ): Promise<unknown> {
    let internals: ReaderInternalsCompat | undefined;
    let renderer: ReaderImageRendererCompat | undefined;
    try {
      internals = this.asReader(reader)._internalReader;
      renderer = internals?._lastView?._pdfRenderer;
    } catch (error) {
      throw toError(error);
    }
    if (!renderer || typeof renderer._renderAnnotationImage !== "function") {
      throw new Error("Zotero's PDF image renderer is unavailable");
    }
    return renderer._renderAnnotationImage(
      cloneIntoReaderView(annotation, internals?._primaryView),
    );
  }

  public async navigate(reader: PdfReader, location: unknown): Promise<void> {
    let navigate: ReaderInstanceCompat["navigate"];
    try {
      navigate = this.asReader(reader).navigate;
    } catch (error) {
      throw toError(error);
    }
    if (typeof navigate !== "function") {
      throw new Error("Zotero Reader page navigation is unavailable");
    }
    await navigate.call(reader, location);
  }

  public acquireSidebarLease(
    reader: PdfReader,
    sidebarView: string,
  ): ReaderSidebarLease {
    let internals: ReaderInternalsCompat | undefined;
    let setSidebarView: ReaderInternalsCompat["setSidebarView"];
    try {
      internals = this.asReader(reader)._internalReader;
      setSidebarView = internals?.setSidebarView;
    } catch (error) {
      return inactiveSidebarLease(error);
    }
    const sidebarSetter = setSidebarView;
    if (typeof sidebarSetter !== "function") {
      return inactiveSidebarLease(
        new Error("Zotero Reader sidebar control is unavailable"),
      );
    }

    let restoreView: string;
    try {
      const currentView = internals?._state?.sidebarView;
      if (
        typeof currentView !== "string" ||
        !NATIVE_SIDEBAR_VIEWS.has(currentView)
      ) {
        return inactiveSidebarLease(
          new Error("Zotero Reader sidebar state is unavailable"),
        );
      }
      restoreView = currentView;
      sidebarSetter.call(internals, sidebarView);
    } catch (error) {
      return inactiveSidebarLease(error);
    }

    let active = true;
    return {
      get active() {
        return active;
      },
      release: () => {
        if (!active) return undefined;
        try {
          if (this.asReader(reader)._internalReader !== internals) {
            active = false;
            return undefined;
          }
          // A different current view means the user (or another add-on)
          // deliberately switched away while this lease was active.
          if (internals?._state?.sidebarView !== sidebarView) {
            active = false;
            return undefined;
          }
          sidebarSetter.call(internals, restoreView);
          active = false;
          return undefined;
        } catch (error) {
          return toError(error);
        }
      },
    };
  }

  private resolveReaderApi(): unknown {
    if (this.injectedReaderApi !== undefined) return this.injectedReaderApi;
    return Zotero.Reader;
  }

  private tryReaderApi(): ReaderApiCompat | undefined {
    try {
      return this.asReaderApi(this.resolveReaderApi());
    } catch {
      return undefined;
    }
  }

  private tryReaders(api: ReaderApiCompat | undefined): unknown {
    try {
      return api?._readers;
    } catch {
      return undefined;
    }
  }

  private canRenderAnnotationImage(reader: PdfReader): boolean {
    try {
      return (
        typeof this.asReader(reader)._internalReader?._lastView?._pdfRenderer
          ?._renderAnnotationImage === "function"
      );
    } catch {
      return false;
    }
  }

  private canNavigate(reader: PdfReader): boolean {
    try {
      return typeof this.asReader(reader).navigate === "function";
    } catch {
      return false;
    }
  }

  private canControlSidebar(reader: PdfReader): boolean {
    try {
      const internals = this.asReader(reader)._internalReader;
      return Boolean(
        typeof internals?.setSidebarView === "function" &&
        typeof internals._state?.sidebarView === "string",
      );
    } catch {
      return false;
    }
  }

  private hasReaderLifecycle(api: ReaderApiCompat | undefined): boolean {
    try {
      return Boolean(
        api &&
        typeof api.registerEventListener === "function" &&
        typeof api.unregisterEventListener === "function",
      );
    } catch {
      return false;
    }
  }

  private asReaderApi(value: unknown): ReaderApiCompat {
    if ((typeof value !== "object" && typeof value !== "function") || !value) {
      throw new Error("Zotero Reader API is unavailable");
    }
    return value as ReaderApiCompat;
  }

  private asReader(value: unknown): ReaderInstanceCompat {
    if ((typeof value !== "object" && typeof value !== "function") || !value) {
      throw new Error("Zotero Reader instance is unavailable");
    }
    return value as ReaderInstanceCompat;
  }

  private isPdfReader(value: unknown): value is PdfReader {
    try {
      return this.asReader(value).type === "pdf";
    } catch {
      return false;
    }
  }
}

export const readerHostAdapter = new ReaderHostAdapter();

function inactiveRegistration(error: unknown): ReaderToolbarRegistration {
  return {
    active: false,
    dispose: () => undefined,
    error: toError(error),
  };
}

function unavailableProbe(error: unknown): ExistingPdfReaderProbe {
  return {
    available: false,
    error: toError(error),
    readers: [],
  };
}

function inactiveSidebarLease(error: unknown): ReaderSidebarLease {
  return {
    active: false,
    error: toError(error),
    release: () => undefined,
  };
}

function cloneIntoReaderView<T>(value: T, target: object | undefined): T {
  const cloneInto = (
    globalThis as typeof globalThis & { Components?: ComponentsCompat }
  ).Components?.utils?.cloneInto;
  if (!cloneInto || !target) return value;
  return cloneInto(value, target);
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
