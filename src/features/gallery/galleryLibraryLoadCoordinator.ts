import type { FigureGallerySnapshot } from "../../domain/figureGallery";

export interface GalleryLibraryLoadPort<FilterOptions> {
  buildFilterOptions(snapshot: FigureGallerySnapshot): Promise<FilterOptions>;
  commit(
    snapshot: FigureGallerySnapshot,
    options: FilterOptions,
    context: GalleryLibraryLoadContext,
  ): void;
  isSelectedLibrary(libraryID: number): boolean;
  loadSnapshot(libraryID: number): Promise<FigureGallerySnapshot>;
  reportError(
    error: unknown,
    libraryID: number,
    loadedSnapshot?: FigureGallerySnapshot,
    context?: GalleryLibraryLoadContext,
  ): void;
  setControlsDisabled(disabled: boolean): void;
  showLoading(): void;
}

export interface GalleryLibraryLoadContext {
  background: boolean;
}

export interface GalleryLibraryLoadOptions {
  background?: boolean;
  beforeCommit?: () => void;
}

/**
 * Serializes the visible state of overlapping gallery refreshes without
 * serializing their underlying I/O. Superseded requests may finish, but only
 * the newest request is allowed to mutate the view.
 */
export class GalleryLibraryLoadCoordinator<FilterOptions> {
  private readonly activeForegroundLoads = new Set<number>();
  private pendingLoad?: PendingGalleryLoad;
  private requestID = 0;

  constructor(private readonly port: GalleryLibraryLoadPort<FilterOptions>) {}

  public async load(
    libraryID: number,
    loadOptions: GalleryLibraryLoadOptions = {},
  ): Promise<boolean> {
    if (!Number.isInteger(libraryID)) return false;
    const context: GalleryLibraryLoadContext = {
      background: loadOptions.background === true,
    };
    const requestID = ++this.requestID;
    const pendingLoad: PendingGalleryLoad = { requestID, updates: [] };
    this.pendingLoad = pendingLoad;
    let loadedSnapshot: FigureGallerySnapshot | undefined;
    if (!context.background) {
      this.activeForegroundLoads.add(requestID);
      this.port.setControlsDisabled(true);
      this.port.showLoading();
    }

    try {
      const snapshot = await this.port.loadSnapshot(libraryID);
      loadedSnapshot = snapshot;
      pendingLoad.snapshot = snapshot;
      for (const update of pendingLoad.updates) update(snapshot);
      pendingLoad.updates.length = 0;
      if (!this.canCommit(requestID, snapshot.libraryID)) return false;
      const filterOptions = await this.port.buildFilterOptions(snapshot);
      if (!this.canCommit(requestID, snapshot.libraryID)) return false;
      loadOptions.beforeCommit?.();
      this.port.commit(snapshot, filterOptions, context);
      return true;
    } catch (error) {
      if (requestID === this.requestID) {
        this.port.reportError(error, libraryID, loadedSnapshot, context);
      }
      return false;
    } finally {
      if (this.pendingLoad === pendingLoad) this.pendingLoad = undefined;
      const releasedForeground = this.activeForegroundLoads.delete(requestID);
      if (releasedForeground && !this.activeForegroundLoads.size) {
        this.port.setControlsDisabled(false);
      }
    }
  }

  public cancel(): void {
    this.requestID++;
    this.pendingLoad = undefined;
    if (this.activeForegroundLoads.size) {
      this.activeForegroundLoads.clear();
      this.port.setControlsDisabled(false);
    }
  }

  public updatePendingSnapshot(
    update: (snapshot: FigureGallerySnapshot) => void,
  ): void {
    const pendingLoad = this.pendingLoad;
    if (!pendingLoad || pendingLoad.requestID !== this.requestID) return;
    if (pendingLoad.snapshot) update(pendingLoad.snapshot);
    else pendingLoad.updates.push(update);
  }

  private canCommit(requestID: number, libraryID: number): boolean {
    return (
      requestID === this.requestID && this.port.isSelectedLibrary(libraryID)
    );
  }
}

interface PendingGalleryLoad {
  requestID: number;
  snapshot?: FigureGallerySnapshot;
  updates: Array<(snapshot: FigureGallerySnapshot) => void>;
}
