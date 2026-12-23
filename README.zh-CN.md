<div align="center">
<a href="README.md">English</a> · <a href="README.de.md">Deutsch</a> · <a href="README.es.md">Español</a> · <b>简体中文</b> · <a href="README.zh-TW.md">繁體中文</a><br/>
<h1>Ctx-Zipper — 面向 LM Studio 本地 LLM 的就地上下文压缩插件</h1><hr/>
<b>双插件方案中的压缩半边。</b>`ai_toolbox` 提供工具（117 个）；本插件接管预测循环，<b>就地</b>压缩上下文，让对话在触及上下文上限之后仍能继续。<br/>可逆压缩 · 安全切点绝不拆散工具对 · KV 缓存友好的分块摘要 —— 完全本地，无需云端。
<br/><a href="#"><img src="https://img.shields.io/badge/version-v0.1.7-2f80ed?style=plastic" alt="version v0.1.7"/></a> <a href="#独立运行仅本插件"><img src="https://img.shields.io/badge/tools-2%20offered-7c3aed?style=plastic" alt="提供 2 个工具 —— recall 与 usage 随真实会话提供"/></a> <a href="#"><img src="https://img.shields.io/badge/tests-239%20green%20%C2%B7%2024%20suites-3fb950?style=plastic" alt="tests 239 green · 24 suites"/></a> <a href="#"><img src="https://img.shields.io/badge/LM%20Studio-plugin-e84393?style=plastic" alt="LM Studio 插件"/></a> <a href="LICENSE"><img src="https://img.shields.io/github/license/TheRealCrunch3r/ai-toolbox-ctx-zipper?style=plastic" alt="license MIT (live-verified from LICENSE)"/></a> <a href="#"><img src="https://img.shields.io/badge/runtime-Node%20%E2%89%A5%2020-83cd29?style=plastic&logo=node.js" alt="runtime Node ≥ 20"/></a><br/>
<b>文档：</b><a href="DOCUMENTATION.md">Documentation</a> · <a href="QUICK_START.md">Quick Start</a> · <a href="ARCHITECTURE.md">Architecture</a> · <a href="SETTINGS_REFERENCE.md">Settings Reference</a> · <a href="CHANGELOG.md">Changelog</a><br/>
<a href="CONTRIBUTING.md">Contributing</a> · <a href="SECURITY.md">Security</a> · <a href="GLOSSARY.md">Glossary</a><br/>
<br>
<b>🚀 轻松安装：</b><code>npm run install-plugin  (lms dev --install -y)</code> 或将 <b>dist/</b> 文件夹复制到 LM Studio 插件目录<br/>
</div>

`v0.1.7` · `239 项测试全绿（24 个文件）` · `5 种语言` · `MIT` · `Node 20+` · [`ai_toolbox` v1.9.31](https://github.com/TheRealCrunch3r/ai-toolbox) 的伴侣插件

## 亮点

- **就地压缩，让对话保持存活** —— 提示词在上下文上限之外继续被压缩；安全切点绝不拆散工具请求与其结果，摘要对 KV 缓存友好。
- **逐字 Pin 通道（`📌 PIN:`）** —— 常设规则以*字节精确*的方式进入每个提示词，不受任何摘要调用影响。
- **`zipper_recall` 检索工具** —— 模型可在轮次中途搜索本对话已卸载的归档，而不必寄望每帖的词汇巧合。
- **附件事实表 + `get_context_usage`** —— 每个附件在首次出现时提炼为逐字事实（数字、路径、标识符）并按内容哈希缓存；压缩之后模型仍保有这些事实，并可询问插件其上下文窗口实际已用多少。
- **结构化状态 + never-refetched 遥测** —— 整合笔记保留决策/路径/悬而未决的问题；插件并测量哪些卸载内容真正回到了上下文。
- **开箱即用的经验调优** —— 可配置的工具预算预留（`toolReservePercent`）加滚动式压缩结果日志（JSONL），让阈值按模型以真实数字校准；环境盲文表盘在横幅上实时显示摘要进度。
- **# 命令（`#compact` `#compress` `#usage`）** —— 按需强制压缩与实测窗口报告，均在本地完成、不调用模型：每个数字都是本轮实测值，或是诚实的拒绝——绝非估算。

## 在方案中的角色

- `pullHistory()` 交付聊天历史的**副本**；本插件决定实际送达模型的内容（`source.respond` / `source.act`）。UI 仍显示每条消息——只有提示词被缩短。这让"撞墙后继续"成为可能，不同于 ai_toolbox 的观察模式（ContextGuard）。
- 安全切点绝不拆散工具请求与其结果；尾部以**令牌**而非消息计数预算；分块摘要带内容哈希缓存 + 稳定前缀（KV 缓存友好）。

## 拆分的具体理由——为什么是两个包

LM Studio 核心禁止在同一插件内同时存在 tools-provider 与 `predictionLoopHandler`（启动崩溃，21.08 已验证）。因此工作被分开：

**本插件（Ctx-Zipper）：**SDK 钩子 `predictionLoopHandler` 在生成循环的每次迭代都会触发——包括运行中的工具轮次之间穿插的模型调用。只有在那里，压缩才能在会话*内部*生效，先于宿主在窗口上限处的硬性停止（证据 LOG_1：128,247 / 130,205 / 131,855 令牌处的 FULL STOP）。除自带的两个工具（`zipper_recall` 与 `get_context_usage`，仅在真实工具会话存在时随同提供）之外，本插件不提供任何工具——`startToolUseSession` 在运行时透传外部工具。

**ai_toolbox：**提供工具 schema（实测：6 个 schema = +64,725 字符 ≈ 17–18k 估计令牌的纯开销），用 governor 限制单个超大工具结果（形状保持、共享轮次预算），并将精确的开销密度投影进其门槛阈值（90% 而非 95%）。TIER-2 管理回退路径。

自 13.12 起，循环还会将**实测令牌数**发布到带时间戳的中继文件（精确计数桥），因此只要安装了本插件，ai_toolbox 的守卫就运行在实测数字上——其估算流程仅作为独立运行时的回退方案。

## 独立运行（仅本插件）

没有 ai_toolbox 时，这是一个功能完整的独立上下文压缩器：安全切点绝不拆散工具请求/结果、尾部按令牌逐字预算、报错响亮而非静默裁剪。不需要工具的用户也能获得全部特性。

搭配任意来源的工具时，相对双插件方案仍有两点限制：

1. **没有精细 governor：**`maxToolResultTokens` 只能粗略覆盖单个超大结果；形状保持与共享轮次预算来自 ai_toolbox。
2. **阈值诚实内置：**自精确计数二期（13.12）起，测量通过 SDK 模板接口（`applyPromptTemplate({ toolDefinitions })`，已对照 SDK 1.5.0 验证）精确计入所提供的工具 schema——无需投影常数，也无需 `toolSchemaReserveTokens`。若聊天模板拒绝定义，数字会被标记为 schema-blind（连续第三次拒绝时发出醒目的橙色警告），此时采用保守预留——绝不静默少报。

## 推荐设置（qwen3.8-27b@q4_k_m，128k 窗口）

**范围（自 11.12 起）：**每个字段都以**应用级全局**注册（`withGlobalConfigSchematics`，ai_toolbox Option-A 模式）——所有聊天与重启共用一个值，经 `getGlobalPluginConfig` 读取。旧版按聊天注册的已存值不会迁移；各字段以默认值起步，直到再次修改。

全部八个字段的取值范围、默认值与建议 → **[SETTINGS_REFERENCE.md](SETTINGS_REFERENCE.md)**。核心数字：`triggerPercent` **0.6** · `keepRecentTokens` **6000** · `chunkTokens` **16000** · `stagedCompaction` **开** · `maxToolResultTokens` **4000–8000** · `vaultPath` 为空（可选磁盘归档）· `showStatus` / `showStats` **开**。

## 可逆压缩
流水线保持单一顺序：**先归档、再卸载、最后摘要。**每一阶段写入下一阶段要读的内容——即使聊天早已超出其窗口，也始终可以恢复。
1. **逐字存档**（`archiveStore`）：每条被压缩的消息追加到插件数据区下的 JSONL 日志（`.context-zipper-archive\`），按 `index`/`seq` 去重。该日志是撤销与恢复的唯一真相来源；损坏或不兼容的条目会被丢弃，绝不混入聊天。
2. **工具卸载**（`toolOffload`）：超过 8000 字节的工具结果在测量之前离开上下文——写入 `<hash>.txt`，原位替换为带预览的指针。内容哈希即文件名：相同内容合并为一份副本，两个读取相同字节的不同聊天共享同一文件而非重复存储。
3. **摘要**（`compaction`）：只摘要经过存档与卸载后幸存的内容，并以实际将发送的内容为基准测量——于是"这为什么还被压缩？"不再是一个值得追问的问题。

**保留策略：**卸载存储（.context-zipper-offload\）上限 50 MiB；下一次写入超限时，`mtime` 最旧的文件最先退出，且每次移除都会记录日志（服务器日志中的 `Retention:`）而非无声消失。逐字转录存档对每个对话同样带 50 MiB 上限——但其记录是"实际说过什么"的唯一逐字副本，超限存储绝不裁剪：该聊天的归档暂停，状态行报告 `archive paused at the 50-MiB cap`，直到重新降至上限之下。完整行为说明 → [DOCUMENTATION.md](DOCUMENTATION.md)。

## 快速上手（2 分钟）

1. **安装**——从本仓库运行 `npm run install-plugin`，或将构建产物复制到 LM Studio 插件目录
2. **配置**——默认值即推荐预设；仅在需要磁盘归档时设置 `vaultPath` → [QUICK_START.md](QUICK_START.md)
3. **聊天**——长会话接近窗口上限时，观察统计脚注与压缩状态行

## 开发

```bat
npm install
npx lms dev            :: 开发模式 / 安装
npm run typecheck      :: tsc --noEmit
npm run lint           :: eslint src
npm test               :: vitest — 24 个文件 / 239 项测试全绿
```

门禁纪律在本仓库：typecheck · lint · build · vitest（24 个文件 / 239 项测试）。大型跨插件回归正典仍由 ai_toolbox 承担。

## 验证清单（双插件运行"GO"之前）

1. 服务器日志出现 `Tool use session: opened=true tools=N`，**N > 0** 且 N ≈ ai_toolbox 活动工具数（证明 `startToolUseSession` 透传外部工具——实验性 API）。
2. 小型 agent 循环在压缩后存活，无工具配对错误（`isSafeCut`）。
3. SDK ^1.5.0（本插件）与 ai_toolbox（^1.5.0）并存启动不冲突。

## 二期（在线验证之后，仅在必要时）

- `toolBudget()` 预留的配置覆盖——由 ai_toolbox 的精确开销测量而非 25% 估计驱动；可用时经 `ai_toolbox.contextualizedTools` 提供。
- 对齐 governor 语义（ai_toolbox `contextGuardToolResultCap` ↔ 此处 `maxToolResultTokens`）。

## 发布说明

版本历史 → [RELEASE_NOTES.md](RELEASE_NOTES.md) · Keep-a-Changelog 格式的详细日志 → [CHANGELOG.md](CHANGELOG.md)。最新：**v0.1.7**（23.12）—— 被截断的工具调用 JSON（`SyntaxError: Unterminated string in JSON…`）现在表述为截断而非连接中断：terminated 正则不再匹配「Unterminated」中的「terminated」，专门的 `SyntaxError` 分支以诚实措辞吞下该错误。v0.1.6 一线带来更新检查（一次性聊天内提示）、代理对安全截断（`safeSlice`）与 `#` 命令前缀。完整细节见 CHANGELOG.md。