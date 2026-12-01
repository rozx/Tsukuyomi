export default {
  aiWorkflow: {
    planning: {
      '1': 'Confirm characters, terminology, and memories already in context; query tools only for missing or inaccurate information.',
      '2': 'Check surrounding paragraphs, chapters, or earlier events when needed.',
      '3': 'Confirm character voices and forms of address for the actual source; Japanese honorific rules apply only to Japanese passages.',
      '4': 'Confirm the target language strategy, consistent proper names, formatting, and paragraph correspondence.',
      '5': 'Create or update terminology, characters, and memories when needed. Prefer updating an existing memory to creating another.',
    },
    brief: {
      '1': 'Confirm continuity with the preceding part; inspect nearby paragraphs when needed.',
      '2': 'Add new terminology, characters, or memories introduced here; mark done when there are no additions.',
    },
    review: {
      '1': 'Check fidelity and consistency of names, pronouns, tone, character voices, and applicable honorifics; watch for typos, quotation marks or dashes the source lacks, and he/she for a character of unknown gender.',
      '2': 'Correct affected paragraphs directly with {submit}; check each mechanical-check hint in the submit result, ignoring intended ones.',
      '3': "Update terminology, characters, and memories for new, missing, or inaccurate information; add what you had to confirm by searching earlier text (address, voice, punctuation, fixed rendering) to that character's speaking_style or an existing memory.",
    },
    // 翻译参考各项的说明：站内提示词与外部 Agent 指南共用（library-query/chunk-reference-notes）
    context: {
      recentTitles: 'Translated titles of recent chapters (match their format)',
      similarTitles:
        'Earlier titles of the same rare form as this one, e.g. an interlude (match their format)',
      previousTail:
        'End of the previous chapter, source and translation (keep its tone, punctuation, and recurring closing phrases)',
      styleHints:
        'Punctuation counts from earlier translations: quotes, dashes, ellipses, dialogue-final periods, digits, spaces (follow the majority unless special instructions differ)',
      ambiguousCharacters:
        'Characters who may be present (matched only by a surname or address shared with others; confirm who is meant)',
      possibleTerms:
        'Possibly related terms (source spelling close to the name, maybe a typo or variant; confirm first)',
      possibleCharacters:
        'Possibly related characters (source spelling close to the name, maybe a typo or variant; confirm first)',
      repeatedPassages:
        'Paragraphs identical to earlier text (this chapter or the previous {chapters}) and their translation then (reuse for flashbacks and echoes unless the context differs)',
    },
    title: 'Translate chapter title: {title}',
    batch: 'Process paragraph batch {index}/{total} ({count} paragraphs):\n{lines}',
    all: 'Process all paragraphs ({count} paragraphs):\n{lines}',
  },
};
