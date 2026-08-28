import { invoke } from "@tauri-apps/api/core";
import "./style.css";
import type {
  AppInfo,
  CommandError,
  DocumentRecord,
  ZfigPackageRecord,
  ZoteroAttachment,
  ZoteroAttachmentPage,
  ZoteroProbe,
} from "./types";

const app = document.querySelector<HTMLDivElement>("#app");
if (!app) throw new Error("Application root is missing");

app.innerHTML = `
  <header class="hero">
    <div>
      <p class="eyebrow">Formula Forge</p>
      <h1>公式审阅工作台</h1>
      <p class="lede">桌面端边界壳：本地 PDF、只读 Zotero Local API 与 .zfig 安全交接。</p>
    </div>
    <output id="health" class="status" aria-live="polite">正在连接本地后端…</output>
  </header>

  <main>
    <section class="card" aria-labelledby="pdf-heading">
      <div class="section-heading">
        <div><span class="step">01</span><h2 id="pdf-heading">本地 PDF</h2></div>
        <button id="import-pdf" type="button">选择并导入 PDF</button>
      </div>
      <p>文件由原生选择器授权，后端检查类型、大小和 PDF 头后复制到应用数据目录。</p>
      <ul id="documents" class="records"><li class="empty">尚未导入文档</li></ul>
    </section>

    <section class="card" aria-labelledby="zotero-heading">
      <div class="section-heading">
        <div><span class="step">02</span><h2 id="zotero-heading">Zotero 10 伴侣入口</h2></div>
        <div class="actions">
          <button id="probe-zotero" type="button">探测 Local API</button>
          <button id="list-zotero" type="button" disabled>读取附件</button>
        </div>
      </div>
      <p>只访问 <code>127.0.0.1:23119/api</code> 的 GET 接口；缓存严格按 <code>Zotero-Server-ID</code> 分区。</p>
      <output id="zotero-status" class="inline-status" aria-live="polite">尚未连接 Zotero</output>
      <ul id="attachments" class="records"><li class="empty">尚未读取附件</li></ul>
    </section>

    <section class="card" aria-labelledby="zfig-heading">
      <div class="section-heading">
        <div><span class="step">03</span><h2 id="zfig-heading">.zfig 任务交接</h2></div>
        <button id="import-zfig" type="button">导入 .zfig</button>
      </div>
      <p>导入时校验 ZIP 路径、大小、条目白名单、SHA-256、案件状态和人工批准约束。</p>
      <ul id="packages" class="records"><li class="empty">尚无任务包</li></ul>
    </section>

    <section class="card compact" aria-labelledby="credential-heading">
      <div class="section-heading">
        <div><span class="step">04</span><h2 id="credential-heading">系统凭证</h2></div>
      </div>
      <p>API 密钥只交给 Windows Credential Manager 或 macOS Keychain；界面和 SQLite 均不回显密钥。</p>
      <form id="credential-form" autocomplete="off">
        <label>Profile ID<input id="profile-id" name="profileId" pattern="[A-Za-z0-9][A-Za-z0-9_-]{0,127}" required /></label>
        <label>API Key<input id="credential" name="credential" type="password" minlength="1" maxlength="16384" required /></label>
        <button type="submit">安全保存</button>
        <button id="delete-credential" class="secondary" type="button">删除凭证</button>
      </form>
      <output id="credential-status" class="inline-status" aria-live="polite"></output>
    </section>
  </main>

  <footer>当前实现是跨端工程骨架；公式检测与模型工作流将在共享核心接入后启用。</footer>
`;

const health = element<HTMLOutputElement>("health");
const documentsElement = element<HTMLUListElement>("documents");
const packagesElement = element<HTMLUListElement>("packages");
const attachmentsElement = element<HTMLUListElement>("attachments");
const zoteroStatus = element<HTMLOutputElement>("zotero-status");
const credentialStatus = element<HTMLOutputElement>("credential-status");
const listZoteroButton = element<HTMLButtonElement>("list-zotero");
let zoteroServerId: string | undefined;

void initialize();

element<HTMLButtonElement>("import-pdf").addEventListener("click", () => {
  void runButtonAction("import-pdf", async () => {
    await invoke<DocumentRecord | null>("import_local_pdf");
    await refreshDocuments();
  });
});

element<HTMLButtonElement>("probe-zotero").addEventListener("click", () => {
  void runButtonAction("probe-zotero", async () => {
    const probe = await invoke<ZoteroProbe>("probe_zotero_local_api");
    zoteroServerId = probe.serverId;
    listZoteroButton.disabled = false;
    zoteroStatus.textContent = `已连接 · Server ${shortId(probe.serverId)} · API v${probe.apiVersion}`;
  });
});

listZoteroButton.addEventListener("click", () => {
  void runButtonAction("list-zotero", async () => {
    const page = await invoke<ZoteroAttachmentPage>("list_zotero_attachments", {
      request: {
        limit: 50,
        preferCache: false,
        serverId: zoteroServerId,
        start: 0,
      },
    });
    zoteroServerId = page.serverId;
    zoteroStatus.textContent = `${page.fromCache ? "缓存" : "实时"}读取 ${page.attachments.length} 个附件 · Server ${shortId(page.serverId)}`;
    attachmentsElement.replaceChildren(
      ...page.attachments.map((attachment: ZoteroAttachment) =>
        record(
          attachment.data.title || attachment.data.filename || attachment.key,
          [attachment.data.contentType, attachment.data.linkMode]
            .filter(Boolean)
            .join(" · "),
        ),
      ),
    );
    if (!page.attachments.length)
      showEmpty(attachmentsElement, "没有匹配的附件");
  });
});

element<HTMLButtonElement>("import-zfig").addEventListener("click", () => {
  void runButtonAction("import-zfig", async () => {
    await invoke<ZfigPackageRecord | null>("import_zfig_package");
    await refreshPackages();
  });
});

element<HTMLFormElement>("credential-form").addEventListener(
  "submit",
  (event) => {
    event.preventDefault();
    void runButtonAction("credential-form", async () => {
      const profileId = element<HTMLInputElement>("profile-id").value;
      const credentialInput = element<HTMLInputElement>("credential");
      await invoke("store_provider_credential", {
        profileId,
        secret: credentialInput.value,
      });
      credentialInput.value = "";
      credentialStatus.textContent = "凭证已写入系统安全存储";
    });
  },
);

element<HTMLButtonElement>("delete-credential").addEventListener(
  "click",
  () => {
    void runButtonAction("delete-credential", async () => {
      const profileId = element<HTMLInputElement>("profile-id").value;
      await invoke("delete_provider_credential", { profileId });
      element<HTMLInputElement>("credential").value = "";
      credentialStatus.textContent = "凭证已删除";
    });
  },
);

async function initialize(): Promise<void> {
  try {
    const info = await invoke<AppInfo>("get_app_info");
    health.textContent = `${info.name} ${info.version} · 数据库 v${info.databaseSchemaVersion}`;
    health.classList.add("ok");
    await Promise.all([refreshDocuments(), refreshPackages()]);
  } catch (error) {
    showError(health, error);
  }
}

async function refreshDocuments(): Promise<void> {
  const documents = await invoke<DocumentRecord[]>("list_local_documents");
  documentsElement.replaceChildren(
    ...documents.map((document: DocumentRecord) =>
      record(
        document.originalName,
        `${formatBytes(document.sizeBytes)} · ${document.sha256.slice(0, 12)}…`,
      ),
    ),
  );
  if (!documents.length) showEmpty(documentsElement, "尚未导入文档");
}

async function refreshPackages(): Promise<void> {
  const packages = await invoke<ZfigPackageRecord[]>("list_zfig_packages");
  packagesElement.replaceChildren(
    ...packages.map((item: ZfigPackageRecord) => {
      const node = record(
        `${item.packageId} · ${item.purpose}`,
        `${item.entryCount} 条公式 · ${formatBytes(item.sizeBytes)}`,
      );
      const button = document.createElement("button");
      button.type = "button";
      button.className = "secondary small";
      button.textContent = "导出副本";
      button.addEventListener("click", () => {
        void runButton(button, async () => {
          await invoke("export_zfig_package", { id: item.id });
        });
      });
      node.append(button);
      return node;
    }),
  );
  if (!packages.length) showEmpty(packagesElement, "尚无任务包");
}

async function runButtonAction(
  id: string,
  action: () => Promise<void>,
): Promise<void> {
  const target = element<HTMLElement>(id);
  const button =
    target instanceof HTMLButtonElement
      ? target
      : target.querySelector<HTMLButtonElement>("button[type=submit]");
  if (!button) return;
  await runButton(button, action);
}

async function runButton(
  button: HTMLButtonElement,
  action: () => Promise<void>,
): Promise<void> {
  button.disabled = true;
  try {
    await action();
  } catch (error) {
    showError(health, error);
  } finally {
    button.disabled = false;
  }
}

function record(title: string, detail: string): HTMLLIElement {
  const item = document.createElement("li");
  const body = document.createElement("span");
  const strong = document.createElement("strong");
  const small = document.createElement("small");
  strong.textContent = title;
  small.textContent = detail;
  body.append(strong, small);
  item.append(body);
  return item;
}

function showEmpty(target: HTMLUListElement, message: string): void {
  const item = document.createElement("li");
  item.className = "empty";
  item.textContent = message;
  target.replaceChildren(item);
}

function showError(target: HTMLOutputElement, error: unknown): void {
  const commandError = error as CommandError;
  target.textContent =
    commandError.message || "操作失败，请检查本地服务和文件状态";
  target.classList.remove("ok");
  target.classList.add("error");
}

function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing element: ${id}`);
  return value as T;
}

function shortId(value: string): string {
  return value.length <= 12 ? value : `${value.slice(0, 12)}…`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}
