# Formula Forge — desktop companion

这是 Windows/macOS 独立版的可审查工程骨架。它先落实跨端产品最容易出错的边界：本地文件授权、Zotero Local API 只读访问、缓存隔离、系统凭证和 `.zfig` 安全交接。公式布局检测、模型调用和完整审核 UI 会在插件 MVP 稳定并提取共享核心后接入。

## 独立产品身份

- 显示名为 `Formula Forge`，Tauri identifier 为 `org.formulaforge.desktop`；
- Rust package/crate 分别为 `formula-forge-desktop` 和 `formula_forge_desktop_lib`；
- Provider 密钥使用独立系统凭证 service `org.formulaforge.desktop/provider-api`，不会自动查询原版应用的凭证项。

## 当前能力

- 原生文件选择器导入 PDF。Rust 后端验证扩展名、普通文件、2 GiB 上限和 PDF 文件头，流式计算 SHA-256，再原子迁入应用数据目录。前端无法指定任意读取路径。
- 固定访问 `http://127.0.0.1:23119/api/` 的 Zotero 10 Local API。客户端只实现 GET、禁止重定向、不发送 Zotero 数据库凭证，并限制响应为 8 MiB。
- Local API 结果先裁剪为附件元数据，再写入 SQLite；缓存主键包含响应中的 `Zotero-Server-ID`，不会跨 Zotero 实例复用。
- `.zfig` 由原生选择器导入。后端检查 ZIP 路径穿越、符号链接、压缩方法、压缩炸弹上限、重复/未引用条目、schema、SHA-256、PNG、公式案件引用和 `final-results` 人工批准记录。导出只复制应用已验证的包，默认拒绝覆盖已有文件。
- `CredentialStore` 抽象由 `keyring` 的系统后端实现：Windows 使用 Credential Manager，macOS 使用 Keychain。命令只提供保存、存在性检查和删除，不提供密钥回显；SQLite schema 没有凭证字段。
- 最小前端用于验证上述入口和数据流，不声称已经包含完整公式工作台。

应用不会读取 `zotero.sqlite`，也不会直接写入 Zotero。首版伴侣结果通过 `.zfig` 与 Zotero 插件交接。

## 工程结构

```text
apps/desktop/
  src/                         最小 Vite/TypeScript 壳
  src-tauri/
    capabilities/main.json    Tauri 最小能力集
    migrations/               SQLite schema
    src/commands.rs            窄 IPC 命令面
    src/files.rs               PDF/.zfig 文件边界
    src/zfig.rs                .zfig 防御性校验
    src/zotero.rs              只读 Local API 客户端
    src/database.rs            元数据与分区缓存
    src/credentials.rs         系统凭证抽象
```

更详细的信任边界见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，平台验收项见 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md)。

## 本地开发

需要：

- Node.js 20 或更新版本；
- Rust 1.77.2 或更新版本以及 Tauri 2 对应的系统依赖；
- Windows 10/11 的 Microsoft C++ Build Tools、WebView2（生成 MSI 还需要 VBSCRIPT 可选功能），或 macOS 12+ 的 Xcode Command Line Tools；
- 运行中的 Zotero 10，并在高级设置中启用 Local API，才能验证伴侣入口。

```powershell
cd apps/desktop
npm install
npm run build
npm run tauri:dev
```

Rust 静态门禁：

```powershell
cd apps/desktop/src-tauri
cargo fmt --check
cargo check --all-targets
cargo clippy --all-targets -- -D warnings
```

安装包必须分别在目标系统生成和签名：Windows 生成 MSI/NSIS，macOS 生成 DMG/App Bundle 并执行签名与 notarization。不能用单一平台的 `cargo check` 代替双平台实机验证。

本次实现已在当前 Windows 主机完成前端 `tsc --noEmit` 与 Vite 生产构建；依赖锁定在 `package-lock.json`。当前主机没有 `cargo`/`rustc`，因此 Rust 后端、MSI/NSIS、macOS App/DMG 仍属于明确的外部工具链门禁，不能视为已发布安装包。

`build.rs` 会在 Cargo 输出目录生成一个最小占位 ICO，使 Windows 静态构建不依赖未提交的二进制资源；正式发布前必须用经过设计审查的 Windows/macOS 全尺寸图标集替换它。

## 明确未实现

- MuPDF/DocLayout ONNX 的本地整篇检测与公式裁图；
- OpenAI-compatible/Anthropic 的共享 Provider 工作流；
- CodeMirror/KaTeX 完整审核工作台；
- Zotero Local API 写回、直接数据库访问或隐式同步；
- 自动更新、代码签名、崩溃报告和遥测；
- Android 构建。

这些能力应从已验证的插件核心按“领域/Provider/PDF 布局/审核 UI”四层提取，避免本目录复制出第二套协议实现。
