<div align="center">

<h1>
  <a href="https://tsukuyomi.rozx.moe/"><img src="docs/assets/tsukuyomi.svg" alt="Tsukuyomi · 月詠，AI 小說翻譯工作台" width="100%" /></a>
</h1>

**「今夜，想和妾身一起讀哪一本？」**

**Tsukuyomi（月詠）是一款 AI 小說翻譯工作台。** 逐段對照原文，試幾種譯法，留下最喜歡的那句。<br />
原文不限語言，可譯為簡中、繁中或英文。特別支援日文網路小說與輕小說。

<sub>自備 API 金鑰 · 書庫儲存在本機 · 可選擇跨裝置同步</sub>

[![Release](https://img.shields.io/github/v/release/rozx/Tsukuyomi?style=flat-square&labelColor=36344f&color=7770b6)](https://github.com/rozx/Tsukuyomi/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/rozx/Tsukuyomi/total?style=flat-square&labelColor=36344f&color=536f9c)](https://github.com/rozx/Tsukuyomi/releases)
[![Stars](https://img.shields.io/github/stars/rozx/Tsukuyomi?style=flat-square&labelColor=36344f&color=a17558)](https://github.com/rozx/Tsukuyomi/stargazers)
[![License](https://img.shields.io/badge/license-Apache_2.0-blue?style=flat-square&labelColor=36344f&color=6561a1)](LICENSE)
[![Last commit](https://img.shields.io/github/last-commit/rozx/Tsukuyomi?style=flat-square&labelColor=36344f&color=546281)](https://github.com/rozx/Tsukuyomi/commits/main)

[**開啟網頁版**](https://tsukuyomi.rozx.moe/) · [**下載桌面版**](https://github.com/rozx/Tsukuyomi/releases/latest) · [**快速開始**](#quick-start)<br />
[介面預覽](#介面預覽) · [使用文件](#docs) · [更新紀錄](https://github.com/rozx/Tsukuyomi/releases) · [回報問題](https://github.com/rozx/Tsukuyomi/issues)

[简体中文](README.md) · **繁體中文** · [English](README.en-US.md)

<p>
  <a href="https://tsukuyomi.rozx.moe/">
    <img src="public/screenshots/zh-TW/desktop-reader-chat.webp" alt="Tsukuyomi 的雙語閱讀器與月詠助手" width="100%" />
  </a>
</p>

<img src="docs/assets/starlight.svg" width="26%" align="middle" alt="" />
<img src="public/assistant/running.svg" width="96" height="96" align="middle" alt="" />
<img src="docs/assets/starlight.svg" width="26%" align="middle" alt="" /><br />
<sub>讀《銀河鐵道之夜》時，問問月詠</sub><br />
「銀河」和「天の川」都譯成銀河嗎？

</div>

<a name="quick-start"></a>

## 🚀 快速開始

1. **開啟月詠。** 選擇[網頁版](https://tsukuyomi.rozx.moe/)或[桌面版](https://github.com/rozx/Tsukuyomi/releases/latest)，無須註冊月詠帳號。
2. **選好模型。** 在「AI 列表」中填入 API Key，新增模型，為翻譯、校對與潤飾、助手選擇預設模型。
3. **帶來一本書。** 在「AI 匯入」中建立任務，加入網址或檔案，點選「讓月詠開始整理」。看過卷章草稿，再確認匯入。
4. **先譯一章。** 開啟書籍和章節，點選「翻譯本章」。滿意後，可以在目錄裡多選章節，批次啟動並在任務中心查看進度。

> [!TIP]
> 日文小說網站 `ncode.syosetu.com`、`novel18.syosetu.com`、`kakuyomu.jp`、`syosetu.org` 有內建規則，可以在書庫中選擇「從網站匯入」直接擷取，之後在書庫裡檢查更新。

更詳細的步驟見[快速開始](public/help/zh-TW/front-page.md)和 [AI 匯入工作台指南](public/help/zh-TW/import-guide.md)。

## 🆕 v0.23.0 更新亮點

- **Tsukuyomi Cloud 零知識端對端加密雲端同步**。在[設定](public/help/zh-TW/settings-guide.md)的「同步設定」中選擇「Tsukuyomi Cloud」，書籍、譯文、記憶與設定均在本機加密後再上傳，支援按章按需載入、一次性恢復金鑰、「在此裝置保持解鎖」、API 金鑰同步開關與一鍵離線快取。
- **互斥同步方式與自動同步補跑**。「不啟用」「Tsukuyomi Cloud」「GitHub Gist」依裝置三選一互斥切換並保留原憑據；重新開啟頁面或恢復連線後自動補跑逾期同步，「同步狀態」面板顯示下次排程時刻。
- **書籍目錄排序與捲動位置記憶**。桌面、平板與手機端皆支援依書切換「正序 / 倒序」瀏覽目錄並記住捲動位置，倒序下自動停用拖曳與移動以防順序錯位。

[閱讀 v0.23.0 發布說明（簡體中文）](public/releaseNotes/RELEASE_NOTES_v0.23.0.md) · [全部更新紀錄](https://github.com/rozx/Tsukuyomi/releases)

## ✨ 特性

支援網頁、Windows、macOS 和 Linux。桌面、平板與手機各有專屬版面，介面和說明文件均提供简体中文、繁體中文和 English。

<table>
<tr>
<td width="50%" valign="top">

📥 **[AI 匯入工作台](public/help/zh-TW/import-guide.md)**

給月詠一個小說網址，或交給她 TXT、Markdown、HTML、EPUB 檔案。她會擷取正文、整理卷章，等你確認後再匯入書庫。匯錯了也可以復原。

</td>
<td width="50%" valign="top">

📖 **[雙語閱讀與多版本譯文](public/help/zh-TW/book-details-translation.md)**

同一句話，直譯好還是意譯好？保留多個模型的譯文，逐段對照、切換，也可以選一段或整章翻譯、潤飾和校對。

</td>
</tr>
<tr>
<td valign="top">

🧩 **[術語、角色與記憶](public/help/zh-TW/book-details-memory.md)**

把譯名記進術語表，在角色設定裡記錄性別、別名和說話習慣。翻譯時，月詠會自動參考這些條目和相關記憶，呼應前文埋下的伏筆。

</td>
<td valign="top">

📋 **[任務中心](public/help/zh-TW/book-details-translation.md)**

在目錄裡選好幾章，讓翻譯、潤飾和校對依序進行。你可以調整並行數，暫停或停止任務，也能展開記錄查看進度。

</td>
</tr>
<tr>
<td valign="top">

💬 **[月詠助手](public/help/zh-TW/chat-assistant-guide.md)**

「她第一次叫他哥哥，是在哪一章？」讓月詠回書裡找線索，幫你更新術語、角色、記憶和特殊指令。問起軟體用法，她還會翻閱內建說明。

</td>
<td valign="top">

🔌 **[外部 Agent / MCP](public/help/zh-TW/agent-mcp-guide.md)**

透過 MCP 讓 Claude Code 等本機 Agent 讀寫書庫、分段翻譯。也能用既有的 Agent 訂閱額度處理整本書。

</td>
</tr>
<tr>
<td valign="top">

🔑 **[自備金鑰（BYOK）](public/help/zh-TW/ai-models-guide.md)**

串接 OpenAI 相容介面、Gemini 或 Anthropic。翻譯、校對與潤飾、術語翻譯和助手可以各選模型，還能為某一本書單獨指定。

</td>
<td valign="top">

☁️ **[本機優先，可選端對端加密同步](public/help/zh-TW/settings-guide.md)**

書籍和譯文儲存在本機，離線也能閱讀和編輯。換裝置時，可選官方零知識端對端加密雲端同步 **Tsukuyomi Cloud**（按章按需載入），或用自己的 **GitHub Gist** 同步。啟用前請先看[隱私與資料](#隱私與資料)。

</td>
</tr>
</table>

<a name="介面預覽"></a>

## 📸 介面預覽

### 桌面

<table>
<tr>
<td width="50%"><img src="public/screenshots/zh-TW/desktop-index.webp" alt="首頁" /><p align="center"><b>首頁</b> · 繼續閱讀與快速操作</p></td>
<td width="50%"><img src="public/screenshots/zh-TW/desktop-library.webp" alt="書庫" /><p align="center"><b>書庫</b> · 搜尋、收藏與檢查更新</p></td>
</tr>
<tr>
<td><img src="public/screenshots/zh-TW/desktop-reader.webp" alt="閱讀器" /><p align="center"><b>閱讀器</b> · 原文譯文逐段對照</p></td>
<td><img src="public/screenshots/zh-TW/desktop-task-center.webp" alt="任務中心" /><p align="center"><b>任務中心</b> · 排隊、暫停與進度</p></td>
</tr>
<tr>
<td><img src="public/screenshots/zh-TW/desktop-characters.webp" alt="角色設定" /><p align="center"><b>角色設定</b> · 譯名、口吻與別名</p></td>
<td><img src="public/screenshots/zh-TW/desktop-import.webp" alt="AI 匯入" /><p align="center"><b>AI 匯入</b> · 來源 → 整理 → 匯入</p></td>
</tr>
<tr>
<td><img src="public/screenshots/zh-TW/desktop-ai-models.webp" alt="AI 模型" /><p align="center"><b>AI 模型</b> · 按任務指定預設模型</p></td>
<td><img src="public/screenshots/zh-TW/desktop-agent-mcp.webp" alt="外部 Agent 工作台" /><p align="center"><b>外部 Agent</b> · MCP 接入與呼叫紀錄</p></td>
</tr>
</table>

### 平板

<img src="public/screenshots/zh-TW/tablet-reader.webp" alt="平板閱讀器" width="100%" />
<p align="center">原文與譯文並排顯示</p>

### 手機

<table>
<tr>
<td width="25%"><img src="public/screenshots/zh-TW/mobile-index.webp" alt="手機首頁" /></td>
<td width="25%"><img src="public/screenshots/zh-TW/mobile-library.webp" alt="手機書庫" /></td>
<td width="25%"><img src="public/screenshots/zh-TW/mobile-reader.webp" alt="手機閱讀器" /></td>
<td width="25%"><img src="public/screenshots/zh-TW/mobile-chat.webp" alt="手機月詠助手" /></td>
</tr>
</table>
<p align="center">底部分頁列與上滑面板</p>

<sub>截圖中的示範書庫取自<a href="https://www.aozora.gr.jp/">青空文庫</a>的公有領域作品，封面由截圖指令碼產生。</sub>

<a name="隱私與資料"></a>

## 🔒 隱私與資料

- **本機儲存**：書籍、譯文、術語、記憶、設定和匯入任務儲存在目前瀏覽器或桌面版資料目錄的 IndexedDB 中。
- **AI 請求**：翻譯、聊天和 AI 匯入會把所需文字傳送給你設定的模型服務。瀏覽器端的公網請求預設經過 CORS 代理，可以按模型關閉；桌面版直連。
- **金鑰**：模型 API Key 隨模型設定儲存在本機。開啟 **Tsukuyomi Cloud** 時，API Key 預設在本機端對端加密後上傳，也可在「設定 → 同步設定」中關閉「在雲端同步中包含 API 金鑰」並一鍵清除雲端金鑰；開啟 **GitHub Gist** 同步後會隨模型設定上傳，GitHub 同步 Token 只留在目前的裝置。
- **本地嵌入**：記憶與章節的語意檢索在瀏覽器或桌面版內部執行，不把文字上傳到外部嵌入服務，向量不參與同步。
- **雲端同步**：預設關閉，在「不啟用」「Tsukuyomi Cloud」「GitHub Gist」中依裝置三選一。**Tsukuyomi Cloud** 使用主密碼本機衍生的金鑰與 `AES-256-GCM` 端對端加密，伺服端無法解密任何內容，並支援本機鑰匙圈 / 不可匯出金鑰保持解鎖；AI 匯入任務與草稿只留在目前的裝置。

<a name="docs"></a>

## 📖 文件

應用程式內「說明」可以直接查閱全部文件，也可以在 [GitHub Wiki](https://github.com/rozx/Tsukuyomi/wiki) 閱讀。

| 主題     | 文件                                                                                                                                                                                                                           |
| :------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 上手     | [快速開始](public/help/zh-TW/front-page.md) · [AI 模型配置](public/help/zh-TW/ai-models-guide.md) · [設定與同步](public/help/zh-TW/settings-guide.md)                                                                          |
| 書庫     | [主頁介紹](public/help/zh-TW/library-guide.md) · [書籍列表與網站匯入](public/help/zh-TW/books-page-guide.md) · [AI 匯入工作台](public/help/zh-TW/import-guide.md)                                                              |
| 翻譯     | [AI 翻譯與任務中心](public/help/zh-TW/book-details-translation.md) · [內容編輯](public/help/zh-TW/book-details-editing.md) · [章節管理](public/help/zh-TW/book-details-chapters.md)                                            |
| 上下文   | [術語管理](public/help/zh-TW/book-details-terminology.md) · [角色設定](public/help/zh-TW/book-details-characters.md) · [記憶管理](public/help/zh-TW/book-details-memory.md) · [本地嵌入](public/help/zh-TW/local-embedding.md) |
| 助手     | [月詠 · 聊天助手](public/help/zh-TW/chat-assistant-guide.md) · [外部 Agent / MCP 接入](public/help/zh-TW/agent-mcp-guide.md)                                                                                                   |
| 更新紀錄 | [GitHub Releases](https://github.com/rozx/Tsukuyomi/releases) · [歷史發布說明（簡體中文）](public/releaseNotes)                                                                                                                |

## 🛠️ 開發

需要 [Bun](https://bun.sh) 和 Node.js 22.22 以上（版本見 `.nvmrc`）。

```bash
git clone https://github.com/rozx/Tsukuyomi.git
cd Tsukuyomi
bun install
bun run dev
```

開發伺服器預設在 `http://localhost:9000`，可以用 `PORT` 環境變數修改連接埠。

<details>
<summary><b>常用指令</b></summary>
<br />

| 指令                     | 用途                                                                |
| :----------------------- | :------------------------------------------------------------------ |
| `bun run dev`            | 啟動 Web 開發伺服器                                                 |
| `bun run dev:electron`   | 啟動 Electron 開發模式                                              |
| `bun run build:spa`      | 建置 Web SPA                                                        |
| `bun run build:electron` | 打包桌面版（macOS dmg / zip，Windows 免安裝版 exe，Linux AppImage） |
| `bun run lint`           | ESLint 檢查                                                         |
| `bun run type-check`     | TypeScript 型別檢查                                                 |
| `bun run quality-check`  | Fallow 程式碼品質檢查                                               |
| `bun run test`           | 執行 Vitest 測試                                                    |
| `bun run test:coverage`  | 執行測試並產生覆蓋率                                                |
| `bun run format`         | Prettier 格式化                                                     |
| `bun run screenshots`    | 用示範書庫重新產生 README 截圖（需要先啟動開發伺服器）              |
| `bun run bump <version>` | 更新版本號，例如 `bun run bump 0.20.0`                              |

</details>

<details>
<summary><b>技術棧</b></summary>
<br />

| 層級       | 技術                                                                                         |
| :--------- | :------------------------------------------------------------------------------------------- |
| 前端       | Vue 3.5 · Quasar 2 · TypeScript 5.9 · Pinia 3 · PrimeVue 4.5 · Tailwind CSS 3.4 · Vue-i18n   |
| 桌面       | Electron 45，與 Web SPA 共用同一份程式碼                                                     |
| AI         | Vercel AI SDK（OpenAI 相容 · Google · Anthropic），工具呼叫迴圈                              |
| 本地嵌入   | Transformers.js · `bekko-embedding-v1-a25m` · WebGPU 優先，WASM 備援                         |
| 儲存與同步 | IndexedDB（`idb`）· Tsukuyomi Cloud（WebCrypto 零知識 E2EE）· GitHub Gist（`@octokit/rest`） |
| 擷取       | Puppeteer（桌面版）/ CORS 代理（網頁版），被攔截時改用 Firecrawl                             |
| 測試與品質 | Vitest · ESLint · vue-tsc · Fallow                                                           |

</details>

開發者文件（簡體中文）：[建置問題排查](docs/BUILD_TROUBLESHOOTING.md) · [主題指南](docs/THEME_GUIDE.md) · [翻譯指南](docs/TRANSLATION_GUIDE.md) · [Wiki 同步](docs/WIKI_SYNC.md) · [代理協作指南](AGENTS.md)

## 🤝 貢獻

歡迎提交 Issue 和 Pull Request，也歡迎回饋翻譯效果和使用體驗。提交程式碼前請：

1. 執行 `bun run lint && bun run type-check && bun run quality-check`。
2. 執行階段邏輯的改動先寫失敗的測試，再實作（測試在 `src/__tests__/`）。
3. 介面改動在桌面、平板和手機三種寬度下驗證，並遵循 [AGENTS.md](AGENTS.md) 的裝置變體規則。

<details>
<summary><b>PR 檢查與覆蓋率</b></summary>

日常 PR 檢查會執行 ESLint、型別檢查、靜態 Fallow 和受影響的測試，並另外執行 Electron 安全性、卷章標題、翻譯鍵和三語說明測試。應用程式內的說明 Markdown 也會執行這些檢查。檢索評測的 `browser-retrieval.ts` 和 `event-probes.ts` 也按原始碼檢查。涉及翻譯資源、IndexedDB、章節向量或本機重排序模組時，受影響的測試分三組並行執行。純文件變更略過應用程式檢查。僅新增或修改工作流程、CI 範圍選擇指令碼及其測試時，只執行 actionlint 和 CI 自測。混合變更還會執行相應的應用程式檢查。刪除原始碼、修改相依套件或測試設定會觸發完整檢查。

合併前請確認**最新提交**已通過完整檢查。切換為可審查、核准審查或進入合併佇列時，會執行完整測試和覆蓋率分析。若之後又推送程式碼，可在 **Actions → CI → Run workflow** 選取該分支執行。直接合併不會自動觸發合併前檢查。預設分支每天 03:17 UTC 產生全專案報告。

</details>

## 📄 授權條款

[Apache License 2.0](LICENSE)

<div align="center">
<img src="docs/assets/starlight.svg" width="26%" align="middle" alt="" />
<img src="public/assistant/idle.svg" width="96" height="96" align="middle" alt="" />
<img src="docs/assets/starlight.svg" width="26%" align="middle" alt="" /><br />
「說好只讀一章的呀……再翻一頁？」
</div>
