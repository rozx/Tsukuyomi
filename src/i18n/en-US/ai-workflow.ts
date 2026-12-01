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
      '1': 'Check fidelity and consistency of names, pronouns, tone, character voices, and applicable honorifics.',
      '2': 'Correct affected paragraphs directly with {submit}.',
      '3': 'Update terminology, characters, and memories for new, missing, or inaccurate information.',
    },
    // 翻译参考各项的说明：站内提示词与外部 Agent 指南共用（library-query/chunk-reference-notes）
    context: {
      recentTitles: 'Translated titles of recent chapters (match their format in the new title)',
      similarTitles:
        'Earlier translated titles of the same kind (given when this chapter title is a form the recent chapters lack, such as an interlude or side story; match their format)',
      previousTail:
        'Source and translation of the end of the previous chapter (keep its tone, punctuation habits, and recurring chapter-end phrases)',
      styleHints:
        'Punctuation habits of earlier translations (how often each style of quotes, dashes, ellipses, dialogue-final periods, digits, and spaces appears; follow the majority when the special instructions do not say)',
      ambiguousCharacters:
        'Characters who may be present (matched only by a surname or form of address shared with another character; confirm who is meant before using)',
      possibleTerms:
        'Possibly related terms (the source spelling is close to the term name, perhaps a typo or variant; confirm it is the same word before using)',
      possibleCharacters:
        'Possibly related characters (the source spelling is close to the character name, perhaps a typo or variant; confirm it is the same person before using)',
      repeatedPassages:
        'Paragraphs identical to earlier text, with the translation used then (same source earlier in this chapter or in the previous {chapters} chapters, already translated; reuse it for flashbacks and echoes, adjust when the context differs)',
    },
    title: 'Translate chapter title: {title}',
    batch: 'Process paragraph batch {index}/{total} ({count} paragraphs):\n{lines}',
    all: 'Process all paragraphs ({count} paragraphs):\n{lines}',
  },
};
