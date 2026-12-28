# 📚 Chapter Management {#book-details-chapters-section-1}

This guide describes volumes and chapters in book details.

## 📖 Structure {#book-details-chapters-section-2}

- **Volumes** organize chapters.
- **Chapters** must belong to a volume.

The contents panel supports create, edit, delete, expand/collapse, and chapter dragging.

## ➕ Create a volume {#book-details-chapters-section-3}

1. Choose New volume in Contents.
2. Enter the title.
3. Add it.

The volume is appended. Creation asks only for source title; add a translated title later through Edit volume.

## ➕ Create a chapter {#book-details-chapters-section-4}

1. Choose New chapter.
2. Select a volume and enter a title.
3. Add it.

- Create a volume first if none exists.
- The chapter is appended to the selected volume.
- Creation contains volume/title only, not body or translated title.

## ✏️ Edit a volume {#book-details-chapters-section-5}

Use its edit button to change:

- Source title
- Optional translated title

Display follows current title rules. Volume/chapter translations are stored by book target; missing target titles show source. Changing source title invalidates all its language translations. Editing one translation preserves other slots. Reopen the form if target changes while editing.

## ✏️ Edit a chapter {#book-details-chapters-section-6}

- Source title
- Optional translated title
- Volume
- Optional source URL, which must be a full http or https address
- Chapter translation/polishing/proofreading instructions

Changing volume through the dialog moves the chapter to the destination's end. Chapter instructions override same-type book instructions for this chapter.

## 🗑️ Delete a volume {#book-details-chapters-section-7}

Choose Delete and confirm. All chapters in it are deleted too. This operation cannot be undone; the dialog explains the effect.

## 🗑️ Delete a chapter {#book-details-chapters-section-8}

Choose Delete and confirm. It is removed from its volume and cannot be undone.

## 🔄 Drag chapters {#book-details-chapters-section-9}

Available while Contents is in **Oldest first** order:

- Reorder within a volume.
- Move to a position in another volume.
- Dropping a chapter back onto its current position changes nothing.

The dragged chapter becomes translucent; destination rows/lists highlight.

> Switching Contents to **Newest first** only reverses how volumes and chapters are displayed (storage order, previous/next navigation, sync, exports, and batch queues are unchanged). Drag-and-drop and move up/down are disabled ("Reordering is disabled in reverse order") to prevent index mismatches, while editing, deleting, multi-select, and chapter navigation continue to work; switch back to **Oldest first** to reorder.

## ☑️ Multi-select and batch start {#book-details-chapters-batch}

Choose "Select" next to the contents heading (on mobile, at the top of the Chapters tab) to enter selection mode. Checkboxes appear before chapters and volumes, each row ends with its translation completion or queue status, and drag ordering and inline edit/delete are hidden. Selected chapters can be translated, polished, or proofread together. Press Esc or ✕ to exit. See [Batch start](/help/book-details-translation#book-details-translation-batch).

## 📂 Expand/collapse volumes and contents state {#book-details-chapters-section-10}

- Use the arrow beside a volume title to expand or collapse it.
- Toggle **Oldest first** / **Newest first** at the top of Contents (and on mobile in both the overview Chapters tab and the reader chapter drawer).
- Volume expansion, sort direction, and contents scroll position are saved locally per book; switching books, returning from the reader, or reloading restores the scroll position, while toggling sort resets to the top.

## 👀 List indicators {#book-details-chapters-section-11}

- Selected chapter highlights.
- On desktop, hover reveals edit/delete.
- On tablet, the sidebar contents tree shows a compact progress ring per chapter and hides trailing `⋮` buttons during normal reading; tap "Manage" next to the contents heading to reveal volume/chapter `⋮` menus (edit, move up/down, delete) while disabling chapter navigation, and tap "Done" to exit (mutually exclusive with "Select").
- With **Tsukuyomi Cloud** enabled, opening a chapter that is not cached locally yet fetches and caches its body from the cloud on demand.
- Legacy summaries, if present, have an info icon with a preview.

## 🔄 Check updates and website import {#book-details-chapters-section-12}

Both use the same **sync workspace**. It replays the book's source recipe, lists changes, and writes only after your confirmation.

Entries:

- **Desktop/tablet update**: sidebar Settings → Check updates, route `/books/:id/settings/update`.
- **Mobile update**: Check updates in the book overview, displayed full-screen with a Back control.
- **From the library**: Check for updates on a library book card, or Check all for updates in the toolbar, reads only the contents and shows a badge on the cover when updates exist. Click the badge to open this book's update check, which reuses that check result. See [Book library](/help/books-page-guide#books-page-guide-section-16).
- **New book**: Import from website on Home/Books, or Fetch from website in the new-book dialog, opens `/books/new/web`. Enter a contents URL and Check (for built-in sites, a chapter URL also works and is resolved to the work's contents page); `?url=` starts checking automatically. Fetch from website while editing opens the current book's update workspace.

Workspace:

- **Source**: site and contents URL, with Recheck. Recipe details show extraction/cleanup. Legacy built-in books without a recipe can use site rules.
- **New book details**: when creating a book, a card above the conclusion shows the cover, title, author, tags, and description that the new book will use. Long descriptions are collapsed; choose Show full description. Not shown when updating an existing book.
- **Conclusion**: Up to date or counts of new/revised chapters, plus imported/unchanged-by-date/uncompared/skipped counts. No changes means no chapter list or apply bar.
- **New chapters**: checked initially and grouped by destination volume. Change destination volume to an existing/new volume; preview each body.
- **Revisions**: added/changed/deleted paragraph counts and all-language translation versions to clear. Inspect differences. Revised chapters are never checked automatically. Changed source clears all language versions/selections; unchanged paragraphs retain them.
- **Quick check**: reads contents only, without fetching existing bodies. Built-in update dates classify unchanged, possibly revised, or uncompared chapters.
- **Compare chapter bodies**: check chapters individually with progress and cancellation. Completed comparisons remain. An unchanged result records the site's date for future checks. Firecrawl throttling shows an approximate wait, and "N fetched via Firecrawl" counts chapters actually fetched through Firecrawl (cached chapters excluded). Blank-line-only differences are not revisions.
- **Manual chapters**: title or position between linked chapters can match a contents entry and record its URL; unmatched entries remain new.
- **Widespread differences**: when at least five chapters are compared and more than half changed, a warning suggests site changes or a stale recipe. Inspect samples first.
- **Skip**: unwanted chapters remain Skipped in future checks. Expand that group to undo a skip.

Apply:

1. Choose Apply to book or Apply and create book. Review added/updated chapter counts, cleared versions, and new volumes.
2. Busy books reject application with a reason. Book changes after confirmation require recalculation and another confirmation.
3. After confirming, the dialog shows a progress bar with "Fetching chapters N / M", the Firecrawl wait when throttled, and "Chapters fetched, saving the book…" once all chapters are fetched.
4. Failed fetches are listed separately; successful chapters are written and failed ones can be retried. Chapters from one site are fetched one at a time, at least 1 second apart. If the site refuses requests several times in a row and is paused, the remaining chapters stop and are listed as failed while fetched ones are still written; with Firecrawl fallback on, they are fetched via Firecrawl instead. Compare chapter bodies stops the same way, leaving the rest uncompared.
5. Undo is available within the session or notification, unless the book has subsequent changes. The completion notice includes the Firecrawl count. Creation shows "Book created" and opens the new book.

When replay is unavailable:

- **Unsupported website**: Hand over to AI importer creates a task with the URL and opens the workspace without starting it.
- **Missing/invalid recipe**: inspect the reason and choose Build/Repair recipe with AI importer. It opens an unfinished repair task or creates one, prefilled but not running. After self-test and confirmed import, updates work again. No apply/list appears while the recipe is unusable.
- AI website imports save a recipe for later checks. See [AI import](/help/import-guide).
- If AI import is disabled in the current build, its entries are hidden; built-in site creation/checking still works.

---

## ❓ Frequently asked questions {#book-details-chapters-section-13}

### Why can't I add a chapter? {#book-details-chapters-section-14}

Create at least one volume first.

### What happens when I delete a volume? {#book-details-chapters-section-15}

Its chapters are deleted too, without undo.

### Can I drag volumes? {#book-details-chapters-section-16}

Only chapter dragging is supported.
