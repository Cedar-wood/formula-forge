# Formula Forge Android（轻量版骨架）

此目录是 Kotlin/Jetpack Compose 原生宿主，只实现移动端审阅闭环：

- 通过 Android Storage Access Framework 导入公式图片；
- 打开 PDF，按页码和归一化矩形裁取一个区域后发起识别；
- 配置 OpenAI-compatible 或 Anthropic profile，密钥只经 Android Keystore 加密保存；
- 模型识别、独立复识别与模型审核只产生候选或建议，只有人工操作能批准；
- 安全导入/导出 `review-task` 或 `final-results` `.zfig` 包。

明确不包含整篇 PDF 自动检测、DocLayout/ONNX、后台批处理、账号、云同步和 Zotero 数据库直读。PDF 原文、API 密钥、请求体、图片 Base64 和厂商原始响应不会进入日志或 `.zfig`。

## 独立产品身份

- 显示名为 `Formula Forge`，`applicationId` 与 namespace 均为 `org.formulaforge.android`；
- Provider 主密钥使用独立 Keystore alias `formula-forge-provider-master-v1`，密文与 profile 也使用 Formula Forge 专属 SharedPreferences；
- 导出的 `.zfig` generator 固定为 `formula-forge-android/0.1`，不会伪装成原版 Zotero Figure 客户端。

## 目录边界

- `domain/`：可测试的案件状态机、profile 与请求模型。
- `provider/`：固定协议适配器；不接受任意 Header、JSON 模板或运行时脚本。
- `security/`：Keystore 主密钥和应用私有密文存储。
- `source/`：图片解码与单页 PDF 区域光栅化。
- `zfig/`：与桌面 schema v1 对齐的 ZIP 导入导出和安全限制。
- `MainActivity` / `AndroidAppViewModel`：SAF 入口、profile 编辑和人工审核队列的 Compose 壳。

## 构建状态

当前机器没有 Android SDK、Gradle wrapper、模拟器或真机工具链，因此本目录**尚未在本会话中编译或运行**。版本固定在 JDK 17、compile/target SDK 35、min SDK 26；在具备 Android Studio/SDK 的环境中执行：

```text
cd apps/android
gradle :app:testDebugUnitTest :app:assembleDebug
```

当前审阅仓库为进程内实现，应用退出前应导出 `review-task.zfig`；应用私有的断点恢复仓库是进入真机 beta 前的明确门禁，不应把此骨架描述成已满足后台恢复。

发布前还必须完成：4 GB RAM 真机上连续 100 次图片/PDF 区域识别，系统文件选择器权限恢复，Keystore 锁屏/重启恢复，网络取消/429/503，以及恶意 `.zfig`（路径穿越、超限、哈希错误、重复项）测试。

## 协议约定

OpenAI-compatible endpoint 是完整的 chat-completions URL；Anthropic endpoint 是完整的 messages URL。endpoint 不允许用户信息、query 或 fragment，密钥必须单独输入。只允许 HTTPS；仅 `localhost`、`127.0.0.1` 和 `::1` 可使用 HTTP。同源重定向最多三次，跨 origin 重定向永远不会携带认证信息。

`final-results` 导出要求选中候选具有人工 `accept` 记录；`review-task` 可携带 provisional 候选。导入冲突应由上层保留双方并重新进入人工队列，本骨架不会静默覆盖已有案件。
