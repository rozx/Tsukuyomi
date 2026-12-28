<div align="center">

<h1>
  <a href="https://tsukuyomi.rozx.moe/"><img src="docs/assets/tsukuyomi.svg" alt="Tsukuyomi · 月詠 — AI translation for novels" width="100%" /></a>
</h1>

**“What shall we read tonight?”**

**Read and translate novels with Tsukuyomi.** Compare AI translations with the original and keep your favorite lines.<br />
Translate from any language into Simplified Chinese, Traditional Chinese, or English. Japanese web novels and light novels get extra support.

<sub>Your API key · Local library · Optional device sync</sub>

[![Release](https://img.shields.io/github/v/release/rozx/Tsukuyomi?style=flat-square&labelColor=36344f&color=7770b6)](https://github.com/rozx/Tsukuyomi/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/rozx/Tsukuyomi/total?style=flat-square&labelColor=36344f&color=536f9c)](https://github.com/rozx/Tsukuyomi/releases)
[![Stars](https://img.shields.io/github/stars/rozx/Tsukuyomi?style=flat-square&labelColor=36344f&color=a17558)](https://github.com/rozx/Tsukuyomi/stargazers)
[![License](https://img.shields.io/badge/license-Apache_2.0-blue?style=flat-square&labelColor=36344f&color=6561a1)](LICENSE)
[![Last commit](https://img.shields.io/github/last-commit/rozx/Tsukuyomi?style=flat-square&labelColor=36344f&color=546281)](https://github.com/rozx/Tsukuyomi/commits/main)

[**Web app**](https://tsukuyomi.rozx.moe/) · [**Download**](https://github.com/rozx/Tsukuyomi/releases/latest) · [**Quick start**](#quick-start)<br />
[Screenshots](#screenshots) · [Documentation](#docs) · [Changelog](https://github.com/rozx/Tsukuyomi/releases) · [Report an issue](https://github.com/rozx/Tsukuyomi/issues)

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · **English**

<p>
  <a href="https://tsukuyomi.rozx.moe/">
    <img src="public/screenshots/en-US/desktop-reader-chat.webp" alt="Tsukuyomi bilingual reader with the Tsukuyomi assistant" width="100%" />
  </a>
</p>

<img src="docs/assets/starlight.svg" width="26%" align="middle" alt="" />
<img src="public/assistant/running.svg" width="96" height="96" align="middle" alt="" />
<img src="docs/assets/starlight.svg" width="26%" align="middle" alt="" /><br />
<sub>Ask Tsukuyomi · <i>Night on the Galactic Railroad</i></sub><br />
Should 銀河 and 天の川 both be “the&nbsp;Milky&nbsp;Way”?

</div>

<a name="quick-start"></a>

## 🚀 Quick start

1. **Open Tsukuyomi.** Use the [web app](https://tsukuyomi.rozx.moe/) or [download the desktop app](https://github.com/rozx/Tsukuyomi/releases/latest). No Tsukuyomi account needed.
2. **Choose a model.** In **AI models**, add a model with your API key. Set defaults for translation, proofreading and polishing, and the assistant.
3. **Bring a book.** Create a task in **AI import**, add a link or files, and click **Let Tsukuyomi organize**. Review the draft chapters and confirm the import.
4. **Translate a chapter.** Open a chapter and click **Translate chapter**. Ready for more? Select several chapters in the table of contents and follow the batch in the task center.

> [!TIP]
> The Japanese novel sites `ncode.syosetu.com`, `novel18.syosetu.com`, `kakuyomu.jp`, and `syosetu.org` have built-in rules: choose **Import from website** in the library to fetch a book directly, then check for updates from the library later.

For a fuller walkthrough, see [Quick start](public/help/en-US/front-page.md) and the [AI import workspace guide](public/help/en-US/import-guide.md).

## 🆕 What’s new in v0.23.0

- **Tsukuyomi Cloud zero-knowledge E2EE sync.** Choose **Tsukuyomi Cloud** under [Settings](public/help/en-US/settings-guide.md) → **Sync** to encrypt books, translations, memories, and settings locally before upload, with on-demand chapter loading, a one-time Recovery Key, **Stay unlocked on this device**, optional API key sync, and one-click local caching.
- **Exclusive sync methods & overdue auto-sync catch-up.** Pick **Disabled**, **Tsukuyomi Cloud**, or **GitHub Gist** per device while keeping saved credentials; reopening a closed page or regaining network catches up overdue auto-sync immediately, and **Sync status** displays the scheduled clock time.
- **Book catalog sort & scroll memory.** Toggle **Oldest first** / **Newest first** per book on desktop, tablet, and phone with saved scroll positions and reorder protection while reversed.

[Read the v0.23.0 release notes (Chinese)](public/releaseNotes/RELEASE_NOTES_v0.23.0.md) · [Full changelog](https://github.com/rozx/Tsukuyomi/releases)

## ✨ Features

Available on the web and on Windows, macOS, and Linux, with layouts for desktop, tablet, and phone. The interface and help are available in Simplified Chinese, Traditional Chinese, and English.

<table>
<tr>
<td width="50%" valign="top">

📥 **[AI import workspace](public/help/en-US/import-guide.md)**

Give Tsukuyomi a link or a TXT, Markdown, HTML, or EPUB file. She extracts the text and sorts it into volumes and chapters. Review the draft before importing. You can undo an import, too.

</td>
<td width="50%" valign="top">

📖 **[Compare translations](public/help/en-US/book-details-translation.md)**

Literal or lyrical? Keep translations from several models and compare them with the original, paragraph by paragraph. Translate, polish, or proofread a passage or an entire chapter.

</td>
</tr>
<tr>
<td valign="top">

🧩 **[Glossary, characters, and memory](public/help/en-US/book-details-memory.md)**

Keep names consistent, record a character’s gender, aliases, and voice, or save a clue for later. Tsukuyomi brings the relevant entries into each translation.

</td>
<td valign="top">

📋 **[Task center](public/help/en-US/book-details-translation.md)**

Queue chapters from the table of contents. Choose how many tasks to run at once, pause or stop them, and follow translation, polishing, and proofreading in the live logs.

</td>
</tr>
<tr>
<td valign="top">

💬 **[Tsukuyomi assistant](public/help/en-US/chat-assistant-guide.md)**

“When did she first call him her brother?” Ask Tsukuyomi to find the passage, update your glossary, characters, memories, or instructions, or look up an app feature in the built-in help.

</td>
<td valign="top">

🔌 **[External agents over MCP](public/help/en-US/agent-mcp-guide.md)**

Connect a local agent such as Claude Code over MCP. It can read and update your library and translate a novel in chunks using your existing agent subscription.

</td>
</tr>
<tr>
<td valign="top">

🔑 **[Bring your own key](public/help/en-US/ai-models-guide.md)**

Use OpenAI-compatible APIs, Gemini, or Anthropic. Choose different models for translation, proofreading and polishing, glossary terms, and chat. Override those defaults for any book.

</td>
<td valign="top">

☁️ **[Local first, optional E2EE sync](public/help/en-US/settings-guide.md)**

Read and edit saved books offline. To pick up on another device, choose official zero-knowledge **Tsukuyomi Cloud** (with on-demand chapter loading) or your own **GitHub Gist**. Check [Privacy and data](#privacy-and-data) before enabling sync.

</td>
</tr>
</table>

<a name="screenshots"></a>

## 📸 Screenshots

### Desktop

<table>
<tr>
<td width="50%"><img src="public/screenshots/en-US/desktop-index.webp" alt="Home" /><p align="center"><b>Home</b> · continue reading and quick actions</p></td>
<td width="50%"><img src="public/screenshots/en-US/desktop-library.webp" alt="Library" /><p align="center"><b>Library</b> · search, favorites, and update checks</p></td>
</tr>
<tr>
<td><img src="public/screenshots/en-US/desktop-reader.webp" alt="Reader" /><p align="center"><b>Reader</b> · source and translation, paragraph by paragraph</p></td>
<td><img src="public/screenshots/en-US/desktop-task-center.webp" alt="Task center" /><p align="center"><b>Task center</b> · queue, pause, and progress</p></td>
</tr>
<tr>
<td><img src="public/screenshots/en-US/desktop-characters.webp" alt="Characters" /><p align="center"><b>Characters</b> · names, voice, and aliases</p></td>
<td><img src="public/screenshots/en-US/desktop-import.webp" alt="AI import" /><p align="center"><b>AI import</b> · Source → Organize → Import</p></td>
</tr>
<tr>
<td><img src="public/screenshots/en-US/desktop-ai-models.webp" alt="AI models" /><p align="center"><b>AI models</b> · a default model for each task</p></td>
<td><img src="public/screenshots/en-US/desktop-agent-mcp.webp" alt="External Agent workspace" /><p align="center"><b>External Agent</b> · MCP setup and call activity</p></td>
</tr>
</table>

### Tablet

<img src="public/screenshots/en-US/tablet-reader.webp" alt="Reader on a tablet" width="100%" />
<p align="center">Source and translation side by side</p>

### Phone

<table>
<tr>
<td width="25%"><img src="public/screenshots/en-US/mobile-index.webp" alt="Home on a phone" /></td>
<td width="25%"><img src="public/screenshots/en-US/mobile-library.webp" alt="Library on a phone" /></td>
<td width="25%"><img src="public/screenshots/en-US/mobile-reader.webp" alt="Reader on a phone" /></td>
<td width="25%"><img src="public/screenshots/en-US/mobile-chat.webp" alt="Assistant on a phone" /></td>
</tr>
</table>
<p align="center">Bottom tabs and slide-up sheets</p>

<sub>The demo library in these screenshots uses public-domain works from <a href="https://www.aozora.gr.jp/">Aozora Bunko</a>; the covers are generated by the screenshot script.</sub>

<a name="privacy-and-data"></a>

## 🔒 Privacy and data

- **Local storage**: books, translations, terms, memories, settings, and import tasks are stored in IndexedDB, in the current browser or the desktop app’s data directory.
- **AI requests**: translation, chat, and AI import send the text they need to the model service you configured. In the browser, requests to public endpoints go through a CORS proxy by default, which you can turn off per model; the desktop app connects directly.
- **Keys**: model API keys are stored on your device with the model settings. With **Tsukuyomi Cloud**, API keys are end-to-end encrypted locally before upload by default, or you can disable **Include API keys in Cloud Sync** and purge remote keys under **Settings → Sync**; with **GitHub Gist** sync, they are uploaded with model settings while the GitHub sync token never leaves the current device.
- **On-device embeddings**: semantic search over memories and chapters runs inside the browser or desktop app, no text is sent to an external embedding service, and vectors are never synced.
- **Cloud sync**: off by default; pick **Disabled**, **Tsukuyomi Cloud**, or **GitHub Gist** per device. **Tsukuyomi Cloud** uses locally derived keys and `AES-256-GCM` end-to-end encryption so the server can never decrypt your data, with OS keychain / non-extractable key support to stay unlocked; AI import tasks and drafts stay on the current device.

<a name="docs"></a>

## 📖 Documentation

All of the documentation is available under **Help** inside the app, and on the [GitHub Wiki](https://github.com/rozx/Tsukuyomi/wiki).

| Topic           | Guides                                                                                                                                                                                                                                     |
| :-------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Getting started | [Quick start](public/help/en-US/front-page.md) · [AI models](public/help/en-US/ai-models-guide.md) · [Settings and sync](public/help/en-US/settings-guide.md)                                                                              |
| Library         | [Home](public/help/en-US/library-guide.md) · [Books and website import](public/help/en-US/books-page-guide.md) · [AI import workspace](public/help/en-US/import-guide.md)                                                                  |
| Translation     | [AI translation and the task center](public/help/en-US/book-details-translation.md) · [Editing](public/help/en-US/book-details-editing.md) · [Chapters](public/help/en-US/book-details-chapters.md)                                        |
| Context         | [Glossary](public/help/en-US/book-details-terminology.md) · [Characters](public/help/en-US/book-details-characters.md) · [Memory](public/help/en-US/book-details-memory.md) · [On-device embeddings](public/help/en-US/local-embedding.md) |
| Assistants      | [Tsukuyomi chat assistant](public/help/en-US/chat-assistant-guide.md) · [External agents and MCP](public/help/en-US/agent-mcp-guide.md)                                                                                                    |
| Changelog       | [GitHub Releases](https://github.com/rozx/Tsukuyomi/releases) · [Past release notes (Chinese)](public/releaseNotes)                                                                                                                        |

## 🛠️ Development

Requires [Bun](https://bun.sh) and Node.js 22.22 or later (see `.nvmrc`).

```bash
git clone https://github.com/rozx/Tsukuyomi.git
cd Tsukuyomi
bun install
bun run dev
```

The dev server runs at `http://localhost:9000` by default; set the `PORT` environment variable to change the port.

<details>
<summary><b>Common commands</b></summary>
<br />

| Command                  | Purpose                                                                              |
| :----------------------- | :----------------------------------------------------------------------------------- |
| `bun run dev`            | Start the web dev server                                                             |
| `bun run dev:electron`   | Start Electron in dev mode                                                           |
| `bun run build:spa`      | Build the web SPA                                                                    |
| `bun run build:electron` | Package the desktop app (macOS dmg / zip, Windows portable exe, Linux AppImage)      |
| `bun run lint`           | ESLint                                                                               |
| `bun run type-check`     | TypeScript type check                                                                |
| `bun run quality-check`  | Fallow code-quality check                                                            |
| `bun run test`           | Run the Vitest suite                                                                 |
| `bun run test:coverage`  | Run tests with coverage                                                              |
| `bun run format`         | Format with Prettier                                                                 |
| `bun run screenshots`    | Regenerate the README screenshots from the demo library (start the dev server first) |
| `bun run bump <version>` | Set the version, e.g. `bun run bump 0.20.0`                                          |

</details>

<details>
<summary><b>Tech stack</b></summary>
<br />

| Layer                | Technology                                                                                          |
| :------------------- | :-------------------------------------------------------------------------------------------------- |
| Frontend             | Vue 3.5 · Quasar 2 · TypeScript 5.9 · Pinia 3 · PrimeVue 4.5 · Tailwind CSS 3.4 · Vue-i18n          |
| Desktop              | Electron 45, sharing one codebase with the web SPA                                                  |
| AI                   | Vercel AI SDK (OpenAI-compatible · Google · Anthropic) with a tool-calling loop                     |
| On-device embeddings | Transformers.js · `bekko-embedding-v1-a25m` · WebGPU first, WASM fallback                           |
| Storage and sync     | IndexedDB (`idb`) · Tsukuyomi Cloud (WebCrypto zero-knowledge E2EE) · GitHub Gist (`@octokit/rest`) |
| Scraping             | Puppeteer (desktop) / CORS proxy (web), falling back to Firecrawl when blocked                      |
| Testing and quality  | Vitest · ESLint · vue-tsc · Fallow                                                                  |

</details>

Developer docs (in Chinese): [Build troubleshooting](docs/BUILD_TROUBLESHOOTING.md) · [Theme guide](docs/THEME_GUIDE.md) · [Translation guide](docs/TRANSLATION_GUIDE.md) · [Wiki sync](docs/WIKI_SYNC.md) · [Agent guide](AGENTS.md)

## 🤝 Contributing

Issues and pull requests are welcome, and so is feedback on translation quality and day-to-day use. Before submitting code:

1. Run `bun run lint && bun run type-check && bun run quality-check`.
2. For changes to runtime logic, write a failing test first, then implement (tests live in `src/__tests__/`).
3. Check UI changes at desktop, tablet, and phone widths, and follow the device-variant rules in [AGENTS.md](AGENTS.md).

<details>
<summary><b>PR checks and coverage</b></summary>

Routine PR checks run ESLint, type checking, static Fallow analysis and affected tests. A separate test run checks Electron security, chapter and volume titles, translation keys and help content in all three languages. In-app help Markdown also triggers these checks. The same checks cover `browser-retrieval.ts` and `event-probes.ts`. Changes to translations, IndexedDB, chapter embeddings or the local reranker split affected tests across three parallel jobs. Documentation-only changes skip application checks. PRs that only add or edit workflows, the CI scope selector or its tests run actionlint and CI self-tests. Mixed changes also run the applicable application checks. Source deletions, dependency changes and test configuration changes trigger the full suite.

Before merging, check that the **latest commit** passed the full suite with coverage. Marking a PR ready for review, approving it or entering the merge queue triggers this check. After a later push, select the branch under **Actions → CI → Run workflow**. A direct merge does not trigger a pre-merge check. The default branch gets a daily repository-wide report at 03:17 UTC.

</details>

## 📄 License

[Apache License 2.0](LICENSE)

<div align="center">
<img src="docs/assets/starlight.svg" width="26%" align="middle" alt="" />
<img src="public/assistant/idle.svg" width="96" height="96" align="middle" alt="" />
<img src="docs/assets/starlight.svg" width="26%" align="middle" alt="" /><br />
“Just one chapter… One more page?”
</div>
