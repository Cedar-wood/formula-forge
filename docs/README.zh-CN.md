# Formula Forge

在 Zotero 中提取 PDF 里的图、表和公式。

[English](../README.md) | [简体中文](README.zh-CN.md) | [Italiano](README.it-IT.md) | [Русский](README.ru-RU.md) | [日本語](README.ja-JP.md) | [Español](README.es-ES.md)

Formula Forge 可检测 PDF 中的图、表、独立公式、说明和表格脚注。PDF 读取、渲染和版面检测均在本机完成，所需模型已内置在插件中。

## 项目身份

Formula Forge 是采用独立身份的 AGPL-3.0-or-later 衍生插件。它使用独立的插件 ID、显示名称、偏好设置、结果目录和凭证命名空间，可以与原版同时安装。完整的上游署名见英文主 README；上游渠道不是 Formula Forge 的下载、更新或问题反馈渠道。

## 功能

- 在本机分析 PDF，不上传页面，也不在运行时下载模型。
- 在阅读器专用侧栏中查看结果、组合选择有结果的类型筛选，并跟踪分析进度。
- 复制、保存或贴出图片，修改说明，或在按 PDF 页面比例调整的窗口中校正裁图区域；跳转到 PDF 页面，添加到笔记或删除结果。
- 在“Formula Forge 图表库”中集中浏览多篇文献的结果。新安装默认使用“Zotero 文献 → PDF 附件 → 页码”的文献树；已经明确选择过的瀑布流和文献分栏会继续保留。标题相同但 Zotero key 不同的文献不会合并，同一文献的多个 PDF 也会分别列出。树节点显示结果/审核状态数量和本地图片空间，右侧网格只显示当前节点范围。
- 图、表和公式卡片采用统一选择状态。单项可复制或另存私有仓库中的原始 PNG、复制来源、打开原 PDF；所选结果还可导出为 STORE 模式 ZIP，最多 1,000 项且原始图片不超过 256 MiB，并附带 SHA-256 清单。只有人工批准的公式会写入 `.tex`；未批准公式只导出 PNG 和状态。
- 批量分析选中的文献条目或 PDF 附件，并可将结果写入笔记或 Zotero 标注。
- 安装 Zotero PDF Translate 后翻译结果说明。
- 可选使用用户自备密钥（BYOK）的 OpenAI-compatible 或 Anthropic profile 识别公式 LaTeX。可直接在图表库或公式审核队列中勾选公式并批量识别，任务支持进度和取消；实际只处理所选且仍无 LaTeX 的公式，每次请求前还会重新验证结果。独立识别会分别生成候选；模型审核只能给出接受、拒绝、弃权或修订建议，最终批准权始终属于人工。审核工作台按“文献 → PDF → 页码 → 公式”组织，显示稳定的 PDF 内审核号和独立的论文原文编号，并支持 CodeMirror 人工编辑与 KaTeX 预览。
- 设置页可按需扫描私有结果仓库，按资料库、文献和 PDF 统计空间，并把可安全维护的候选与损坏/未知文件分开诊断。Reader 单条结果、图表库单张卡片或当前多选、整篇文献、整份 PDF，以及用户明确勾选的已验证候选都可移入保留 30 天的回收区；恢复时不会覆盖已经重新分析出的数据。
- 创建带嵌入式 PNG 的 Zotero 笔记，点击图片可返回源 PDF。
- 可选将本地结果镜像为 Zotero 图片标注，以便同步和兼容其他插件。
- 界面支持英语、简体中文、意大利语和俄语。

## 环境要求

- Zotero 10。
- 当前仓库本地构建的 `build/formula-forge.xpi`。
- 仅公式 OCR 需要网络连接、兼容的模型 endpoint 和用户自己的厂商 API 密钥（BYOK）。

不需要 Java 或 `pdffigures2.jar`。

## 安装

1. 在仓库根目录运行 `npm run build`，找到 `build/formula-forge.xpi`。
2. 在 Zotero 中打开“工具 > 插件”，选择“从文件安装插件”，然后选择 XPI。
3. 如果 Zotero 提示，请重启应用。

Formula Forge 当前没有自动更新渠道。Zotero 10 要求安装清单包含 `update_url`，因此 XPI 使用保留且不可路由的占位地址 `https://formula-forge.invalid/update.json`；该地址不发布更新清单。新版本需要在审核源码并备份本地数据后手动安装。

## 功能入口

- **PDF 阅读器：** 打开 PDF，点击左侧栏中的 Formula Forge 图标，再选择“解析图、表和公式”。
- **图表库：** 打开“工具 > Formula Forge 图表库”，使用默认文献树浏览结果，或切换到两种旧布局。勾选卡片后可只识别其中尚未转换的公式，也可复制/另存单张 PNG，或把所选结果导出为 ZIP；双击卡片可打开源 PDF。
- **批量处理：** 在文库中选中文献条目或 PDF 附件，右键打开 `Formula Forge >`，可进行分析、写入笔记或创建标注。
- **Formula Review（公式审核）：** 打开“工具 > Formula Review”，未识别公式也会进入队列；可先勾选一部分批量转换，再按文献/PDF/页码导航并筛选待审核、需修订、已批准、已拒绝或已失效的案件。工作台可显示全部候选、人工编辑 LaTeX、复制公式截图或编辑器当前文本，并保存人工批准或拒绝。“审核 #N”是 PDF 内稳定序号，“原文编号”来自检测结果，不会被人工说明覆盖。
- **设置：** 打开 Formula Forge 设置页，可管理内置模型、标注同步、OpenAI-compatible/Anthropic 公式 profile，以及按需本地空间统计和回收/恢复，也可直接打开图表库。“转换已有公式”仍是全库兜底入口；日常定向转换建议直接在图表库或公式审核页勾选执行。

## 隐私

PDF 解析、渲染、版面检测和本地结果存储均留在当前设备。30 天回收区同样只保存在本机；除非另行开启标注镜像，本地结果不会使用 Zotero Sync。图片复制、另存和 ZIP 导出直接读取已保存的 PNG，ZIP 清单不包含绝对路径、凭证、厂商原始响应或图片 Base64。

公式 OCR 为可选功能。profile 验证和公式任务会访问用户配置的 endpoint；识别时只发送公式 PNG 裁图，不发送整页 PDF，模型审核还会发送选中的候选。profile 元数据只保存 `credentialRef`，绝不保存密钥正文。插件只有在 Zotero 安全凭证设施通过实际写入和回读验证后才持久化密钥，否则仅保存在当前会话内存中，重启后需要重新输入。Formula Forge 使用独立的 `extensions.zotero.formulaforge` 偏好分支、`formula-forge/results` 结果目录和凭证命名空间，启动时不会自动读取或迁移原版配置。调用可能产生厂商费用。

## 文档

- [插件介绍与 beta.12 发布说明](PLUGIN_INTRODUCTION.zh-CN.md)
- [架构说明](ARCHITECTURE.md)
- [依赖与许可证审计](DEPENDENCY_AUDIT.md)
- [AGPL-3.0-or-later 许可证](../LICENSE)
