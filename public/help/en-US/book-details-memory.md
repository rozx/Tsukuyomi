# Memory Management {#book-details-memory-section-1}

Memories record important book information, plot, and settings to improve translation continuity.

Memory content/summaries are shared across book targets; switching interface/target does not translate them or clear their vectors. Query terms use originals and current-target term/character/alias names. Chapter preview and real injection use the same read-only selector, refreshed after target, source, title, or entity-name changes. Old results cannot replace the new preview.

## 🧠 What is a memory? {#book-details-memory-section-2}

A substantial context record for world rules, plot, relationship changes, or translation concerns:

- 🌍 World settings/rules
- 📖 Important plot developments
- 💡 Background
- ⚠️ Translation notes

## 📋 Fields {#book-details-memory-section-3}

Core:

- **Content**: detailed information, required
- **Summary**: a short retrieval description, which AI can generate

Metadata:

- Creation time
- Last access time, which orders memories with equal relevance (more recently accessed first) and does not add to relevance. It is stored only on this device and never synced; both Tsukuyomi Cloud and Gist sync merge memories by content modification time, so reading, searching, or injecting a memory only updates the local access time and never triggers a sync or creates pending changes.
- Local semantic vectors, stored only on this device and never synced; each device with local embeddings generates its own (cloud memory preloading preserves existing local vectors).

## 🚪 Open the panel {#book-details-memory-section-4}

Open book details → Settings → Notes & lore → Memory.

The panel contains:

- Add/search/filter unembedded/re-embed/import/export controls
- Queue progress for memory embeddings (unaffected by chapter embedding jobs) with pause/resume. When local embeddings are not active (turned off, or on a phone), the banner is hidden, "Rebuild this book’s embeddings" is unavailable, and the detail dialog has no "Generate an embedding for this memory" button
- Memory cards with vector status badges
- A detail/edit dialog

## Add memories {#book-details-memory-section-5}

### Manually {#book-details-memory-section-6}

Choose Add memory, enter a required summary and content, then Save. Leading and trailing spaces in both are removed on save.

Provide enough detail, keep one concept per record, and aim for roughly 200–500 characters where appropriate.

### Examples {#book-details-memory-section-7}

**World rules**:

```
Magic has five elements: fire, water, wind, earth, and lightning.
Each mage can master only one element.
Strength is proportional to the mage's mental power.
```

**Plot**:

```
In chapter 15, the protagonist learns that he is the missing prince.
Only the old steward knew the secret and has protected him in the shadows.
```

**Translation note**:

```
For this work, translate 夜明け with the chosen symbolic term rather than a generic synonym.
The author explains its special meaning in the afterword.
```

## Edit memories {#book-details-memory-section-8}

### Change content {#book-details-memory-section-9}

Open the card, edit, and save. Add useful details whenever needed.

### Keep it current {#book-details-memory-section-10}

Update after revelations, annotate resolved foreshadowing, and expand rules as the story develops.

## Import/export {#book-details-memory-section-11}

### Export {#book-details-memory-section-12}

Export the current memories as JSON.

### Import {#book-details-memory-section-13}

Choose a memory JSON file. Imported and existing records are merged. Entries without a summary or content are skipped and counted in the result message. Entries with identical content in one file create a single memory.

## Delete memories {#book-details-memory-section-14}

Choose Delete on a card and confirm. Deletion has no immediate restore action; AI no longer references the record. Confirm it is no longer needed first.

## Automatic recall {#book-details-memory-section-15}

During translation, the memories relevant to the chunk of source text being translated are picked automatically and added to the AI context. No manual chapter links are needed.

### How relevance is computed {#book-details-memory-section-16}

Each memory gets a relevance from 0 to 1.0. It is the **stronger** of semantic evidence and literal evidence, not a weighted sum: one strong kind of evidence is enough to bring a memory back.

| Evidence            | When it applies                                                                                            | What it means                                                                                                                                                                                                                                                                        |
| :------------------ | :--------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Semantic**        | Local embeddings are on, the model is ready, and the memory has a current vector                           | The source text is cut into overlapping pieces of roughly 160–400 characters. Each piece is compared with each segment of the memory (summary and content, up to 1200 characters each), and the highest cosine similarity counts. Cosine 0.42 maps to relevance 0.30 and 0.62 to 1.0 |
| **Source spelling** | Always                                                                                                     | A source-language phrase written on its own in the memory occurs in the text being translated or in the chapter title. The memory comes back however low its semantic similarity is. Longer spellings are more certain: 2 characters 0.7, 3 → 0.8, 4 → 0.9, 5 or more → 1.0          |
| **Chapter title**   | Always                                                                                                     | The memory contains this chapter's title verbatim (the original title or its translation in the current target language, as a whole line of at least 4 characters). This is typical of chapter recap memories. Relevance 0.8                                                         |
| **Entity mention**  | Only when the memory has no usable vector (embeddings off, model not ready, vector stale or not built yet) | The memory mentions terms or characters that occur in the chunk. The fewer memories mention an entry, the more it counts (a protagonist mentioned by many memories counts little). A mention in the summary counts fully, one only in the content counts 0.6                         |

The semantic numbers are calibrated for the current model, `hotchpotch/bekko-embedding-v1-a25m`. When a book has 8 or more embedded memories, the admission line is also at least "this chunk's median similarity across memories + 0.14", so a chunk that looks vaguely similar to everything brings back nothing. A memory that mentions a term or character occurring in the chunk gets a small bonus (up to 0.03 cosine). A memory with a usable vector is never recalled just for mentioning a term or character.

**Selection**: memories at or above "Minimum relevance" (default 0.30) are ordered from most to least relevant, and at most 8 are brought back per chunk. At most 4 of those may be memories recalled only by a source spelling (longer spellings first), which leaves room for semantically matched ones. Last access time no longer adds to relevance; it only orders memories with equal relevance (more recently accessed first), and nothing is recalled merely for being recent.

**How to write a memory so it is recalled**:

- Write the source spelling on its own, set apart by spaces, punctuation, arrows, or brackets, for example `ヴァシリ殿 → Lord Vasili` or `《別視点》→ "Another Viewpoint"`. It can be in the summary or the content.
- Put two-character spellings in the summary. A phrase needs at least 2 characters in the summary and at least 3 in the content, because too many two-character words are written the same in Chinese and Japanese (大人, 先生, 魔法).
- A katakana word of 3 or more characters is picked out even from the middle of a sentence written in Chinese, for example `最低一级的ホワイト译作纯白级`. A katakana spelling matches only at the start of a katakana word in the source: `ホワイト` matches `ホワイトクラス`, but `クラス` does not match `ホワイトクラス`.
- The names of terms and characters already matched in the chunk do not count by themselves (the glossary and character list bring those in). A longer spelling such as `アリア様` does.
- A repeated symbol written on its own in the summary, such as `(・・)`, also counts as a source spelling. Korean is handled like Chinese and Japanese.

**Without embeddings**: when local embeddings are off, the model is not ready, or you are on a mobile device, memories are recalled by literal evidence only: source spellings, the chapter title, and entity mentions. There is no separate set of weights. When the model is ready but one memory's vector is stale or not built yet, that memory is judged by literal evidence alone while the others still use semantic evidence.

### Character budget {#book-details-memory-section-17}

The selected memories fill the character budget (default 2000 characters) from most to least relevant. The budget includes the memory heading, IDs, summaries, and line breaks. Memories that exceed the remaining budget are skipped; error fallback obeys the same limit. Normal selection omits memories below the configured minimum relevance (default 0.30).

### Semantic retrieval {#book-details-memory-section-18}

Turn on "Enable local embeddings" under **Settings → Local embeddings** to generate 384-dimensional vectors. See [Local embeddings](/help/local-embedding).

- Model: `hotchpotch/bekko-embedding-v1-a25m`, about 123M total / 25M active parameters, 100+ languages, full 384-dimensional L2-normalized vectors and mean pooling. Queries and documents both encode raw text.
- Long summary/content is split into segments up to 1200 characters; each is embedded separately and the most similar one counts.
- Download: both backends share the compact default ONNX artifact, about 190 MiB, cached in the browser after first use.
- Computation is local, without API usage; WebGPU is preferred with WASM fallback.
- Physical mobile devices (detected by user agent, regardless of window width) disable embeddings; literal evidence (source spellings, chapter title, entity mentions) still works.
- With embeddings disabled or unavailable, memories are still recalled by literal evidence; only memories that mean something similar in different words are missed.

## Search and filters {#book-details-memory-section-19}

### Hybrid search {#book-details-memory-section-20}

Type a query to rank memories (content and summaries) by relevance, best first. Relevance is the stronger of semantic confidence (when semantic retrieval is on) and the literal overlap between the query and the memory text.

**Literal overlap**: the query is split into character pairs (Chinese, Japanese, Korean) or words (other scripts), and rarer terms weigh more. The score is the weight of the terms found in the memory divided by the weight of all query terms; a hit in the summary counts fully, one only in the content counts 0.6. Searching for a source spelling directly also uses the source-spelling rule above.

By default the search returns every memory at or above the minimum relevance, up to the result limit, instead of only those close to the top score.

### Filters {#book-details-memory-section-21}

- Unembedded only helps inspect coverage.
- Clear filters resets the query and filters.

## Use in translation {#book-details-memory-section-22}

### Automatic injection {#book-details-memory-section-23}

1. Extract relevant terms/characters from the current passage.
2. Compute relevance for each memory: the stronger of semantic evidence and literal evidence (source spelling, chapter title, entity mention).
3. Keep up to 8 memories at or above the threshold, then fill the character budget.
4. Add relevant memories to the translation prompt.

### Preview {#book-details-memory-section-24}

Reference memories in the book toolbar previews current-chapter choices and each memory's relevance. Hover over a score to see what it rests on: semantic confidence (with the raw cosine), literal match, the matched source spelling if any ("The source contains …"), and relevance as the stronger of the two. Translations saved before this change still show the earlier three-part weighted table. The preview refreshes when the chapter changes.

Preview does not update access times, book revisions, or execution score records. On scoring failure, preview and injection both fall back to the latest 15 memories. Only real injection publishes execution scores, keeping previews from interfering with running tasks. While a foreground translation task is running and the memory dialog is closed, automatic preview refreshes are coalesced until the dialog opens or translation ends; during background batch embedding, refreshes are also debounced while keeping the existing badge count steady.

### AI search {#book-details-memory-section-25}

`search_memories` accepts natural-language queries and computes relevance the same way as the panel search: the stronger of semantic confidence and literal overlap.

## Recommended practices {#book-details-memory-section-26}

### When to build memories {#book-details-memory-section-27}

1. Record basic world rules after chapter 1.
2. Summarize important events after each volume.
3. Refine key memories before translation.
4. Add important information as encountered.

### Granularity {#book-details-memory-section-28}

Avoid recording every detail or mixing many topics into one record. Use one complete setting/event/concept per memory, roughly 200–500 characters with necessary details and no unrelated information.

### Review and update {#book-details-memory-section-29}

After each volume, remove obsolete records, add new facts, merge duplicates, correct misunderstandings, and fill missing details.

### Coordinate with other records {#book-details-memory-section-30}

- Terms provide name translations, and a memory that mentions a term occurring in the chunk gains entity-mention evidence; memories explain meaning/background.
- Characters provide names/aliases and basic details, which count as entity mentions in the same way; memories record important experiences.
- Basic data belongs in Terms/Characters, plot/background in Memories, and translation conventions in Terms/Memories.

## Frequently asked questions {#book-details-memory-section-31}

### Does a large memory library slow translation? {#book-details-memory-section-32}

Budgets and thresholds bound injected text. A book supports up to 500 memories. Full-memory reads have a 60-second cache, and vector generation runs asynchronously.

### How do I organize many records? {#book-details-memory-section-33}

Keep concepts separate, use hybrid search, review regularly, and inspect unembedded coverage.

### Memories versus chapter vectors? {#book-details-memory-section-34}

Chapter vectors automatically index paragraph/title passages for `query_chapter`. Memories record cross-chapter world rules, foreshadowing, and translation notes, selected automatically or through `search_memories`.

Use chapter retrieval for actual passages elsewhere in the book; use memories for long-lived summaries not readily recovered from one passage.

### What is worth recording? {#book-details-memory-section-35}

Ask:

1. Will later chapters refer to it?
2. Does it help translation?
3. Is it easy to forget but important?
4. Could AI misunderstand it?

A yes to any is a good reason to record it.
