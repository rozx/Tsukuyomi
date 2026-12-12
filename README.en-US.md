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

[**Web app**](https://tsukuyomi.rozx.moe/) · [**Download**](https://github.com/rozx/Tsukuyomi/releases/latest) · [**Quick start**](#-quick-start)<br />
[Documentation](#-documentation) · [Changelog](https://github.com/rozx/Tsukuyomi/releases) · [Report an issue](https://github.com/rozx/Tsukuyomi/issues)

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · **English**

<a href="https://tsukuyomi.rozx.moe/">
  <img src="public/screenshots/en-US/desktop-reader-chat.webp" alt="Tsukuyomi bilingual reader with the Tsukuyomi assistant" width="100%" />
</a>

<sub>Reading Night on the Galactic Railroad? Ask Tsukuyomi, “If I translate both 銀河 and 天の川 as ‘the Milky Way,’ what gets lost?”</sub>

</div>

## ✨ Features

<table>
<tr>
<td width="50%" valign="top">

### [📥 AI import workspace](public/help/en-US/import-guide.md)

Give Tsukuyomi a link or a TXT, Markdown, HTML, or EPUB file. She extracts the text and sorts it into volumes and chapters. Review the draft before importing. You can undo an import, too.

</td>
<td width="50%" valign="top">

### [📖 Compare translations](public/help/en-US/book-details-translation.md)

Literal or lyrical? Keep translations from several models and compare them with the original, paragraph by paragraph. Translate, polish, or proofread a passage or an entire chapter.

</td>
</tr>
<tr>
<td valign="top">

### [🧩 Glossary, characters, and memory](public/help/en-US/book-details-memory.md)

Keep names consistent, record a character’s gender, aliases, and voice, or save a clue for later. Tsukuyomi brings the relevant entries into each translation.

</td>
<td valign="top">

### [📋 Task center](public/help/en-US/book-details-translation.md)

Queue chapters from the table of contents. Choose how many tasks to run at once, pause or stop them, and follow translation, polishing, and proofreading in the live logs.

</td>
</tr>
<tr>
<td valign="top">

### [💬 Tsukuyomi assistant](public/help/en-US/chat-assistant-guide.md)

“When did she first call him her brother?” Ask Tsukuyomi to find the passage, update your glossary, characters, memories, or instructions, or look up an app feature in the built-in help.

</td>
<td valign="top">

### [🔌 External agents over MCP](public/help/en-US/agent-mcp-guide.md)

Connect a local agent such as Claude Code over MCP. It can read and update your library and translate a novel in chunks using your existing agent subscription.

</td>
</tr>
<tr>
<td valign="top">

### [🔑 Bring your own key](public/help/en-US/ai-models-guide.md)

Use OpenAI-compatible APIs, Gemini, or Anthropic. Choose different models for translation, proofreading and polishing, glossary terms, and chat. Override those defaults for any book.

</td>
<td valign="top">

### [☁️ Local first, sync optional](public/help/en-US/settings-guide.md)

Read and edit saved books offline. To pick up on another device, sync your library and settings to your own GitHub Gist. Check [Privacy and data](#-privacy-and-data) before enabling sync.

</td>
</tr>
</table>

### 🌙 What’s Tsukuyomi up to?

<p align="center">
  <img src="public/assistant/idle.svg" width="14%" alt="Dozing until the next task" title="Dozing until the next task" />
  <img src="public/assistant/awake.svg" width="14%" alt="Waving hello, ready to chat" title="Waving hello, ready to chat" />
  <img src="public/assistant/running.svg" width="14%" alt="Quill in hand, working" title="Quill in hand, working" />
  <img src="public/assistant/success.svg" width="14%" alt="Celebrating a completed task" title="Celebrating a completed task" />
  <img src="public/assistant/failure.svg" width="14%" alt="A worried look when a task fails" title="A worried look when a task fails" />
  <img src="public/assistant/stopped.svg" width="14%" alt="A puzzled look after a task stops" title="A puzzled look after a task stops" />
</p>

On desktop, Tsukuyomi dozes over a book in the bottom right. Hover to wake her up and she’ll wave. Click her to [talk about the book](public/help/en-US/chat-assistant-guide.md).

While she writes, the blue badge counts active tasks. A raised fist means success. A tilted head means a task stopped. If she looks worried, check the [task center](public/help/en-US/book-details-translation.md) to see what went wrong.

**Choose your night sky.** On desktop or tablet, open [Settings → General → Animated background](public/help/en-US/settings-guide.md) and pick **Moonlit reading** or **Silver orbits**. As you scroll, nearby clouds drift farther than distant stars. Adjust speed and transparency, or turn the background off.

Available on the web and on Windows, macOS, and Linux, with layouts for desktop, tablet, and phone. The interface and help are available in Simplified Chinese, Traditional Chinese, and English.

<details>
<summary><b>Under the hood · How Tsukuyomi finds and ranks earlier passages</b></summary>

Enable [on-device embeddings](public/help/en-US/local-embedding.md) to search memories and chapters by meaning. Chapter search combines titles, text, and local excerpts. You can also use Horizon reranking for active searches.

The assistant and MCP agents can use `subqueries` to supply two separate topics or one rephrasing of a first event in the language of the book. Check the passage to confirm the event. The assistant and MCP return `diagnostics` showing whether the model returned scores, whether reranking was applied and why it fell back. When reranking is enabled on this device, repeat a query with `rerank: false` to see the initial ranking. This affects only that request. Run `bun run eval:retrieval` to compare nine probes and inspect event rankings and passage context in a separate synthetic book.

For ambiguous actions, the assistant and MCP agents can pass a `contrast` sentence with the roles swapped. Check `direction` in `diagnostics.ranks` against the source passage.

On a book’s details page, open Tasks and choose Test vector search from the vector indexing menu. Search for chapters and expand Ranking comparison to see the initial rank, effective rerank and actual weight. When reranking applies, four weight caps share a single model run. The evaluation also runs eight synthetic probes with both automatic excerpts and linked summaries.

</details>

## 🆕 What’s new in v0.21.1

- **Edit a translation without rebuilding the index.** If the source text hasn’t changed, edits to a translation or translated chapter title and changes to the target language refresh the preview and reuse existing chapter vectors. Empty chapters and long single-paragraph memories no longer trigger repeated work.
- **Open several tabs without duplicating work.** Tabs coordinate embedding jobs. The queue tracks waiting, running, completed, and failed jobs, with separate time estimates for memories and chapters.
- **How long will the rebuild take?** Check scanning status, remaining jobs, and live progress under **Background · Embeddings** in the task center. Filling gaps or rebuilding resumes a paused queue. The memory panel shows only memory jobs.

[Read the v0.21.1 release notes (Chinese)](public/releaseNotes/RELEASE_NOTES_v0.21.1.md) · [Full changelog](https://github.com/rozx/Tsukuyomi/releases)

## 🚀 Quick start

1. **Open Tsukuyomi.** Use the [web app](https://tsukuyomi.rozx.moe/) or [download the desktop app](https://github.com/rozx/Tsukuyomi/releases/latest). No Tsukuyomi account needed.
2. **Choose a model.** In **AI models**, add a model with your API key. Set defaults for translation, proofreading and polishing, and the assistant.
3. **Bring a book.** Create a task in **AI import**, add a link or files, and click **Let Tsukuyomi organize**. Review the draft chapters and confirm the import.
4. **Translate a chapter.** Open a chapter and click **Translate chapter**. Ready for more? Select several chapters in the table of contents and follow the batch in the task center.

> [!TIP]
> The Japanese novel sites `ncode.syosetu.com`, `novel18.syosetu.com`, `kakuyomu.jp`, and `syosetu.org` have built-in rules: choose **Import from website** in the library to fetch a book directly, then check for updates from the library later.

For a fuller walkthrough, see [Quick start](public/help/en-US/front-page.md) and the [AI import workspace guide](public/help/en-US/import-guide.md).

## 📸 Screenshots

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

<details>
<summary><b>Tablet and phone</b></summary>
<br />

On tablets, source and translation sit side by side:

<img src="public/screenshots/en-US/tablet-reader.webp" alt="Reader on a tablet" width="100%" />

On phones, a bottom tab bar and slide-up sheets take over:

<table>
<tr>
<td width="25%"><img src="public/screenshots/en-US/mobile-index.webp" alt="Home on a phone" /></td>
<td width="25%"><img src="public/screenshots/en-US/mobile-library.webp" alt="Library on a phone" /></td>
<td width="25%"><img src="public/screenshots/en-US/mobile-reader.webp" alt="Reader on a phone" /></td>
<td width="25%"><img src="public/screenshots/en-US/mobile-chat.webp" alt="Assistant on a phone" /></td>
</tr>
</table>

</details>

<sub>The demo library in these screenshots uses public-domain works from <a href="https://www.aozora.gr.jp/">Aozora Bunko</a>; the covers are generated by the screenshot script.</sub>

## 🔒 Privacy and data

- **Local storage**: books, translations, terms, memories, settings, and import tasks are stored in IndexedDB, in the current browser or the desktop app’s data directory.
- **AI requests**: translation, chat, and AI import send the text they need to the model service you configured. In the browser, requests to public endpoints go through a CORS proxy by default, which you can turn off per model; the desktop app connects directly.
- **Keys**: model API keys are stored on your device with the model settings and are not additionally encrypted; with Gist sync on, they are uploaded together with the model settings. The GitHub sync token never leaves the current device.
- **On-device embeddings**: semantic search over memories and chapters runs inside the browser or desktop app, and no text is sent to an external embedding service.
- **Gist sync**: off by default. When enabled, it syncs books, memories, models, covers, and app settings; AI import tasks and drafts stay on the current device.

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

| Layer                | Technology                                                                                 |
| :------------------- | :----------------------------------------------------------------------------------------- |
| Frontend             | Vue 3.5 · Quasar 2 · TypeScript 5.9 · Pinia 3 · PrimeVue 4.5 · Tailwind CSS 3.4 · Vue-i18n |
| Desktop              | Electron 45, sharing one codebase with the web SPA                                         |
| AI                   | Vercel AI SDK (OpenAI-compatible · Google · Anthropic) with a tool-calling loop            |
| On-device embeddings | Transformers.js · `bekko-embedding-v1-a25m` · WebGPU first, WASM fallback                  |
| Storage and sync     | IndexedDB (`idb`) · GitHub Gist (`@octokit/rest`) · incremental sync over a hash manifest  |
| Scraping             | Puppeteer (desktop) / CORS proxy (web), falling back to Firecrawl when blocked             |
| Testing and quality  | Vitest · ESLint · vue-tsc · Fallow                                                         |

</details>

Developer docs (in Chinese): [Build troubleshooting](docs/BUILD_TROUBLESHOOTING.md) · [Theme guide](docs/THEME_GUIDE.md) · [Translation guide](docs/TRANSLATION_GUIDE.md) · [Wiki sync](docs/WIKI_SYNC.md) · [Agent guide](AGENTS.md)

## 🤝 Contributing

Issues and pull requests are welcome, and so is feedback on translation quality and day-to-day use. Before submitting code:

1. Run `bun run lint && bun run type-check && bun run quality-check`.
2. For changes to runtime logic, write a failing test first, then implement (tests live in `src/__tests__/`).
3. Check UI changes at desktop, tablet, and phone widths, and follow the device-variant rules in [AGENTS.md](AGENTS.md).

Routine PR checks run ESLint, type checking, static Fallow analysis and affected tests. A separate test run checks Electron security, chapter and volume titles, translation keys and help content in all three languages. In-app help Markdown also triggers these checks. The same checks cover `browser-retrieval.ts` and `event-probes.ts`. Changes to translations, IndexedDB, chapter embeddings or the local reranker split affected tests across three parallel jobs. Documentation-only changes skip application checks. PRs that only add or edit workflows, the CI scope selector or its tests run actionlint and CI self-tests. Mixed changes also run the applicable application checks. Source deletions, dependency changes and test configuration changes trigger the full suite.

Before merging, check that the **latest commit** passed the full suite with coverage. Marking a PR ready for review, approving it or entering the merge queue triggers this check. After a later push, select the branch under **Actions → CI → Run workflow**. A direct merge does not trigger a pre-merge check. The default branch gets a daily repository-wide report at 03:17 UTC.

## 📄 License

[Apache License 2.0](LICENSE)

<div align="center">
<img src="public/icons/favicon-96x96.png" width="40" height="40" alt="Tsukuyomi · 月詠" /><br />
<sub>“You said just one chapter… Shall we turn one more page?”</sub>
</div>
