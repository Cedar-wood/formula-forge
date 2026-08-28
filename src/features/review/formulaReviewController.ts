import { config } from "../../../package.json";
import { ZoteroMainTab } from "../../platform/zotero/mainTab";
import { getString } from "../../utils/locale";

const MENU_ID = `${config.addonRef}-open-formula-review`;
const TAB_TYPE = `${config.addonRef}-formula-review`;

export class FormulaReviewController {
  private readonly tab: ZoteroMainTab;
  private started = false;

  constructor(
    private readonly window: Window,
    private readonly requestFocus: (entryID: string) => void,
  ) {
    this.tab = new ZoteroMainTab(window, {
      contentURL: `chrome://${config.addonRef}/content/review/index.html?v=${Date.now()}`,
      iconName: `${config.addonRef}-formula-review`,
      iconURL: `chrome://${config.addonRef}/content/icons/favicon.png`,
      title: getString("review-title"),
      type: TAB_TYPE,
    });
  }

  public start(): void {
    if (this.started) return;
    this.started = true;
    const popup = this.window.document.querySelector(
      "#menu_ToolsPopup",
    ) as XUL.MenuPopup | null;
    if (!popup) return;
    ztoolkit.Menu.register(popup, {
      commandListener: () => this.open(),
      icon: `chrome://${config.addonRef}/content/icons/favicon.png`,
      id: MENU_ID,
      label: getString("review-menu-open"),
      tag: "menuitem",
    });
  }

  public open(entryID?: string): void {
    if (entryID) this.requestFocus(entryID);
    this.tab.open();
  }

  public dispose(): void {
    this.window.document.getElementById(MENU_ID)?.remove();
    this.tab.dispose();
    this.started = false;
  }
}
