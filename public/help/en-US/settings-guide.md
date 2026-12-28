# ⚙️ Settings Guide {#settings-guide-section-1}

This guide describes the settings available in the current version, organized by tab.

> Since v0.10.1, settings use the `/settings` route. Desktop/tablet show a Back button; mobile integrates settings into its bottom tabs.

---

## 📌 Open and close {#settings-guide-section-2}

- Open **Settings** in navigation or visit `/settings`.
- Use the upper-left Back button to return.
- The first visit opens **General**; after that, the last selected tab is remembered.

---

## 🧭 Tabs {#settings-guide-section-3}

0. General
1. AI models
2. Proxy (Web only)
3. Website mappings
4. API keys
5. Sync
6. Local embeddings
7. Scraper
8. Import/export
9. About (since v0.13.0)

> Electron omits Proxy because it connects directly. Physical mobile devices disable local embeddings and gray out the controls.

---

## 🌐 General {#settings-guide-general}

**Interface language** offers Simplified Chinese, Traditional Chinese, and English. Without a saved preference, system languages are matched in order: Traditional script and Taiwan/Hong Kong/Macau use Traditional Chinese; Simplified script, mainland China, and Singapore use Simplified Chinese; English regions use English. Other languages fall back to Simplified Chinese.

A manual choice persists across restarts and is included in settings sync. A synced preference updates the interface immediately. Switching languages does not translate previous messages, user instructions, character descriptions, memories, historical release notes, or novels.

A new book takes the interface language as its target when actually created. Change an existing target under **Book details → Settings → Translation settings**. Running AI tasks retain their startup languages; new executions use the changed settings.

### Animated background {#settings-guide-reading-background}

The home page, library, reader, and other pages share one background across desktop, tablet, and phone. The default **Moonlit reading** scene shows Tsukuyomi blinking, nodding, and turning a page. While the assistant panel is open, only stars and mist remain along the right edge, and the illustration returns when you close the panel. On tablet, the left sky sits behind the navigation rail, while non-reader workspace pages and narrow reader margins automatically step down to quiet stars and mist, restoring the full illustration once the margin widens (for example, when collapsing the catalog sidebar). On phone, every page uses a light starfield and soft edge mist so reading stays clear. Choose **Silver orbits** for a sky without the character, or turn off **Show animated background**. In both styles, mist drifts along the edges and follows the same speed and transparency settings. Stars drift and twinkle as you read, and stars and mist shift with your scroll progress—nearby layers move farther than distant ones. In both styles, the moon moves with its orbits and glow, and in Moonlit reading Tsukuyomi rides the crescent. When you stop scrolling, the scene holds its position while the stars keep twinkling. Animations pause automatically while the window is unfocused, and the canvas refresh rate lowers during active chapter translation tasks to reduce resource use. The style cards preview **Animation speed** (0.25–1.5×, default 0.75×) and **Transparency** (default 72%, fully hidden at 100%) on desktop, tablet, and phone. Switching off the background keeps your preferences. Reduced motion keeps the scene still.

All four preferences sync together. The most recent background change wins, even if you later change an unrelated setting on another device.

### Task queue {#settings-guide-task-queue}

**Max concurrent tasks** sets how many chapter translation, polishing, and proofreading tasks run at once (1–5, default 2), shared across all books. Raising it starts queued tasks right away; lowering it does not interrupt running tasks. Single-paragraph tasks and assistant chats do not use these slots. See [Task queue and task center](/help/book-details-translation#book-details-translation-section-9).

### Desk companion {#settings-guide-desk-pet}

**Show Tsukuyomi desk companion** (on by default, desktop only): while the task center or assistant panel is closed, Tsukuyomi in the bottom-right corner shows translation and assistant progress; click it to open the assistant panel. Turning it off hides the companion and its bubble right away. See [System bar and navigation · Desk companion](/help/toolbar-guide#toolbar-guide-desk-pet).

## 1) 🤖 AI models {#settings-guide-section-4}

Configure default task models.

### Default tasks {#settings-guide-section-5}

- Translation
- Proofreading/polishing
- Terminology translation
- Assistant

### Selection rules {#settings-guide-section-6}

- Selectors show only enabled models marked eligible for that task.
- Each task can be **Not set**.
- Each task's selection has its own modification time and syncs with app settings, merging per task. Editing other settings does not override it. If two devices change the same task at the same moment, clearing the selection wins.
- If the selected model has not synced to this device yet or was deleted, the selection is kept and the selector temporarily shows **Not set**. The task then falls back to the first enabled model eligible for it.
- Only when the model still exists but is disabled or no longer eligible does the AI model page clear the selection. This check waits while sync or a revision snapshot restore is running, or while models are still loading.

---

## 2) 🌐 Proxy (Web only) {#settings-guide-section-7}

Configure the CORS proxy used for Web page access.

### Enable proxy {#settings-guide-section-8}

- **Enable proxy** makes scrapers and network tools prefer proxy access. AI model requests with CORS proxy enabled (including their API keys) also go through the selected proxy server, so only use a proxy you trust.

> Automatic cycling through the proxy list was removed. Failed requests use Firecrawl fallback instead; see API keys and Website mappings.

### Default proxy and URL {#settings-guide-section-9}

- Select a proxy service; CORS Tsukuyomi is the default.
- URLs support an `...{url}` template.
- Selecting a listed service locks the URL field to its value.

### Manage proxies {#settings-guide-section-10}

- Add a name, URL, and optional description.
- Edit or delete a proxy.
- Test against `https://www.duckduckgo.com`.
- Drag to reorder.

Other listed proxies are used only when selected as the default or assigned to a website mapping.

### Notes {#settings-guide-section-11}

- This tab appears only outside Electron.
- Some built-in sites still use app `/api/...` routes when proxy is off.
- Public AI requests on Web follow both the global proxy switch and the model's CORS proxy switch. When both are on, they use the Proxy URL configured here.
- Same-origin, local, and LAN requests, as well as cover display and uploads, connect directly without an external CORS proxy.

---

## 3) 🗺️ Website mappings {#settings-guide-section-12}

Assign ordered fetch methods to a website. Available on Web and desktop.

### Fetch order {#settings-guide-section-13}

1. If Firecrawl is first in the mapping and fallback is enabled, fetch with Firecrawl directly.
2. Otherwise try mapped CORS proxies in order, or the default proxy without a mapping. With proxy off, use `/api/...` or direct access. Desktop always connects directly. Network errors, timeouts, 429, and 5xx receive one delayed retry.
3. If access is still blocked by 403, 429, 5xx, network errors, or an anti-bot page such as Cloudflare, use Firecrawl when enabled. A missing page such as 404 does not trigger fallback.

Apart from Firecrawl, fetches are queued per target site: one request at a time, at least 1 second apart. After 3 refusals in a row from the same site (403, 429, or an anti-bot page; any other result in between, such as a success, a network error, or a 404, restarts the count, while cancelled requests do not affect it), requests to it pause for about 5 minutes; switching proxies or retrying within one request counts once. While a site is paused, Firecrawl is used when fallback is enabled; otherwise the request fails, and batch imports and update checks stop taking new chapters while keeping the ones already fetched. All tabs of the same browser share this queue, spacing, and refusal count: importing or checking the same site in several tabs sends the requests one after another, and once any tab pauses a site, the other tabs stop requesting it for the rest of the pause. If the browser lacks cross-tab coordination (Web Locks) or local storage is unavailable, each tab counts separately.

### Automatic mapping {#settings-guide-section-14}

- **Add a mapping automatically when only Firecrawl works** puts Firecrawl first after a successful fallback, so future requests skip proxy attempts.
- Requires the Firecrawl fallback switch under API keys.
- This happens without a notification. Remove/reorder Firecrawl if proxy access becomes usable again.

### Manage mappings {#settings-guide-section-15}

- Enter a domain or URL, choose a CORS proxy or Firecrawl, and add it.
- Up to **three** entries per website; reorder or enable/disable in the edit dialog.
- Desktop marks CORS entries inactive because it connects directly. Firecrawl entries still apply.

---

## 4) 🔑 API keys {#settings-guide-section-16}

### Tavily search key {#settings-guide-section-17}

- Used for AI search/page reading in chat, import metadata, and translation/polishing/proofreading.
- Save to local settings. Clear and save to remove it.

### Firecrawl {#settings-guide-section-18}

- **Enable Firecrawl fallback** is on by default. It fetches blocked pages and supplies chat/import search and page reading when Tavily is absent or fails. URLs and search text are sent to Firecrawl.
- **API key** is optional. Without one, keyless mode has daily per-IP limits and credits; exact values are not published.
- Saving checks credits first; an invalid key is not saved.
- **Check credits** shows remaining/plan credits and the billing-period end for a saved key.
- When credits run out, batch import/update checking stops but keeps fetched chapters. Continue later or after adding credits.

When sync is enabled, Tavily and Firecrawl keys sync independently by each key's modification time, and clearing and saving a key also syncs; switching settings tabs or changing other settings does not override key changes. With **Tsukuyomi Cloud**, use **Include API keys in Cloud Sync** under **Settings → Sync** to control whether these keys are uploaded; with **GitHub Gist**, they are uploaded with app settings.

---

## 5) 🔄 Sync {#settings-guide-section-19}

Choose a sync method and manage multi-device synchronization.

### Sync Method (pick one) {#settings-guide-sync-provider}

The **Sync Method** cards at the top pick the single active sync option on this device (stored locally per device and never overwritten by remote sync):

- **Disabled**: keep all data on this device only, with no cloud sync.
- **Tsukuyomi Cloud (Recommended)**: official zero-knowledge end-to-end encrypted cloud sync with on-demand chapter loading, multi-device incremental sync, and API key sync controls.
- **GitHub Gist**: sync to a private GitHub Gist using a personal token, with revision history restore and leftover file cleanup.

Switching methods automatically disables the previous method while preserving its saved credentials so you can switch back anytime. When switching away from an unlocked **Tsukuyomi Cloud** vault while some chapters or memories are not cached locally yet, a dialog lets you **Hydrate All & Switch** (batch-downloading all remaining cloud content with live progress first) or **Switch Directly (Local Data Only)**. If stale cloud incompleteness markers remain while another sync method is active, a banner at the top offers **Clear stale markers**.

### Tsukuyomi Cloud (End-to-End Encrypted Sync) {#settings-guide-cloud-sync}

Connects directly to the official cloud backend (`https://api.tsukuyomi.rozx.moe`). All books, chapters, translations, memories, and settings are compressed with Gzip and encrypted locally with a random 256-bit data encryption key (`AES-256-GCM`) before upload. Your master password derives keys locally via `PBKDF2-SHA256` (600,000 iterations) and `HKDF-SHA256`; the server never sees your plaintext master password, vault key, or library contents.

- **Register, Sign In, and Recovery**:
  - **Register**: split into two steps — **1. Verify Email** and **2. Set Master Password** — protected by Cloudflare Turnstile **Human Verification** (including a secure hosted challenge for the Electron desktop app). Enter your email and select **Send Code** (or **Already have a code?** if you already have one), then enter the 6-digit code and a strong master password (10–256 characters; under 16 characters requires at least two character classes from letters, numbers, and symbols, rejecting common weak passwords) and select **Register & Generate Recovery Key**. Copy the one-time 256-bit **Recovery Key** with **Copy Recovery Key**, store it safely offline, and select **I Have Saved It Safely**.
  - **Sign In**: enter your email and master password, complete human verification, and select **Sign In & Unlock**.
  - **Recovery Key**: if you forget your master password, switch to **Recovery Key**, enter your email, offline Recovery Key, and **New Master Password**, and select **Verify Recovery Key & Reset Password** to recover all cloud data without loss.
- **Stay unlocked on this device**: enabled by default during registration, sign-in, recovery, and unlock so reload or restart restores the unlocked vault automatically and lets background auto sync run. Desktop (Electron) protects the key with the OS keychain (`safeStorage`, excluding plaintext Linux fallback), and web stores a non-extractable WebCrypto `CryptoKey` in IndexedDB. Clicking **Lock**, switching away from Tsukuyomi Cloud, or signing out clears the stored device key immediately. When locked, enter your master password here or in the system bar sync popover and select **Unlock Vault**.
- **Daily actions and storage**:
  - Shows your email, **Current Plan**, last sync time with **Cursor #seq**, and a **Cloud Storage Used** bar.
  - Actions: **Sync Now**, **Cache All Cloud Data Locally** (batch-downloads all uncached cloud chapters and memories with a live progress bar), **Refresh Status**, **Lock**, **Change Master Password** (rewraps the vault key without re-encrypting the vault and revokes other devices), **Sign Out**, and **Sign Out All Devices**. **Active Device Sessions** below lets you **Revoke** individual devices.
  - **On-demand loading and conflict merging**: fresh devices fetch settings, AI models, covers, and book metadata on cold start without eagerly downloading every chapter; opening a chapter fetches and caches it on demand, and opening a book preloads its memories while keeping local embedding vectors intact. Writes push in batches, concurrent paragraph edits merge automatically on conflict, and cloud deletion tombstones converge across devices so deleted books do not reappear. If the global 5 GB free-tier read-only circuit breaker activates, a red alert appears; reading and deleting books to free space continue working, and local edits remain safely queued.
- **Privacy & API Key Sync**:
  - **Include API keys in Cloud Sync** (on by default; applies to Tsukuyomi Cloud only and does not affect Gist sync): when enabled, AI model API keys and Tavily / Firecrawl keys are end-to-end encrypted locally before upload; when disabled, those keys are stripped from cloud uploads while model `customHeaders` and all local keys remain untouched.
  - **Purge Remote API Keys**: turns the toggle off and immediately overwrites remote settings and model configs without API keys (and notifies other devices not to re-upload them) while preserving local keys and `customHeaders`.
- **Cloud Data Cleanup & Account Deletion**:
  - **Clear Cloud Vault**: requires your current master password; permanently deletes all encrypted books, chapters, memories, and settings in your cloud vault and frees your quota while keeping you signed in and keeping all local data intact.
  - **Delete Cloud Account**: requires your current master password; permanently deletes your cloud account, all sessions, and all encrypted cloud data and signs out locally while keeping all local data intact.

### GitHub Gist configuration {#settings-guide-section-20}

Select **GitHub Gist** in **Sync Method** above to configure:

- GitHub username
- GitHub Personal Access Token (requires the `gist` scope)
- Gist ID (optional; leave empty to create one on first sync; letters, digits, `_`, and `-` only)

> ⚠️ **Gist sync uploads API keys in plaintext**: model, Tavily, and Firecrawl keys are uploaded to your private Gist without end-to-end encryption. Created Gists are secret (unlisted), but anyone with their URL can read them; do not share the link. The GitHub token itself is never uploaded. Use **Tsukuyomi Cloud** if you want end-to-end encryption or the option to exclude API keys.
>
> Gist sync only works with secret Gists: if the Gist ID you enter points to a public Gist, upload and download are refused. Leave the field empty to let the app create one, or use a secret Gist.

### GitHub Gist actions {#settings-guide-section-21}

The Gist view is organized into **Auto sync**, **Sync now**, **Clean up remote leftover files**, **Revision history**, and **Danger zone**:

- **Validate token**: verify your GitHub username and Personal Access Token.
- **Sync** (changes to **Force push to remote** when force push is toggled on): run a two-way incremental sync or overwrite the remote Gist.
- **Delete current Gist**: permanently delete the remote Gist (local data is untouched; requires confirmation).

### Automatic sync {#settings-guide-section-22}

Both Tsukuyomi Cloud and GitHub Gist support **Enable auto sync**:

- Interval: **1–1440 minutes** (default 5 minutes).
- Uses a wall-clock single-shot timer and listens for tab visibility and network recovery: reopening a closed page or waking from sleep/offline past the interval catches up immediately, and completing a manual sync reschedules the next run forward.
- For GitHub Gist, conditional requests check for remote changes first; an unchanged response does not consume GitHub API quota.

### Sync progress {#settings-guide-sync-progress}

While Gist sync runs, the **Sync status** panel in the system bar (see [System bar and navigation](/help/toolbar-guide)) shows an **Overall progress** percentage and bar:

- Progress never goes backwards and stays at 99% or below until the sync state is saved.
- The current stage appears below the bar: **Preparing local data**, **Downloading**, **Applying**, **Merging**, **Uploading**, or **Saving sync state**, followed by a description of the current step.
- For Tsukuyomi Cloud, **Cache All Cloud Data Locally**, pre-switch hydration, and pre-export hydration display a live chapter and memory progress bar in the account panel or dialog.

### Incremental sync and concurrent changes {#settings-guide-section-23}

Since v0.10.1, sync uses a **manifest**:

- **Changed uploads only**: only entries whose content hash changed are uploaded, plus the manifest; unchanged books, models, covers, and memories are not resent. Editing a book normally uploads only its changed chapter groups, its metadata if changed, and the manifest. See [Multilingual protocol and entity deletion](/help/settings-guide#settings-guide-language-sync).
- **Selective download**: only changed entries are parsed and merged.
- **Concurrency protection**: before upload starts, remote state is checked again. Concurrent writes trigger pull/merge and another attempt, up to three attempts per sync. If the conflict persists, **Another device is writing frequently. Try again later.** appears. This retry applies only to the pre-upload check.
- **Stopping mid-upload**: uploads run in batches, and the remote is checked again before each batch. If the remote changes during upload, sync stops immediately with **Remote data changed during upload. Upload stopped; sync again.** It does not retry automatically.
- **Cross-device matching**: chapters with different local IDs can match by source `webUrl`. Volumes can match by source title while preserving translations, reducing duplicates.
- **Snapshot boundary**: edits after local packaging remain pending for the next sync; they are not treated as uploaded or remotely deleted.
- **Failures abort the round**: if any entry fails to download, parse, or apply, or local data cannot be read, the whole sync round stops without uploading or advancing sync state. The data is fetched again next time, so a stale local copy cannot overwrite newer remote data. A remote read failure shows **Some remote data could not be read. Sync stopped; please try again later.**; an apply failure shows **Some remote data could not be applied. Sync state was not advanced; please try again later.**
- **Deletion propagation**: manifest tombstones prevent another device from pushing deleted entries back.
- **Pending changes**: the header counts books, models, covers, settings, memories, and deletion records. Open the sync popover to inspect individual changes; memory tracking was completed in v0.11.1.

> Above 300 files, GitHub may return only part of the file listing. The app reads the sync manifest at the same revision, resolves omitted sync files, and continues incremental sync. It stops safely if neither the manifest nor a migration inventory can be read completely.

### Chapter source and translation merge {#settings-guide-section-24}

Since v0.16.0, successful sync records a local paragraph-structure baseline:

- **One side changed structure**: with a baseline, use that side's source/order. A newly translated paragraph on the other side does not resurrect a deleted paragraph.
- **Translation merge**: merge versions only when source text is identical. A matching paragraph ID with different source does not receive translations of the old source.
- **Language isolation**: versions and selections merge separately by language. Title, term, character, and alias translation slots remain separate too. Clearing one slot preserves others. Unlabeled legacy data is Simplified Chinese.
- **Both changed structure**: use the newer chapter as primary, append unique paragraphs from the other side, and report affected books/chapters for review.
- **No baseline yet**: use the legacy newer-chapter rule and append unique paragraphs. Baselines develop after successful sync and stay local.

### 🔐 Sync credentials {#settings-guide-section-25}

- The GitHub token stays on the device.
- Initial, incremental, and force uploads strip it from the package.
- If validation fails after Gist creation, the created ID is still saved; retries do not create orphan Gists.

### 🧹 Force push {#settings-guide-section-26}

For remote corruption or device migration, replace remote visible data with local data:

- Enable **Force push** in Sync; off by default.
- The next upload rewrites the Gist using local visible content. It still reads and validates remote protocol and entity deletion metadata; read failures or future protocols prevent upload.
- Back up the receiving device first and temporarily stop other devices' automatic sync.

> Upgrade all devices using the same Gist before syncing. Legacy-layout migration reads and merges old data, then rewrites the new layout. If it fails, local data remains unchanged and the next sync retries.

### Multilingual protocol and entity deletion {#settings-guide-language-sync}

- Book metadata and content are stored separately. Chapter IDs assign content to up to 16 fixed groups per book; empty groups use no files. Adding or editing a chapter normally uploads its group, book metadata, and manifest, without re-uploading other groups. Editing content updates the book's modification time, so metadata is usually uploaded too. Large groups can still be chunked, but inserting or reordering chapters does not reshuffle other groups.
- The first v6 upgrade migrates all existing books, so this upload can still be large. Interrupted migrations retain the old book content for retry. Historical restore assembles every required group and stops if any group is missing or corrupt.
- 300 is the GitHub API file-list response limit, not a library capacity limit. Larger libraries can sync through the manifest and files pinned to the same revision, with hash verification and failure handling preserved. A multi-batch legacy upgrade first saves a temporary file inventory so the original books remain readable after interruption. The inventory is removed when the final manifest is published. If neither index is available, the operation stops to protect the data.

- The new manifest is **v6**, with a corresponding book entity protocol. Export a backup on every participating device, upgrade all clients, then sync one device at a time.
- Protocols 1–5 upgrade after successful migration. Future protocols stop writes. Older clients' ordinary sync cannot process v6. New code cannot remotely fix already released older force-push implementations: disable their sync or upgrade first, and do not force-push to the shared Gist.
- Memory access times are used only for local ordering, LRU, and retrieval. Only content or summary edits trigger uploads. Legacy memories retain their previous timestamp as the initial content modification time.
- Failed downloads, applies, or local reads do not mark the sync complete. Each upload batch checks the remote ETag again. The Gist API does not support atomic conditional writes, so simultaneous writes can still race.

- Terms, characters, and aliases use stable identities and logical field revisions. Renaming an alias retains its identity. Different language changes merge separately; conflicts on one field use deterministic logical versions, independent of device wall clocks.
- Entity deletion wins over late offline edits. Deletion records for entities within a book are retained indefinitely, including beyond 90 days offline. Deleting a character also prevents its old aliases from returning. Clearing a language translation clears only that slot.
- Deleting a translation version of a paragraph leaves a deletion record, so stale copies on other devices cannot bring it back during sync. Editing a translation in place also advances its version, so merges keep the newer edit. Translation-version deletion records are cleared 90 days after the paragraph last changed; a device offline longer than that may still bring an old version back.
- Explicit undo, backup/revision replacement, and force-push restoration create new identities when required, retain known deletion records, and rebuild affected references. The visible snapshot is restored without letting deleted old identities replace restored entries later.
- Full backups retain targets, all language results, and deletion records. Device sync identity is not cloned onto another device.

### Revision history {#settings-guide-section-27}

With sync enabled and a Gist ID:

- Refresh revisions
- Expand a revision's file changes
- Restore a revision

An expanded revision shows **Revision contents** with an "N items · M files" summary at the top, and the hint **Grouped by book. Expand an item to view its files.** at the bottom:

- **Grouped by book**: files for the same book are combined into one item whose summary counts each category: **Book data**, **Chapter data**, **Memories**, and **Chunk index**. If the book is not in the local library, the first 8 characters of its ID replace the title.
- **Other items**: app settings, AI model settings, and cover history are combined into **App configuration**. The manifest appears as **Sync manifest**; unrecognized files appear as **Other file**.
- **Size and change**: each item and file shows its size and a signed size change. Groups that were entirely added or removed are marked **Added** or **Removed**. Expand an item to see each file's category, name, size, and change.
- **Leftover files**: when the revision's manifest is complete and readable, book files outside that revision's restored library are grouped under **Leftover files** with "Excluded from this revision’s restored library · N files". If they still exist in the latest version, use [Clean up remote leftover files](/help/settings-guide#settings-guide-sync-cleanup) to remove them.

> Since v0.11.1, restoration supports the manifest layout fully, including models, cover history, and memories. Older aggregate revisions use the legacy parser.

A local backup with chapter source and translations is created first. Failure to read any required entry aborts restoration and preserves current data. Application failure rolls back independently stored chapter content as well as metadata.

### Clean up remote leftover files {#settings-guide-sync-cleanup}

In sync settings, select **Scan for leftover files**, review the files grouped by book and their sizes, then confirm removal. The scan uses the latest remote manifest, not your local library. Only previewed, unreferenced files are removed; active data and earlier revisions are preserved.

- **Availability**: shown when Gist sync is enabled and a Gist ID is set, above **Revision history**.
- **Preview**: after scanning, "N files to remove · size" appears; when some sizes are unknown, the size is prefixed with "≥". Files are grouped by book, followed by **Only the latest version is cleaned up. Earlier revisions keep their files.** The scan button becomes **Scan again**.
- **Removal**: select **Remove these N files** and confirm in the dialog. The remote revision is checked again before removal.
- When nothing can be removed, **No removable leftover files found in this scan.** appears.

Cleanup stops if the manifest is damaged, a format upgrade is incomplete, or required content is known to be missing. If the remote revision changes before confirmation, scan again. Gists with more than 300 files are marked as partially scanned: only returned, verified candidates are considered, and extra files for active entries are kept. You can scan again after cleanup, but this cannot guarantee that all leftovers are gone. A complete inventory requires fetching the entire Gist through Git.

### Delete Gist {#settings-guide-section-28}

- **Delete current Gist** requires confirmation.

### Restore and replacement behavior {#settings-guide-section-29}

- **Revision restore**: clear local books, models, and covers, then apply the full remote snapshot.
- **Accidental local deletion**: with sync and cloud backup available, deleted-item handling may offer restoration before the next sync.
- **Prevent repeat deletion**: restored top-level entries refresh sync timestamps and clear their corresponding top-level tombstones. Book entity deletion records follow the new-identity rules above.
- The dialog handles books, model settings, covers, and memories, and can replace the current deletion decision to protect restored data.

---

## 6) 🧬 Local embeddings {#settings-guide-section-30}

Local vectors support semantic memory search and `query_chapter`. See [Local embeddings](/help/local-embedding) for operation and troubleshooting.

### Main switch {#settings-guide-section-31}

- **Enable local embeddings** is off by default. Enabling downloads the model as needed and builds vectors in the background.
- Disabling stops the queue, hides related UI, removes `query_chapter`, and removes its prompt guidance.
- Physical mobile devices lock the switch off to avoid WASM memory crashes.

### Model and backend {#settings-guide-section-32}

- Default: `hotchpotch/bekko-embedding-v1-a25m`, about 123M total / 25M active parameters, with 384-dimensional L2-normalized vectors and mean pooling. The default artifact is about 190 MiB, with an int8 vocabulary table and fp32 Transformer computation, retained in browser Cache Storage.
- Automatic backend order:
  - **WebGPU** when a GPU adapter is available.
  - **WASM** when no adapter is available. Both backends use the same default artifact.
- If WebGPU fails to load, the model reloads on WASM automatically. Other load failures retry automatically up to three times. Completed download progress is kept during fallback and retries.
- Inference runs in a separate Web Worker and does not block the page.
- Version: `bekko-embedding-v1-a25m@384@mean@raw`. Changes to model, dimensions, pooling, or input scheme update the version; stale vectors are recomputed in the background.
- Automatic warmup requires embeddings enabled and an already cached model. The first download takes time.
- **Model loading progress**: while loading, a **Model loading progress** percentage and bar appear, with **Preparing model files…**, **Downloading model files…**, and **Initializing model…** below in turn, plus the current file name during download. The percentage tracks the model weight download and stays at 95% or below until initialization finishes. If the total file size is not known yet, the bar is indeterminate.
- **WebGPU power mode**: applies only to local embedding and reranking models on this device (not synced). Defaults to **Low power (recommended, prefer integrated GPU)** to avoid waking a discrete GPU and spinning up fans; switch to **High performance (prefer discrete GPU)** when you want discrete GPU acceleration. Switching automatically reloads already-loaded models from the browser cache and has no effect on the WASM backend.

### Memory injection {#settings-guide-section-33}

- Minimum relevance: default **0.30**; lower-scoring memories are omitted.
- Character budget: default **2000** per injection.
- Inspect score distributions and test retrieval in the panel.

### Embedding progress and model status {#settings-guide-section-34}

- The "Embedding model" group on this page shows the backend (WebGPU or "WASM (slow)") and the model / chapter model version.
- Per-book chapter and memory vector progress is in the "Background · Embeddings" section of the task center ("Tasks") in the top bar. On book details it shows "Embedded X / Y" and offers "Backfill missing"; its "⋯" menu has "Rebuild this book's chapter embeddings", "Test vector search", and "Embedding settings" (which returns to this page).
- The section header pauses or resumes the embedding queue. Cloud sync temporarily suspends the queue (showing "Syncing, will resume after"), and active chapter translation, polishing, or proofreading tasks also pause it automatically (showing "Translating, will resume after"); it resumes afterward without overriding a user's manual pause.

---

## 7) 🕷️ Scraper {#settings-guide-section-35}

- **Concurrency limit: 1–10**.
- Recommended: **3**.
- Controls simultaneous scraper requests.

---

## 8) 💾 Import/export {#settings-guide-section-36}

### Export data {#settings-guide-section-37}

Choose **Export data**; "Packaging data for export…" is shown until the file is saved as `tsukuyomi-settings-YYYY-MM-DD.json`.

When signed in and unlocked with **Tsukuyomi Cloud**, any uncached cloud chapters and memories are batch-hydrated automatically before packaging (with live chapter and memory progress). If Tsukuyomi Cloud is signed out, locked, or stale incompleteness markers from another account remain, a confirmation dialog summarizes what is missing and lets you **Continue with Local Data Only** (optionally clearing the stale markers) or cancel.

Includes:

- AI models
- Books with chapter content
- Cover history
- Memories
- Sync configuration
- Application settings

### Import data {#settings-guide-section-38}

Accepts `.json` or `.txt` containing valid JSON.

- The **Import data** card shows "Current data (an import replaces all of it)" with the counts of AI models, books, chapters, cover history, memories, and sync configurations on this device.
- During import, a progress bar shows the current stage, such as "Backing up current data…", "Importing books…", or "Importing memories…", with the hint "In progress. Don't close or reload the page."
- Only one import or export can run at a time: both buttons are disabled while one is in progress, and the last result (success, or failure with its reason) and its finish time stay in the card until the next operation starts.
- If you switch to another tab and come back during an operation, the progress, button state, and last result are kept.

Current behavior:

- Current data is backed up locally first. If writing fails, the previous data is restored and the reason is shown.
- The same rule applies to every part: if the file has the field, the local data is replaced with the file's contents (an empty array clears it); if the field is missing, the local data stays unchanged. A non-empty field with no valid entries (for example from an old or damaged backup) is treated as missing; when only some entries are invalid, the valid ones are imported.
- Models: the file must include the models field (it may be an empty array); models are replaced by the rule above, so a models field with no valid entries leaves local models unchanged.
- Books and cover history: replaced or kept unchanged by the rule above. Importing full books also clears stale cloud incompleteness markers for those books.
- Memories: when the field is present, all local memories are cleared and rebuilt from the file (keeping IDs and timestamps).
- Settings: processed by the settings importer.
- Sync configuration: when the field is present, local sync configuration (including the Gist ID and token) is replaced, and an empty array clears it; without the field it stays unchanged, and only pending sync deletions for the imported books, models, and memories are removed so that the next sync does not delete what you just imported.
- A file that contains only empty arrays and no app settings is treated as having nothing to import, and nothing is changed.

> Import does not provide fine-grained field selection. Export a backup first.

---

## 9) ℹ️ About {#settings-guide-section-39}

Shows:

- Logo and application subtitle
- Version as `version.commit-count (commit SHA)`, e.g. `0.18.1.1532 (0fa51f9)`; when the commit count is unknown, only `version (commit SHA)`
- Author link (Rozx)
- GitHub repository
- A **Report an issue** link in the **Feedback** row: opens GitHub's new-issue page with the current version and runtime environment filled in
- A **Star on GitHub** button

> This tab is for identifying the application/version and has no editable settings.

### Desktop updates (since v0.16.1) {#settings-guide-section-40}

Available in packaged desktop releases. Web and development mode omit updates or show that they are unavailable.

- **Automatic checks**: once 30 seconds after startup, then every six hours. New stable versions download in the background; About shows the version and progress.
- **Check for updates**: available while idle. Disabled during checking/downloading/restart preparation; after download it becomes Restart and update. Failed checks show a reason and allow retry.
- **Restart and update**: confirm to exit, install, and restart. Library/settings retain their data location.
- **View releases**: open GitHub for manual downloads.
- Leaving and returning shows current status rather than restarting the process.

Installation requires confirmation; ordinary closing or the next launch does not install automatically. Restart is refused, with the package retained, when:

- Translation, import, sync, or book operations are active.
- Saves are incomplete.
- New work starts during the save check; that work still completes and saves normally, while restart preparation fails.

> Desktop v0.16.0 and earlier require one manual download of v0.16.1. Windows uses a portable ZIP; retain the entire extracted folder. From v0.19.2 the desktop app runs on Electron 45, and the macOS build requires macOS 13 (Ventura) or later; on older macOS keep using v0.19.1 or switch to the web version. macOS is not Apple-notarized; if blocked on first launch, use System Settings → Privacy & Security → Open Anyway.

---

## ❓ Frequently asked questions {#settings-guide-section-41}

### Why is Proxy absent on desktop? {#settings-guide-section-42}

Desktop connects directly, with Firecrawl fallback for blocked pages. Website mappings remain available.

### What if a website repeatedly fails, for example with 403? {#settings-guide-section-43}

Enable Firecrawl fallback under API keys. Keyless mode has daily limits; for large imports configure a key and check credits.

The web app reaches sites through a shared CORS proxy, and sites such as Kakuyomu may rate-limit the proxy's IP. When a message says requests to a site are paused for about N minutes, the site refused requests several times: wait a few minutes, use the desktop app, or put Firecrawl first for that site in **Site mappings**.

### Why are OpenAI/Gemini keys absent here? {#settings-guide-section-44}

Set them in each model's edit dialog under AI models.

### What if imported data is unexpected? {#settings-guide-section-45}

Check the file structure and content. Always export current data first.

### Why do export or sync switching warn about uncached cloud data? {#settings-guide-section-46}

Tsukuyomi Cloud fetches chapter bodies and memories on demand, so unopened chapters may exist only in the cloud. While unlocked, choose **Hydrate All & Switch** in the dialog or run **Cache All Cloud Data Locally** in the account view first. If your local library is already complete or you no longer use the old cloud account, check the option to clear stale markers in the dialog or click **Clear stale markers** at the top of **Settings → Sync**.

---

## 📚 Related guides {#settings-guide-section-47}

- [AI models](/help/ai-models-guide)
- [Chat assistant](/help/chat-assistant-guide)
- [System bar](/help/toolbar-guide)
- [Book library](/help/books-page-guide)
