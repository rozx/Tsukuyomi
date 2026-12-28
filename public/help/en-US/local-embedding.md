# 🧬 Local Embeddings {#local-embedding-section-1}

Local embeddings are Tsukuyomi's **offline semantic retrieval engine**. A browser model turns memories and chapters into vectors so AI can find context by meaning rather than keywords. Vector computation stays on the device and consumes no AI API usage. Vectors are **local device state**: cloud sync (Tsukuyomi Cloud or GitHub Gist) uploads memory content but not vectors, so each device builds its own. Context selected for AI still goes to the configured model provider; see the privacy notes below.

> This guide is for users who want to understand or troubleshoot local embeddings. For controls, see [Settings → Local embeddings](/help/settings-guide#settings-guide-section-30). For memory workflows, see [Story memories](/help/book-details-memory).

---

## 1. Capabilities {#local-embedding-section-2}

When enabled, background indexing covers:

- **Memories**: summary and content are split at paragraph/sentence boundaries into segments of at most 1200 characters and embedded separately, avoiding semantic drift from truncating long memories. During translation the source text is cut into pieces of roughly 160–400 characters and compared with each memory segment; the highest similarity is the semantic evidence for recalling that memory. AI can also call `search_memories` with natural-language queries.
- **Chapters**: paragraphs form chunks targeting 100 characters; title plus first paragraph has its own chunk. `query_chapter` retrieves relevant passages in natural language without pre-generated summaries.

Chapter semantic vectors consistently encode the source text so translated and untranslated chapters remain comparable; the target translation is used only when source text is missing. Keyword search, previews, and full-text indexes retain the source and the selected translation for the current target. Caches validate both a source-only semantic signature and an input signature covering target language and translated snippets: when the source text and original title have not changed, editing translations, translated titles, or switching the book's target language refreshes keywords, previews, and target language in place and reuses existing vectors without re-running model inference. Background rebuild runs only when source text, model version, or chunk structure changes (or when legacy caches lack a semantic signature). Old-target computations cannot overwrite the new cache, and querying an outdated target or an unfinished rebuild reports a rebuilding state. Name expansion uses originals and current-target term/character/alias translations, never another language. Shared memories and memory vectors are retained across target changes.

For vague plot queries, a small set of candidates is reranked using source paragraphs so surrounding text does not obscure the relevant event. Queries with a clear match retain the full chunk context, and repeated queries reuse cached vectors. If reranking fails, the original ranking is retained. All computation stays in the browser and adds no AI API requests.

**Chapter and memory retrieval**

- The index encodes the original title separately and extracts representative passages from the beginning, middle and end of the chapter on this device. No generative AI calls are needed. Matching previous index layouts and signatures allow reuse of body vectors. Exact original and current translated titles take priority.
- To supply a synopsis, enter it as a memory summary in the same book. Add `@chapter c37` on its own line in the body. Replace `c37` with the actual chapter ID, which you can ask the assistant to look up. Chapter numbers are separate. The most recently edited link wins. The synopsis contributes to keywords and reranking immediately and to semantic search once its memory vector is ready.
- The AI assistant and external agents maintain triggers when they create or update translation memories. For example, a first-person pronoun rule might use `@trigger 俺`, and a currency rule might use `@trigger 銀貨, 銅貨`. Agents select terms from the source, add missing terms, and remove obsolete or duplicate ones. No manual upkeep is needed. Score, count and character limits still apply. Markers sync with the memory.
- For older memories without `@trigger`, translation can still match short source terms in explicit mappings such as `「僕」 → “I”` or `銅貨、銀貨 分别译作铜币、银币`. This uses the source side of the mapping and requires no index rebuild. When the assistant next updates the rule, it checks the source before adding triggers.
- **Settings → Local embeddings → Search ranking** is off by default and applies to this device only. Enabling it downloads Horizon Small Q8 (about 303 MB including the tokenizer). The worker tries WebGPU first and falls back to single-threaded WASM. Ambiguous chapter queries select up to 8 of the top 24 candidates before final filtering and combine titles, summaries and matching passages. Active memory searches rerank at most 4 entries. Automatic translation context selection skips this step.
- To trace an event, the assistant can rephrase it in the source language to distinguish learning, first attempts and later use. To check who did what to whom, run a separate query with a `contrast` sentence that swaps the roles. Keep both sentences within 128 characters and omit `subqueries`. The extra local reranking pass reports `direction` as `forward`, `reverse` or `unclear`. A null or absent field means no comparison was available. Verify the event in the source passage.
- On a cold start, the first eligible search starts loading the model. Searches keep their original order while the worker is loading, busy or unavailable. Retry in Settings. Turning it off releases the worker and keeps the download cache. A relevance score cannot confirm that an event happened.

When disabled:

- Memories are recalled by literal evidence only: source spellings written on their own in a memory, the chapter title, and the terms and characters a memory mentions. Similar meaning expressed differently may be missed.
- `query_chapter` and its prompt guidance are removed.
- The task center's "Background · Embeddings" section is not shown.

---

## 2. Model and execution {#local-embedding-section-3}

### Default model {#local-embedding-section-4}

- **Model**: `hotchpotch/bekko-embedding-v1-a25m`, the Bekko a25m multilingual encoder.
- **Architecture**: about 123M total parameters and 25M active parameters, supporting 100+ languages including Chinese, Japanese, and English.
- **Dimensions**: full **384**, L2-normalized.
- **Pooling**: mean pooling over valid tokens. Query and document use the same encoding path without task prefixes.
- **Default artifact**: official `onnx/model.onnx`, about **190 MiB**. The static vocabulary table is int8-compressed while Transformer computation remains fp32. `dtype: fp32` selects this compact artifact, not a full fp32 vocabulary table.
- **Version**: `bekko-embedding-v1-a25m@384@mean@raw`. Changes to model ID, dimensions, pooling, or input scheme update the version; old memory and chapter vectors become stale and must be recomputed (see section 5).

Memory recall relevance is calibrated for this model; the other models compared on a labelled benchmark were not clearly better, so the default model stays the same.

> **Upgrading from GTE**: users who previously used the GTE model must download the Bekko model, and all existing vectors must be rebuilt. Until the model finishes downloading, memories are recalled by literal evidence only (source spellings, chapter title, terms and characters). Once the model is ready, an old memory whose vector has not been rebuilt is judged by literal evidence alone, so with strong enough evidence it can still be auto-injected or found by `search_memories`. Chapter semantic search is unavailable until rebuilt. Opening a book's details page rebuilds that book's vectors automatically, so rebuild soon after upgrading.

### Backends {#local-embedding-section-5}

Model loading, tokenization, and inference run in a dedicated browser Web Worker, off the page's main thread, so the interface does not freeze during download or inference. Everything still runs locally without a server. WASM uses one thread inside the Worker and does not require cross-origin isolation. The Worker first checks for an available WebGPU adapter and device. If none is available, it loads WASM directly; if WebGPU initialization fails, it also falls back to WASM automatically. Both backends use the same default artifact.

| Backend    | Artifact and computation                         | Size     | Use                                                    |
| :--------- | :----------------------------------------------- | :------- | :----------------------------------------------------- |
| **WebGPU** | Default ONNX; int8 vocabulary / fp32 Transformer | ~190 MiB | Desktop browsers with WebGPU support                   |
| **WASM**   | The same default ONNX artifact                   | ~190 MiB | Browsers without an available WebGPU adapter or device |

> An unavailable adapter selects WASM for the session. Clicking "Reload" in settings checks WebGPU again. Actual inference speed depends on hardware, input length, and backend.
>
> **WebGPU power mode**: to avoid waking a discrete GPU and spinning up fans on laptops and dual-GPU devices, both local embeddings and search reranking initialize WebGPU with "Low power (recommended, prefer integrated GPU)" by default. You can switch to "High performance (prefer discrete GPU)" under **Settings → Local embeddings**. This preference applies only to this device (not synced); switching automatically reloads already-loaded models from the browser cache and has no effect on the WASM backend.

### Mobile restriction {#local-embedding-section-6}

When Quasar detects a physical mobile device, the "Enable local embeddings" switch is **locked** off. The "Local embeddings" settings tab is still visible, but the switch is grayed out and the reason is shown. Browser WASM memory limits, typically around 2 GB, make loading the model and running several inference chunks prone to crashes. Memories are still recalled by literal evidence (source spellings, chapter title, terms and characters). Because vectors are not synced, vectors built on a desktop do not appear on a phone.

This check uses the device type, not the window width: narrowing a desktop browser window does not count as a mobile device.

---

## 3. Enable embeddings {#local-embedding-section-7}

1. Open **Settings → Local embeddings**.
2. Turn on "Enable local embeddings". If the browser has not cached the model yet, the download **starts immediately** (about 190 MiB, the same for WebGPU and WASM) with no confirmation popup. If the status later shows "Not loaded", you can also click "Download model" to start manually. **Keep a stable connection and the window in the foreground.**
3. During the download, the settings card shows "Model loading progress" with a percentage, followed by the current phase: "Preparing model files…" → "Downloading model files…" → "Initializing model…".
4. Browser Cache Storage retains the model, so **later launches warm it up automatically without downloading again**.
5. Once the status shows "Ready", continue to the next step.
6. Open any book, click "Tasks" in the top bar, and use the "Background · Embeddings" section (see section 4) to inspect that book's chapter and memory vectors or backfill missing ones.

About the progress display:

- The percentage counts only bytes of `.onnx` weight files, so finishing config or tokenizer files does not inflate it.
- While the total weight size is unknown, the bar is indeterminate (animated); it switches to a percentage once the size is known.
- The download phase tops out at 95%, leaving the rest for model initialization. When initialization finishes, the progress block collapses and the status becomes "Ready".
- Progress never goes backwards: automatic retries and the WebGPU → WASM fallback keep the value already shown.
- Leaving and reopening the settings page restores the current loading progress.

---

## 4. The task center's "Background · Embeddings" section {#local-embedding-section-8}

Embeddings have no separate entry button or drawer. While local embeddings are effectively enabled, the "Tasks" task center in the top bar shows a "Background · Embeddings" section above "Other AI activity". The desktop/tablet popover and pinned floating panel and the mobile bottom sheet show the same content; when local embeddings are off or on a physical mobile device, the section does not appear. Availability follows the effective local embeddings setting, independently of layout breakpoints, so narrowing a desktop browser keeps it usable.

Background embeddings do not count toward chapter tasks' counts, concurrency slots, or queue order. When only embeddings are running, the task center chip shows a pulsing dot (without a progress bar); while embeddings are paused, suspended for sync, or deferred during translation, the chip counts as idle.

### Section header and queue {#local-embedding-section-9}

- **Section header**: the "Background · Embeddings" title, the total remaining count (including in-flight items so the final item does not drop to 0 early), and a "Pause embeddings" / "Resume embeddings" button. During cloud sync it shows "Syncing, will resume after"; while chapter translation, polishing, or proofreading tasks are running, it shows "Translating, will resume after" and pauses the background queue automatically. Click the title to collapse or expand the section (collapsed by default); the collapsed state is remembered.
- **Queue line** (when expanded): shows "Scanning pending items…" while scanning; while running, shows "This book · {kind} ×{count}" for this book, or, highlighted, "Another book · {kind} ×{count}" with that book's **title**. During batch backfills or forced rebuilds it also displays live queue session progress ("completed / total" with a progress bar) and a "{count} failed" notice when failures occur. Time left is estimated from separate recent-batch timing windows for memories and chapters and summed. When the queue is idle it shows "Queue idle"; while paused it shows "Paused · N pending". The queue is shared across books, so it can include other books' tasks.
- **Outdated vectors**: when stale vectors exist (mismatched model version, target language, input signature, or missing title chunk), it shows "Outdated vectors: N chapters / N memories"; click "Rebuild" to queue them. The notice hides while that rebuild runs, and after the queue finishes, the latest counts decide whether it appears again. Stale vectors are not counted as embedded, so totals may drop noticeably after an upgrade.

> Stale records are **not** recomputed automatically for every book. Missing and stale non-empty chapters and memories are queued automatically only for a book whose details page is opened while the model is ready (including when switching books or when the model finishes loading while that page is open). For other books, open them to trigger this, or click "Rebuild" / "Backfill missing" in that section.

### This book's counts and actions {#local-embedding-section-10}

When the section is expanded on a book details page:

- It shows the current book title and a "Backfill missing" button, which queues this book's unembedded or stale non-empty chapters and memories together.
- **"Chapter vectors" / "Memory vectors"**: each shows "Embedded X / Y" (X counts fresh items matching the current model version and signatures; for chapters, Y counts non-empty embeddable chapters only, excluding empty chapters and orphaned chunks from deleted chapters) and a progress bar.
- **"⋯" menu**:
  - "Rebuild this book's chapter embeddings": forces recomputation of every non-empty chapter in the book, with live progress visible in the session bar above.
  - "Test vector search": opens the query dialog (see below).
  - "Embedding settings": opens **Settings → Local embeddings**.
- "Backfill missing", "Rebuild", and "Rebuild this book's chapter embeddings" are available while the model is "Ready" and the queue is neither running, scanning, nor suspended by cloud sync, preventing duplicate clicks; if you had manually paused the queue (and sync is not active), clicking any of these actions automatically resumes execution. "Test vector search" only needs the model to be ready.

Outside a book details page, the section shows only the global queue status, with the hint "Open a book to backfill or rebuild its embeddings".

**Test vector search dialog**: the intro reads "Describe a scene, character relationship, or keyword to search this book’s chapters and memories." Enter a query, then click "Query chapters" or "Query memories" (Enter runs a chapter query; for memory queries, relevance is the stronger of semantic confidence and literal overlap, memories without a usable vector are judged by literal evidence alone, and everything at or above the minimum relevance is returned). The dialog closes automatically when you switch to another book or leave the book details page.

- Before a search, the dialog shows a "Find scenes and memories" prompt.
- While a search runs, a loading state appears.
- Results are ranked by relevance, each with its rank number and score (hover tooltip "Relevance"). Select a chapter result to open the chapter, or a memory result to view its details.
- Expand Ranking comparison after a chapter search returns results to see the initial rank, rerank and actual weight. When reranking applies, the percentage columns show how different weight caps affect rank using a single model run. A dash means the chapter skipped reranking or fell outside the top five.
- The assistant and MCP agents can use `subqueries` to supply two separate topics or one rephrasing of a first event in the language of the book. Check the passage to confirm the event. The assistant and MCP return `diagnostics` showing whether the model returned scores, whether reranking was applied and why it fell back. When reranking is enabled on this device, repeat a query with `rerank: false` to see the initial ranking. This affects only that request. For ambiguous actions, the assistant and MCP agents can pass a `contrast` sentence with the roles swapped. Check `direction` in `diagnostics.ranks` against the source passage.
- This helps tune settings or investigate why a memory was not injected.

### Refresh and compute cost {#local-embedding-section-11}

This book's counts inspect the book's vectors in a single batched database read, refreshing only while the task center is open (or the pinned panel is expanded) and the section is expanded, with events from the same batch combined into a single read; nothing is read while the task center is closed or the section is collapsed. Queue progress always updates in the background (it is only a lightweight count), so the chip can show embedding activity even if you have never opened the task center. When multiple browser tabs are open, the background queue coordinates via a browser lock so only one tab runs inference per turn, then broadcasts completion to refresh counts in other tabs without duplicate work.

Background memory and chapter inference uses groups of at most four inputs, split by length to reduce padding overhead. Interactive queries and paragraph reranking use groups of at most eight and take priority over waiting background jobs. Pauses between background batches reduce sustained CPU / GPU use, so whole-book rebuilds may take longer. Chapters can pause between batches; unfinished chapters remain queued and restart on resume, with results saved only after the whole chapter finishes.

The model version and backend (WebGPU or "WASM (slow)") are shown in the "Embedding model" group under **Settings → Local embeddings**.

---

## 5. Versions and stale vectors {#local-embedding-section-12}

`MODEL_ID + dimensions + pooling + input scheme` together define the embedding space. Changing any of them puts old and new vectors in different spaces, makes cosine scores meaningless, and requires recomputation.

`MODEL_VERSION` records the current space and is stored on each embedded memory/chunk. Retrieval, backfill scanning, and UI stats share one staleness rule (`isMemoryEmbeddingStale` for memories, and single-transaction chapter inspection for chapters; editing a memory's summary or content also clears its old vectors atomically in the write transaction):

- **Current**: eligible for semantic retrieval and counted as embedded.
- **Stale**: semantic scoring is skipped, and backfill scanning queues a rebuild. While the model is ready, other memories still use semantic evidence. A stale record (or a new memory not yet embedded) is judged by literal evidence alone: source spellings, the chapter title, and the terms and characters it mentions.

**A model upgrade does not lose data**: old records and memory content are kept, and until rebuilt these memories are retrieved or injected only when their literal evidence reaches the minimum relevance; after rebuilding, full capability returns.

While local embeddings are enabled, startup removes **old model caches** such as `embeddinggemma` and `qwen3-embedding` from browser Cache Storage to reclaim disk space. The old GTE model cache (about 340–465 MB) is **intentionally kept** for now and not deleted automatically; to reclaim that space, clear this site's data in the browser (the current model then needs to be downloaded again).

---

## 6. Sync suspension {#local-embedding-section-13}

Cloud sync and revision restoration temporarily suspend the queue through a **dedicated gate**:

- Either `isSyncing` or `isRestoringSyncSnapshot` closes the gate.
- Reopening resumes **only** work suspended by the gate, preserving a manual "Pause".
- A batch still running inference when the gate closes is not written: memory and chapter work goes back to the queue and is recomputed from the synced content once the gate opens.
- This avoids vector writes racing `overwriteFromSnapshot` or indexing partially restored data.

In the UI: during sync, the header of the task center's "Background · Embeddings" section shows "Syncing, will resume after" and disables "Backfill missing", "Rebuild", and "Rebuild this book's chapter embeddings". The pause / resume button reflects your own pause state; clicking "Resume embeddings" during sync still waits until sync finishes before processing starts. When sync finishes, the queue continues automatically without a click; if you clicked "Pause embeddings" during sync, the queue stays paused afterwards.

**Automatic pause during translation**: while chapter translation, polishing, or proofreading tasks are running, the background embedding queue also pauses automatically so it does not compete with foreground work for CPU/GPU, and the section header shows "Translating, will resume after". Processing resumes automatically when those tasks end while preserving any manual pause; if cloud sync and translation overlap, "Syncing, will resume after" takes precedence.

---

## 7. Troubleshooting {#local-embedding-section-14}

### Download stays at 0% {#local-embedding-section-15}

- **Check the network**: the model is hosted on the Hugging Face CDN. Automatic retries wait 3, 8, and 20 seconds, up to three attempts. Inspect requests in the browser's Network panel for details.
- **Proxies**: corporate networks/VPNs may block the CDN. Try "Proxies" settings (web only) or allowlist the CDN in the browser.
- **Disk space**: the model is about 190 MiB. Keep at least about 250 MB free for browser Cache Storage (config files and vector data add a little more); insufficient disk can interrupt the download.

### Status remains "Load failed" {#local-embedding-section-16}

- Read console errors prefixed `[EmbeddingService]`. Common causes:
  - WebGPU driver incompatibility falls back to WASM; if WASM fails too, browser memory may be insufficient.
  - Switching away from the tab for a long time during the first load may time out. Reopen the app; cached startup is faster.
- In **Settings → Local embeddings**, click "Retry" when loading has failed or "Reload" when the model is ready; both release the old model and check WebGPU again. The task center's "Background · Embeddings" section has no reload button. After a Worker crash or request timeout, unfinished jobs remain queued and resume when the model recovers. Incomplete chapters never replace a saved chapter cache.

### Poor retrieval {#local-embedding-section-17}

- Use the "Test vector search" dialog (in the "⋯" menu of the task center's "Background · Embeddings" section) to run the query directly and inspect the results.
- If a memory/chapter that should match is missing, check whether it is stale (the section shows an "Outdated vectors" notice). Click "Rebuild" or "Backfill missing", then test again.
- Mixed-language queries are supported natively. Enter plain text without a prefix; query prefixes were removed in v0.14.3.

### Queue still active after disabling {#local-embedding-section-18}

This usually means a batch was running when you turned the switch off. The current batch finishes before the queue stops; forced interruption would discard that batch. The task center's "Background · Embeddings" section is hidden immediately; unprocessed items stay queued and continue automatically when you re-enable local embeddings.

---

## 8. Privacy and offline use {#local-embedding-section-19}

- Inference runs in a browser Worker without an external embedding API.
- Model weights download once into Cache Storage and can load offline.
- Cloud sync (end-to-end encrypted with **Tsukuyomi Cloud**, or **GitHub Gist**) syncs memory content, but **memory vectors and their model version tag are always stripped before upload** (see [Sync settings](/help/settings-guide#settings-guide-section-19)). Vectors stay strictly in local IndexedDB on each device with local embeddings enabled and never leave the device.

---

## Related guides {#local-embedding-section-20}

- [Settings → Local embeddings](/help/settings-guide#settings-guide-section-30)
- [Story memories](/help/book-details-memory)
- [Translation workflow](/help/book-details-translation)
- [System bar and navigation](/help/toolbar-guide)
