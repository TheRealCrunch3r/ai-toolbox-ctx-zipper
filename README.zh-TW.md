<div align="center">
<a href="README.md">English</a> · <a href="README.de.md">Deutsch</a> · <a href="README.es.md">Español</a> · <a href="README.zh-CN.md">简体中文</a> · <b>繁體中文</b><br/>
<h1>Ctx-Zipper — 面向 LM Studio 本地 LLM 的就地上下文壓縮外掛</h1><hr/>
<b>雙外掛方案中的壓縮半邊。</b>`ai_toolbox` 提供工具（117 個）；本外掛接管預測循環，<b>就地</b>壓縮上下文，讓對話在觸及上下文上限之後仍能繼續。<br/>可逆壓縮 · 安全切點絕不拆散工具對 · KV 快取友好的分塊摘要 —— 完全本地，無需雲端。
<br/><a href="#"><img src="https://img.shields.io/badge/version-v0.1.7-2f80ed?style=plastic" alt="version v0.1.7"/></a> <a href="#獨立運行僅本外掛"><img src="https://img.shields.io/badge/tools-2%20offered-7c3aed?style=plastic" alt="提供 2 個工具 —— recall 與 usage 隨真實會話提供"/></a> <a href="#"><img src="https://img.shields.io/badge/tests-239%20green%20%C2%B7%2024%20suites-3fb950?style=plastic" alt="tests 239 green · 24 suites"/></a> <a href="#"><img src="https://img.shields.io/badge/LM%20Studio-plugin-e84393?style=plastic" alt="LM Studio 外掛"/></a> <a href="LICENSE"><img src="https://img.shields.io/github/license/TheRealCrunch3r/ai-toolbox-ctx-zipper?style=plastic" alt="license MIT (live-verified from LICENSE)"/></a> <a href="#"><img src="https://img.shields.io/badge/runtime-Node%20%E2%89%A5%2020-83cd29?style=plastic&logo=node.js" alt="runtime Node ≥ 20"/></a><br/>
<b>文件：</b><a href="DOCUMENTATION.md">Documentation</a> · <a href="QUICK_START.md">Quick Start</a> · <a href="ARCHITECTURE.md">Architecture</a> · <a href="SETTINGS_REFERENCE.md">Settings Reference</a> · <a href="CHANGELOG.md">Changelog</a><br/>
<a href="CONTRIBUTING.md">Contributing</a> · <a href="SECURITY.md">Security</a> · <a href="GLOSSARY.md">Glossary</a><br/>
<br>
<b>🚀 輕鬆安裝：</b><code>npm run install-plugin  (lms dev --install -y)</code> 或將 <b>dist/</b> 資料夾複製到 LM Studio 外掛目錄<br/>
</div>

`v0.1.7` · `239 項測試全綠（24 個檔案）` · `5 種語言` · `MIT` · `Node 20+` · [`ai_toolbox` v1.9.31](https://github.com/TheRealCrunch3r/ai-toolbox) 的伴侶外掛

## 亮點

- **就地壓縮，讓對話保持存活** —— 提示詞在上下文上限之外繼續被壓縮；安全切點絕不拆散工具請求與其結果，摘要對 KV 快取友好。
- **逐字 Pin 通道（`📌 PIN:`）** —— 常設規則以*位元組精確*的方式進入每個提示詞，不受任何摘要呼叫影響。
- **`zipper_recall` 檢索工具** —— 模型可在輪次中途搜尋本對話已卸載的歸檔，而不必寄望每則訊息的詞彙巧合。
- **附件事實表 + `get_context_usage`** —— 每個附件在首次出現時提煉為逐字事實（數字、路徑、識別符）並依內容雜湊快取；壓縮之後模型仍保有這些事實，并可詢問外掛其上下文視窗實際已用多少。
- **結構化狀態 + never-refetched 遙測** —— 整合筆記保留決策/路徑/未決問題；外掛並測量哪些卸載內容真正回到了上下文。
- **開箱即用的實證調優** —— 可設定的工具預算預留（`toolReservePercent`）加滾動式壓縮結果日誌（JSONL），讓閾值按模型以真實數字校準；環境盲文表盤在橫幅上即時顯示摘要進度。
- **# 命令（`#compact` `#compress` `#usage`）** —— 按需強制壓縮與實測視窗報告，均在本地完成、不呼叫模型：每個數字都是本輪實測值，或是誠實的拒絕——絕非估算。

## 在方案中的角色

- `pullHistory()` 交付聊天歷史的**副本**；本外掛決定實際送達模型的內容（`source.respond` / `source.act`）。UI 仍顯示每則訊息——只有提示詞被縮短。這讓「撞牆後繼續」成為可能，不同於 ai_toolbox 的觀察模式（ContextGuard）。
- 安全切點絕不拆散工具請求與其結果；尾端以**令牌**而非訊息計數預算；分塊摘要帶內容雜湊快取 + 穩定前綴（KV 快取友好）。

## 拆分的具體理由——為什麼是兩個包

LM Studio 核心禁止在同一外掛內同時存在 tools-provider 與 `predictionLoopHandler`（啟動崩潰，21.08 已驗證）。因此工作被分開：

**本外掛（Ctx-Zipper）：**SDK 鉤子 `predictionLoopHandler` 在生成循環的每次迭代都會觸發——包括運行中的工具輪次之間穿插的模型呼叫。只有在那裡，壓縮才能在對話*內部*生效，先於宿主在視窗上限處的硬性停止（證據 LOG_1：128,247 / 130,205 / 131,855 令牌處的 FULL STOP）。除自帶的兩個工具（`zipper_recall` 與 `get_context_usage`，僅在真實工具會話存在時隨同提供）之外，本外掛不提供任何工具——`startToolUseSession` 在執行階段透傳外部工具。

**ai_toolbox：**提供工具 schema（實測：6 個 schema = +64,725 字元 ≈ 17–18k 估計令牌的純開銷），用 governor 限制單個超大工具結果（形狀保持、共享輪次預算），並將精確的開銷密度投影進其門檻值（90% 而非 95%）。TIER-2 管理回退路徑。

自 13.12 起，迴圈還會將**實測令牌數**發布到帶時間戳記的中繼檔案（精確計數橋），因此只要安裝了此外掛，ai_toolbox 的守衛就運行於實測數字——其估算流程僅作為獨立運行時的回退方案。

## 獨立運行（僅本外掛）

沒有 ai_toolbox 時，這是一個功能完整的獨立上下文壓縮器：安全切點絕不拆散工具請求/結果、尾端按令牌逐字預算、錯誤響亮而非靜默裁剪。不需要工具的使用者也能獲得全部特性。

搭配任意來源的工具時，相對雙外掛方案仍有兩點限制：

1. **沒有精細 governor：**`maxToolResultTokens` 只能粗略覆蓋單個超大結果；形狀保持與共享輪次預算來自 ai_toolbox。
2. **閾值誠實內建：**自精確計數二期（13.12）起，測量透過 SDK 模板介面（`applyPromptTemplate({ toolDefinitions })`，已對照 SDK 1.5.0 驗證）精確計入所提供的工具 schema——無需投影常數，也無需 `toolSchemaReserveTokens`。若聊天範本拒絕定義，數字會被標記為 schema-blind（連續第三次拒絕時發出醒目的橘色警告），此時採用保守預留——絕不靜默少報。

## 建議設定（qwen3.8-27b@q4_k_m，128k 視窗）

**範圍（自 11.12 起）：**每個欄位都以**應用程式層級全域**註冊（`withGlobalConfigSchematics`，ai_toolbox Option-A 模式）——所有聊天與重啟共用一個值，經 `getGlobalPluginConfig` 讀取。舊版按聊天註冊的已存值不會遷移；各欄位以預設值起步，直到再次修改。

全部八個欄位的取值範圍、預設值與建議 → **[SETTINGS_REFERENCE.md](SETTINGS_REFERENCE.md)**。核心數字：`triggerPercent` **0.6** · `keepRecentTokens` **6000** · `chunkTokens` **16000** · `stagedCompaction` **開** · `maxToolResultTokens` **4000–8000** · `vaultPath` 為空（可選磁碟歸檔）· `showStatus` / `showStats` **開**。

## 可逆壓縮
管線保持單一次序：**先歸檔、再卸載、最後摘要。**每一階段寫入下一階段要讀取的內容——即使聊天早已超出其視窗，也始終可以還原。
1. **逐字歸檔**（`archiveStore`）：每則被壓縮的訊息追加到外掛資料區下的 JSONL 日誌（`.context-zipper-archive\`），按 `index`/`seq` 去重。該日誌是復原的唯一真相來源；損毀或不相容的條目會被丟棄，絕不混入聊天。
2. **工具卸載**（`toolOffload`）：超過 8000 位元組的工具結果在測量之前離開上下文——寫入 `<hash>.txt`，原位替換為帶預覽的指標。內容雜湊即檔案名：相同內容合併為一份副本，兩個讀取相同位元組的不同聊天共用同一檔案而非重複儲存。
3. **摘要**（`compaction`）：只摘要經過歸檔與卸載後倖存的內容，並以實際將發送的內容為基準測量——於是「這為什麼還被壓縮？」不再是一個值得追問的問題。

**保留策略：**卸載儲存（.context-zipper-offload\）上限 50 MiB；下一次寫入超限時，`mtime` 最舊的檔案最先移出，且每次移除都會記錄日誌（伺服器日誌中的 `Retention:`）而非無聲消失。逐字歸檔對每個對話同樣帶 50 MiB 上限——但其記錄是「實際說過什麼」的唯一逐字副本，超限儲存絕不裁剪：該聊天的歸檔暫停，狀態列回報 `archive paused at the 50-MiB cap`，直到重新降至上限之下。完整行為說明 → [DOCUMENTATION.md](DOCUMENTATION.md)。

## 快速上手（2 分鐘）

1. **安裝**——從本儲存庫執行 `npm run install-plugin`，或將建置產物複製到 LM Studio 外掛目錄
2. **設定**——預設值即建議預設；僅在需要磁碟歸檔時設置 `vaultPath` → [QUICK_START.md](QUICK_START.md)
3. **對話**——長對話接近視窗上限時，觀察統計頁腳與壓縮狀態列

## 開發

```bat
npm install
npx lms dev            :: 開發模式 / 安裝
npm run typecheck      :: tsc --noEmit
npm run lint           :: eslint src
npm test               :: vitest — 24 個檔案 / 239 項測試全綠
```

閘門紀律在本倉庫：typecheck · lint · build · vitest（24 個檔案 / 239 項測試）。大型跨外掛回歸正典仍由 ai_toolbox 承擔。

## 驗證清單（雙外掛運行「GO」之前）

1. 伺服器日誌出現 `Tool use session: opened=true tools=N`，**N > 0** 且 N ≈ ai_toolbox 活動工具數（證明 `startToolUseSession` 透傳外部工具——實驗性 API）。
2. 小型 agent 循環在壓縮後存活，無工具配對錯誤（`isSafeCut`）。
3. SDK ^1.5.0（本外掛）與 ai_toolbox（^1.5.0）並存啟動不衝突。

## 二期（線上驗證之後，僅在必要時）

- `toolBudget()` 預留的設定覆蓋——由 ai_toolbox 的精確開銷測量而非 25% 估計驅動；可用時經 `ai_toolbox.contextualizedTools` 提供。
- 對齊 governor 語意（ai_toolbox `contextGuardToolResultCap` ↔ 此處 `maxToolResultTokens`）。

## 發布說明

版本歷史 → [RELEASE_NOTES.md](RELEASE_NOTES.md) · Keep-a-Changelog 格式的原詳細日誌 → [CHANGELOG.md](CHANGELOG.md)。最新：**v0.1.7**（23.12）—— 被截斷的工具呼叫 JSON（`SyntaxError: Unterminated string in JSON…`）現在表述為截斷而非連線中斷：terminated 正則不再匹配「Unterminated」中的「terminated」，专门的 `SyntaxError` 分支以誠實措辭吞下該錯誤。v0.1.6 一線帶來更新檢查（一次性聊天內提示）、代理對安全截斷（`safeSlice`）與 `#` 命令字首。完整細節見 CHANGELOG.md。