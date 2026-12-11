<script setup lang="ts">
import { useI18n } from 'vue-i18n';

import { computed, ref, watch, onMounted, onBeforeUnmount, onUnmounted, nextTick } from 'vue';
import Inplace from 'primevue/inplace';
import Skeleton from 'primevue/skeleton';
import Textarea from 'primevue/textarea';
import Button from 'primevue/button';
import type { Paragraph, Terminology, CharacterSetting } from 'src/models/novel';
import TranslationHistoryDialog from 'src/components/dialogs/TranslationHistoryDialog.vue';
import ParagraphPopovers from 'src/components/novel/ParagraphPopovers.vue';
import ParagraphHighlightedText from 'src/components/novel/ParagraphHighlightedText.vue';
import { useContextStore } from 'src/stores/context';
import { useBooksStore } from 'src/stores/books';
import { useUiStore } from 'src/stores/ui';
import { ChapterService } from 'src/services/chapter-service';
import { parseTextForHighlightingMemoized } from 'src/utils/text-matcher';
import { findKeywordMatchRanges } from 'src/services/agent-base/chapters/paragraph-search';
import { readerSearchMatchOptions } from 'src/composables/book-details/useSearchReplace';
import { formatTranslationForDisplay } from 'src/utils';
import { ExplainService } from 'src/services/ai/tasks/explain-service';
import { getLanguageTranslation } from 'src/services/localization/selection';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { useSettingsStore } from 'src/stores/settings';
import { translateText } from 'src/i18n/translate';
const { t } = useI18n();

const props = defineProps<{
  paragraph: Paragraph;
  terminologies?: Terminology[];
  characterSettings?: CharacterSetting[];
  isTranslating?: boolean;
  isPolishing?: boolean;
  isProofreading?: boolean;
  searchQuery?: string;
  bookId?: string;
  chapterId?: string;
  id?: string;
  selected?: boolean;
  // 可选：「编辑草稿」表（段落 id → 未保存译文）。仅虚拟滚动的章节列表会传入。
  // 编辑中段落被滚出虚拟窗口会卸载、滚回会重挂载（跨父级，实例不复用），
  // 借此在卸载前暂存未保存文本、重挂载时恢复编辑态，避免编辑内容丢失。
  editDraftStore?: Map<string, string>;
}>();

const emit = defineEmits<{
  'update-translation': [paragraphId: string, newTranslation: string];
  retranslate: [paragraphId: string];
  polish: [paragraphId: string];
  proofread: [paragraphId: string];
  'select-translation': [paragraphId: string, translationId: string];
  'paragraph-click': [paragraphId: string];
  'paragraph-edit-start': [paragraphId: string];
  'paragraph-edit-stop': [paragraphId: string];
}>();

const contextStore = useContextStore();
const booksStore = useBooksStore();
const uiStore = useUiStore();
const isTouchLayout = computed(() => uiStore.deviceType !== 'desktop');

const hasContent = computed(() => {
  return props.paragraph.text?.trim().length > 0;
});

// 获取当前段落的原始翻译文本（未格式化，用于编辑和保存）
const targetLanguage = computed(
  () =>
    (props.bookId ? booksStore.getBookById(props.bookId)?.targetLanguage : undefined) ?? 'zh-CN',
);
const rawTranslationText = computed(() => {
  const selectedTranslation = getLanguageTranslation(props.paragraph, targetLanguage.value);
  return selectedTranslation?.translation || '';
});

// 获取当前段落的翻译文本（应用缩进过滤器，用于显示）
// 性能关键：使用 getBookById（O(1) Pinia getter Map 查找）替代 booksStore.books.find()。
// 之前每个 ParagraphCard 都做线性扫描查找书籍和章节；在 2000 段落的章节中，
// 每次书籍状态变化都会触发数千次 O(N) 扫描，累计耗时显著。
const translationText = computed(() => {
  const translation = rawTranslationText.value;
  if (!translation) {
    return '';
  }

  // 获取书籍和章节上下文以应用缩进过滤器
  let book = undefined;
  let chapter = undefined;
  if (props.bookId) {
    book = booksStore.getBookById(props.bookId);
    if (book && props.chapterId) {
      // 查找章节（单本书籍内的章节数量通常有限，这里的 O(m) 开销可接受）
      for (const volume of book.volumes || []) {
        const foundChapter = volume.chapters?.find((ch) => ch.id === props.chapterId);
        if (foundChapter) {
          chapter = foundChapter;
          break;
        }
      }
    }
  }

  // 应用显示层格式化（缩进过滤/符号规范化等）
  return formatTranslationForDisplay(translation, book, chapter);
});

const hasTranslation = computed(() => {
  return translationText.value.trim().length > 0;
});

// 获取最近的翻译（除了当前应用的）
const mostRecentTranslation = computed(() => {
  if (!props.paragraph.translations || props.paragraph.translations.length === 0) {
    return null;
  }

  // 过滤掉当前选中的翻译
  const otherTranslations = props.paragraph.translations.filter(
    (t) =>
      (t.language ?? 'zh-CN') === targetLanguage.value &&
      t.id !== getLanguageTranslation(props.paragraph, targetLanguage.value)?.id,
  );

  if (otherTranslations.length === 0) {
    return null;
  }

  // 返回第一个（假设 translations 数组是按时间顺序的，最新的在最后）
  // 或者返回最后一个（如果最新的在最后）
  return otherTranslations[otherTranslations.length - 1];
});

// 是否有其他翻译可以显示
const hasOtherTranslations = computed(() => {
  // 只有当翻译数量大于1时才显示按钮
  return props.paragraph.translations && props.paragraph.translations.length > 1;
});

// 计算按钮位置，确保按钮对齐
const buttonSpacing = 2.25; // 按钮宽度(1.75rem) + 间距(0.5rem)
const contextMenuButtonRight = 1.25; // 上下文菜单按钮固定位置

// 编辑按钮是否可见（始终在 DOM 中，通过 CSS 控制可见性）
const isEditButtonVisible = computed(() => hasTranslation.value);

// 编辑按钮位置：如果翻译历史按钮可见，在最左边；否则在上下文菜单按钮左边
const editButtonRight = computed(() => {
  if (hasOtherTranslations.value) {
    return contextMenuButtonRight + buttonSpacing * 2; // 5.75rem
  }
  return contextMenuButtonRight + buttonSpacing; // 3.5rem
});

// 翻译历史按钮位置：始终在上下文菜单按钮左边一个按钮间距处
// 当编辑按钮可见时，它在编辑按钮和上下文菜单按钮之间；当编辑按钮不可见时，它直接在上下文菜单按钮左边
// 两种情况下的位置都是相同的（3.5rem）
const recentTranslationButtonRight = computed(() => {
  return contextMenuButtonRight + buttonSpacing; // 3.5rem
});

// 处理翻译文本的高亮：命中的位置由基底给出，匹配方式与查找结果列表、替换是同一套
const translationNodes = computed(() => {
  const text = translationText.value;
  if (!text || !props.searchQuery) {
    return [{ type: 'text', content: text }];
  }

  const book = props.bookId ? booksStore.getBookById(props.bookId) : undefined;
  const ranges = findKeywordMatchRanges(text, {
    kind: 'keywords',
    keywords: [props.searchQuery],
    ...readerSearchMatchOptions(book),
  });
  const nodes: { type: 'text' | 'highlight'; content: string }[] = [];
  let cursor = 0;
  for (const { start, end } of ranges) {
    if (start > cursor) nodes.push({ type: 'text', content: text.slice(cursor, start) });
    nodes.push({ type: 'highlight', content: text.slice(start, end) });
    cursor = end;
  }
  if (cursor < text.length) nodes.push({ type: 'text', content: text.slice(cursor) });
  return nodes;
});

// Popover refs —— 四个 Popover 已迁移到 ParagraphPopovers 子组件，父级通过 popoversRef
// 调用其暴露的 toggle/hide 方法，避免在 2000 段章节里一次性创建 8000 个 Popover 实例。
// 显式声明 ParagraphPopovers 通过 defineExpose 暴露的方法签名；直接用
// InstanceType<typeof ParagraphPopovers> 会被推断成 any，触发 no-redundant-type-constituents。
interface ParagraphPopoversExposed {
  toggleTerm: (event: Event, target: HTMLElement) => void;
  hideTerm: () => void;
  toggleCharacter: (event: Event, target: HTMLElement) => void;
  hideCharacter: () => void;
  toggleRecent: (event: Event, target: HTMLElement) => void;
  hideRecent: () => void;
  showContextMenu: (event: MouseEvent | Event, target: HTMLElement) => void;
  hideContextMenu: () => void;
}
const popoversRef = ref<ParagraphPopoversExposed | null>(null);

// 性能关键：Popover 延迟挂载
// 之前每个 ParagraphCard 都立即挂载 4 个 PrimeVue Popover 组件。一个 2000 段的章节
// 意味着 8000 个 Popover 实例（及其内部状态、teleport 目标、事件监听器等）被一次性创建，
// 是大章节首次渲染/滚动卡顿的主要根因之一。
//
// 现在：首次与术语/角色/上下文菜单/最近翻译按钮交互时才把 popoversMounted 置为 true，
// 之后 nextTick 内 4 个 Popover 被挂载，继续执行 toggle()。用户从未交互的卡片保持
// 0 个 Popover 实例；即便用户与每个段落都交互过，每个卡片也只有 4 个 Popover。
const popoversMounted = ref(false);
const ensurePopoversMounted = async (): Promise<void> => {
  if (popoversMounted.value) return;
  popoversMounted.value = true;
  await nextTick();
};
const paragraphCardRef = ref<HTMLElement | null>(null);
const paragraphTextRef = ref<HTMLElement | null>(null);
const hoveredTerm = ref<Terminology | null>(null);
const hoveredCharacter = ref<CharacterSetting | null>(null);
const hoveredCharacters = ref<CharacterSetting[]>([]); // 多个匹配的角色
// 用于延迟关闭 Popover 的定时器
let termPopoverCloseTimer: ReturnType<typeof setTimeout> | null = null;
let characterPopoverCloseTimer: ReturnType<typeof setTimeout> | null = null;
const recentTranslationButtonRef = ref<HTMLElement | null>(null);

/**
 * 将文本转换为包含高亮术语和角色的节点数组
 *
 * 性能关键：使用模块级记忆化版本（parseTextForHighlightingMemoized）。
 * 只要 `terminologies` 和 `characterSettings` 的数组引用稳定（由
 * BookDetailsPage.stableTerminologies/stableCharacterSettings 保证），
 * 同一段落文本的高亮解析结果会被缓存复用，避免在书籍其他字段变化时
 * 重新执行昂贵的注音剥离与正则匹配。
 */
// 空数组常量：避免在 props 未提供时生成临时字面量（会破坏 WeakMap 缓存命中）
const EMPTY_TERMS: Terminology[] = [];
const EMPTY_CHARS: CharacterSetting[] = [];

const highlightedText = computed(
  (): Array<{
    type: 'text' | 'term' | 'character';
    content: string;
    term?: Terminology;
    character?: CharacterSetting;
    characters?: CharacterSetting[];
  }> => {
    if (!hasContent.value) {
      return [{ type: 'text', content: props.paragraph.text }];
    }

    return parseTextForHighlightingMemoized(
      props.paragraph.text,
      props.terminologies ?? EMPTY_TERMS,
      props.characterSettings ?? EMPTY_CHARS,
    );
  },
);

// 处理术语悬停
const handleTermMouseEnter = async (event: Event, term: Terminology) => {
  // 清除关闭定时器
  if (termPopoverCloseTimer) {
    clearTimeout(termPopoverCloseTimer);
    termPopoverCloseTimer = null;
  }
  hoveredTerm.value = term;
  const target = event.currentTarget as HTMLElement;
  if (!target) return;
  // 首次交互时按需挂载 Popover
  await ensurePopoversMounted();
  popoversRef.value?.toggleTerm(event, target);
};

// 处理术语鼠标离开（添加延迟，允许移动到 Popover）
const handleTermMouseLeave = () => {
  // 设置延迟关闭，给用户时间移动到 Popover
  termPopoverCloseTimer = setTimeout(() => {
    popoversRef.value?.hideTerm();
    termPopoverCloseTimer = null;
  }, 100); // 100ms 延迟
};

// Popover 鼠标进入时取消关闭
const handleTermPopoverMouseEnter = () => {
  if (termPopoverCloseTimer) {
    clearTimeout(termPopoverCloseTimer);
    termPopoverCloseTimer = null;
  }
};

// 当术语 Popover 关闭时清理状态
const handleTermPopoverHide = () => {
  if (termPopoverCloseTimer) {
    clearTimeout(termPopoverCloseTimer);
    termPopoverCloseTimer = null;
  }
  hoveredTerm.value = null;
};

// 处理角色悬停（支持多个匹配的角色）
// allCharacters 数组已经按出现次数排序（出现次数多的在前）
const handleCharacterMouseEnter = async (
  event: Event,
  character: CharacterSetting,
  allCharacters?: CharacterSetting[],
) => {
  // 清除关闭定时器
  if (characterPopoverCloseTimer) {
    clearTimeout(characterPopoverCloseTimer);
    characterPopoverCloseTimer = null;
  }
  hoveredCharacter.value = character; // 用于向后兼容，显示第一个角色（出现次数最多的）
  // 保持排序后的顺序，确保在 Popover 中显示时也按出现次数排序
  hoveredCharacters.value = allCharacters && allCharacters.length > 0 ? allCharacters : [character];
  const target = event.currentTarget as HTMLElement;
  if (!target) return;
  // 首次交互时按需挂载 Popover
  // 首次交互时按需挂载 Popover
  await ensurePopoversMounted();
  popoversRef.value?.toggleCharacter(event, target);
};

// 处理角色鼠标离开（添加延迟，允许移动到 Popover）
const handleCharacterMouseLeave = () => {
  // 设置延迟关闭，给用户时间移动到 Popover
  characterPopoverCloseTimer = setTimeout(() => {
    popoversRef.value?.hideCharacter();
    characterPopoverCloseTimer = null;
  }, 100); // 100ms 延迟
};

// Popover 鼠标进入时取消关闭
const handleCharacterPopoverMouseEnter = () => {
  if (characterPopoverCloseTimer) {
    clearTimeout(characterPopoverCloseTimer);
    characterPopoverCloseTimer = null;
  }
};

// 当角色 Popover 关闭时清理状态
const handleCharacterPopoverHide = () => {
  if (characterPopoverCloseTimer) {
    clearTimeout(characterPopoverCloseTimer);
    characterPopoverCloseTimer = null;
  }
  hoveredCharacter.value = null;
  hoveredCharacters.value = [];
};

// 处理段落悬停（仅用于上下文设置）
const handleParagraphMouseEnter = () => {
  // 防止切页卸载过程中的残留 mouseenter 把上下文改回旧书
  if (props.bookId && contextStore.currentBookId !== props.bookId) {
    return;
  }
  // 如果提供了 bookId 和 chapterId，同时更新书籍、章节和段落
  if (props.bookId && props.chapterId) {
    contextStore.setContext(
      {
        currentBookId: props.bookId,
        currentChapterId: props.chapterId,
        hoveredParagraphId: props.paragraph.id,
      },
      props.paragraph.text,
    );
  } else {
    // 如果没有提供 bookId 和 chapterId，尝试通过段落 ID 查找
    const currentBookId = contextStore.getContext.currentBookId;
    if (currentBookId) {
      const book = booksStore.getBookById(currentBookId);
      if (book) {
        const location = ChapterService.findParagraphLocation(book, props.paragraph.id);
        if (location) {
          contextStore.setContext(
            {
              currentBookId: currentBookId,
              currentChapterId: location.chapter.id,
              hoveredParagraphId: props.paragraph.id,
            },
            props.paragraph.text,
          );
          return;
        }
      }
    }
    // 如果找不到位置信息，只设置段落
    contextStore.setHoveredParagraph(props.paragraph.id, props.paragraph.text);
  }
};

// 翻译编辑状态
const editingTranslationValue = ref('');
const isEditingTranslation = ref(false);
const editingLanguage = ref(targetLanguage.value);
const toast = useToastWithHistory();
const settingsStore = useSettingsStore();
// 重挂载恢复编辑态时，待写回的草稿值（让 onTranslationOpen 用它而非已保存的 rawTranslationText 初始化）
const pendingRestoreDraft = ref<string | null>(null);
const translationTextareaRef = ref<InstanceType<typeof Textarea> | null>(null);
const translationInplaceRef = ref<InstanceType<typeof Inplace> | null>(null);
const translationDisplayRef = ref<HTMLElement | null>(null);
// 存储点击位置对应的字符索引
const clickedCharIndex = ref<number | null>(null);

// 监听外部数据变化，同步到编辑中的值
// 当 undo/redo、chat assistant edit、revert 等操作修改了段落数据时，
// rawTranslationText 会更新，需要同步到 editingTranslationValue
watch(rawTranslationText, (newVal) => {
  if (
    isEditingTranslation.value &&
    editingLanguage.value === targetLanguage.value &&
    newVal !== editingTranslationValue.value
  ) {
    editingTranslationValue.value = newVal;
  }
});

/**
 * 安全地从 Vue 组件实例中提取 $el 属性
 */
const getComponentElement = (componentInstance: unknown): HTMLElement | undefined => {
  const instance = componentInstance as { $el?: HTMLElement };
  return instance.$el;
};

/**
 * 计算点击位置对应的字符索引
 * 使用 Range API 来精确定位光标位置
 */
// Firefox caretPositionFromPoint 的类型签名
type CaretPositionFromPoint = (x: number, y: number) => { offsetNode: Node; offset: number } | null;

const hasCaretPositionFromPoint = (): boolean =>
  typeof (document as unknown as { caretPositionFromPoint?: CaretPositionFromPoint })
    .caretPositionFromPoint === 'function';

// Firefox: 通过 caretPositionFromPoint 构造等价的 Range
const buildRangeFromCaretPosition = (x: number, y: number): Range | null => {
  const caretPos = (
    document as unknown as { caretPositionFromPoint: CaretPositionFromPoint }
  ).caretPositionFromPoint(x, y);
  if (!caretPos) return null;
  const range = document.createRange();
  if (caretPos.offsetNode.nodeType === Node.TEXT_NODE) {
    const offset = Math.min(caretPos.offset, caretPos.offsetNode.textContent?.length || 0);
    range.setStart(caretPos.offsetNode, offset);
    range.setEnd(caretPos.offsetNode, offset);
  }
  return range;
};

// 步骤 1：通过浏览器 caret API 解析点击位置对应的 Range
const resolveCaretRange = (event: MouseEvent): Range | null => {
  if (document.caretRangeFromPoint) {
    // Chrome, Safari, Edge
    return document.caretRangeFromPoint(event.clientX, event.clientY);
  }
  if (hasCaretPositionFromPoint()) {
    return buildRangeFromCaretPosition(event.clientX, event.clientY);
  }
  return null;
};

// 步骤 2：测量元素起点到 Range 起点之间的字符数（自动跨 HTML 标签）
const measureCharsBeforeRange = (textElement: HTMLElement, range: Range): number => {
  const textRange = document.createRange();
  textRange.selectNodeContents(textElement);
  textRange.setEnd(range.startContainer, range.startOffset);
  return textRange.toString().length;
};

// 解析行高：lineHeight 失效时退化为 fontSize * 1.8
const resolveLineHeight = (style: CSSStyleDeclaration): number => {
  const fromLineHeight = parseFloat(style.lineHeight);
  if (!Number.isNaN(fromLineHeight) && fromLineHeight > 0) return fromLineHeight;
  const fontSize = parseFloat(style.fontSize);
  return (Number.isNaN(fontSize) ? 0 : fontSize) * 1.8;
};

// 步骤 3a：累加 lineIndex 之前所有行的字符数（含换行符）
const accumulatePreviousLinesOffset = (lines: string[], lineIndex: number): number => {
  let charIndex = 0;
  const upperBound = Math.min(lineIndex, lines.length);
  for (let i = 0; i < upperBound; i++) {
    const line = lines[i];
    if (line !== undefined) {
      charIndex += line.length + 1; // +1 为换行符
    }
  }
  return charIndex;
};

// 步骤 3b：用 canvas 测量字符宽度，在当前行内定位点击 X 坐标对应的字符索引
const findCharIndexInLine = (
  context: CanvasRenderingContext2D,
  currentLine: string,
  relativeX: number,
  lineStartIndex: number,
): number => {
  let currentX = 0;
  for (let i = 0; i <= currentLine.length; i++) {
    if (i < currentLine.length) {
      const char = currentLine[i];
      if (char === undefined) continue;
      const charWidth = context.measureText(char).width;
      const nextX = currentX + charWidth;

      // 判断点击位置更接近哪个字符
      if (relativeX >= currentX && relativeX < nextX) {
        const midPoint = currentX + charWidth / 2;
        return lineStartIndex + (relativeX < midPoint ? i : Math.min(i + 1, currentLine.length));
      }
      currentX = nextX;
    } else {
      // 行尾
      if (relativeX >= currentX) {
        return lineStartIndex + currentLine.length;
      }
    }
  }
  // 测量未命中（例如点击在行首左侧），返回行尾
  return lineStartIndex + currentLine.length;
};

// 步骤 3：Range API 不可用时的坐标兜底：按行 + canvas 测量估算字符索引
const getCharIndexByCoordinates = (
  event: MouseEvent,
  textElement: HTMLElement,
  text: string,
): number => {
  const style = window.getComputedStyle(textElement);
  const rect = textElement.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;

  // 计算行号
  const lineHeight = resolveLineHeight(style);
  const paddingTop = parseFloat(style.paddingTop) || 0;
  const lineIndex = Math.max(0, Math.floor((y - paddingTop) / lineHeight));

  // 将文本按行分割
  const lines = text.split('\n');

  // 点击在所有行之后，返回文本末尾
  if (lineIndex >= lines.length) return text.length;

  const currentLine = lines[lineIndex];
  if (currentLine === undefined) return text.length;

  const charIndex = accumulatePreviousLinesOffset(lines, lineIndex);
  const paddingLeft = parseFloat(style.paddingLeft) || 0;
  const relativeX = x - paddingLeft;

  // 使用 canvas 测量字符宽度
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) return charIndex + currentLine.length;
  context.font = `${style.fontSize} ${style.fontFamily}`;
  return findCharIndexInLine(context, currentLine, relativeX, charIndex);
};

const getCharIndexFromClick = (event: MouseEvent, textElement: HTMLElement): number => {
  const text = translationText.value;
  if (!text || !textElement) return 0;

  // 优先使用 Range API 精确定位
  const range = resolveCaretRange(event);
  if (range && textElement.contains(range.commonAncestorContainer)) {
    return measureCharsBeforeRange(textElement, range);
  }

  // Range API 不可用或未命中时，使用坐标兜底
  return getCharIndexByCoordinates(event, textElement, text);
};

/**
 * 处理翻译文本显示区域的点击事件
 */
const handleTranslationDisplayClick = (event: MouseEvent) => {
  if (translationDisplayRef.value) {
    clickedCharIndex.value = getCharIndexFromClick(event, translationDisplayRef.value);
  }
};

// 开始编辑翻译
const onTranslationOpen = () => {
  editingLanguage.value = targetLanguage.value;
  // 恢复重挂载草稿时用草稿值；否则用原始翻译文本初始化（避免格式化后的文本被保存到数据库）
  editingTranslationValue.value = pendingRestoreDraft.value ?? rawTranslationText.value;
  pendingRestoreDraft.value = null;
  isEditingTranslation.value = true;
  // 通知父组件开始编辑
  emit('paragraph-edit-start', props.paragraph.id);
  // 使用 nextTick 确保 DOM 更新后再聚焦
  nextTick(() => {
    if (translationTextareaRef.value) {
      // PrimeVue Textarea 组件内部使用 textarea 元素
      // 尝试多种方式访问 textarea 元素
      let textareaElement: HTMLTextAreaElement | null = null;

      // 方式1: 通过 $el 访问
      const componentElement = getComponentElement(translationTextareaRef.value);
      if (componentElement) {
        textareaElement = componentElement.querySelector('textarea');
      }

      // 方式2: 如果 $el 是 textarea 本身
      if (!textareaElement && componentElement instanceof HTMLTextAreaElement) {
        textareaElement = componentElement;
      }

      // 方式3: 通过组件实例的 input 属性（某些 PrimeVue 版本）
      if (!textareaElement) {
        const instance = translationTextareaRef.value as { input?: HTMLTextAreaElement };
        if (instance.input) {
          textareaElement = instance.input;
        }
      }

      if (textareaElement) {
        textareaElement.focus();
        // 如果有保存的点击位置，使用它；否则移到文本末尾
        const targetPosition =
          clickedCharIndex.value !== null
            ? Math.max(0, Math.min(clickedCharIndex.value, textareaElement.value.length))
            : textareaElement.value.length;
        textareaElement.setSelectionRange(targetPosition, targetPosition);
        // 清除保存的点击位置
        clickedCharIndex.value = null;
      }
    }
  });
};

// 保存翻译
const onTranslationClose = () => {
  if (!isEditingTranslation.value) return;
  // 与原始翻译文本比较，而不是格式化后的文本
  if (editingLanguage.value !== targetLanguage.value) {
    toast.add({
      severity: 'warn',
      summary: translateText(settingsStore.uiLocale, 'books.targetChanged'),
      detail: translateText(settingsStore.uiLocale, 'books.reopenEditor'),
      life: 3000,
    });
  } else if (editingTranslationValue.value !== rawTranslationText.value) {
    emit('update-translation', props.paragraph.id, editingTranslationValue.value);
  }
  endTranslationEdit();
};

// 结束编辑的公共清理（apply / cancel / Esc / 失焦共用）：清除暂存草稿并通知父组件停止编辑
const endTranslationEdit = () => {
  isEditingTranslation.value = false;
  props.editDraftStore?.delete(`${props.paragraph.id}:${editingLanguage.value}`);
  emit('paragraph-edit-stop', props.paragraph.id);
};

// 应用更改
const applyTranslation = (closeCallback: () => void) => {
  onTranslationClose();
  closeCallback();
};

// 取消编辑
const cancelTranslation = (closeCallback: () => void) => {
  // 恢复为原始翻译文本，而不是格式化后的文本
  editingTranslationValue.value = rawTranslationText.value;
  // 先做公共清理再关闭：之后触发的 @close 因已不在编辑态而直接返回，不会保存
  endTranslationEdit();
  closeCallback();
};

// 处理键盘事件
const handleTranslationKeydown = (event: KeyboardEvent, closeCallback: () => void) => {
  // Enter 键：应用更改（保存并关闭）
  if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
    event.preventDefault();
    closeCallback();
    onTranslationClose();
  }
  // Shift+Enter：允许换行（不阻止默认行为，让浏览器处理换行）
  // 这里不需要处理，让默认行为发生即可
  // Escape 键：取消编辑
  else if (event.key === 'Escape') {
    event.preventDefault();
    // 恢复为原始翻译文本，而不是格式化后的文本
    editingTranslationValue.value = rawTranslationText.value;
    closeCallback();
  }
};

// 处理上下文菜单图标点击
const contextMenuButtonRef = ref<HTMLElement | null>(null);
const contextMenuTargetRef = ref<HTMLElement | null>(null);

const handleContextMenuClick = async (event: MouseEvent) => {
  // 检查是否有文本选择
  checkTextSelection();

  const buttonEl = contextMenuButtonRef.value;
  if (!buttonEl) return;
  // 首次交互时按需挂载 Popover
  await ensurePopoversMounted();
  popoversRef.value?.showContextMenu(event, buttonEl);
};

// 处理右键点击段落卡片
// 追踪上一次右键菜单显示时间，用于检测快速连续触发
const handleParagraphContextMenu = async (event: MouseEvent) => {
  event.preventDefault();

  // 检查是否有文本选择
  checkTextSelection();

  // 创建或获取临时目标元素在鼠标位置
  let target = contextMenuTargetRef.value;

  if (!target || !document.body.contains(target)) {
    target = document.createElement('div');
    target.style.position = 'fixed';
    target.style.width = '1px';
    target.style.height = '1px';
    target.style.pointerEvents = 'none';
    target.style.zIndex = '-1';
    target.style.opacity = '0';
    document.body.appendChild(target);
    contextMenuTargetRef.value = target;
  }

  // 设置临时元素位置为鼠标光标位置
  target.style.left = `${event.clientX}px`;
  target.style.top = `${event.clientY}px`;

  // 首次交互时按需挂载 Popover
  await ensurePopoversMounted();

  // 使用 composable 显示上下文菜单
  // 这会自动隐藏之前活动的菜单
  if (target && document.body.contains(target)) {
    popoversRef.value?.showContextMenu(event, target);
  }
};

/**
 * 通过点击 PrimeVue Inplace 的 display 区域来触发进入编辑态。
 * handleEditTranslationClick（按钮点击）与 defineExpose.startEditing（父组件命令式）共用。
 */
const enterTranslationEditingByClick = () => {
  if (!translationInplaceRef.value || !hasTranslation.value) return;
  const inplaceElement = getComponentElement(translationInplaceRef.value);
  if (!inplaceElement) return;
  const displayElement = inplaceElement.querySelector('.p-inplace-display') as HTMLElement;
  if (displayElement) {
    displayElement.click();
  }
};

// 处理编辑翻译按钮点击
const handleEditTranslationClick = () => {
  enterTranslationEditingByClick();
};

// 处理最近翻译按钮悬停
const handleRecentTranslationMouseEnter = async (event: Event) => {
  if (!recentTranslationButtonRef.value || !mostRecentTranslation.value) return;
  const target = recentTranslationButtonRef.value;
  // 首次交互时按需挂载 Popover
  await ensurePopoversMounted();
  popoversRef.value?.toggleRecent(event, target);
};

// 处理最近翻译按钮鼠标离开
const handleRecentTranslationMouseLeave = () => {
  popoversRef.value?.hideRecent();
};

// 处理校对段落
const handleProofread = () => {
  closeContextMenu();
  // 触发校对事件
  emit('proofread', props.paragraph.id);
};

// 关闭上下文菜单的辅助函数
const closeContextMenu = () => {
  popoversRef.value?.hideContextMenu();
};

const handlePolish = () => {
  closeContextMenu();
  // 触发润色事件
  emit('polish', props.paragraph.id);
};

const handleRetranslate = () => {
  emit('retranslate', props.paragraph.id);
};

// 复制段落原文到 AI 助手输入框
const handleCopyToAssistant = () => {
  closeContextMenu();
  // 使用 ExplainService 准备文本并发送到助手输入框
  if (props.paragraph.text) {
    const preparedText = ExplainService.prepareTextForAssistant(props.paragraph.text);
    uiStore.setAssistantInputMessage(preparedText);
  }
};

// 存储当前是否有文本选择（在原始文本中）
const hasTextSelection = ref(false);

// 检查是否有文本选择（在原始文本中）
const checkTextSelection = (): boolean => {
  if (!paragraphTextRef.value) {
    hasTextSelection.value = false;
    return false;
  }
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) {
    hasTextSelection.value = false;
    return false;
  }
  const range = selection.getRangeAt(0);
  // 检查选择是否在段落文本元素内
  const hasSelection =
    range.toString().trim().length > 0 &&
    paragraphTextRef.value.contains(range.commonAncestorContainer);
  hasTextSelection.value = hasSelection;
  return hasSelection;
};

// 获取选中的文本
const getSelectedText = (): string | null => {
  if (!paragraphTextRef.value) {
    return null;
  }
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) {
    return null;
  }
  const range = selection.getRangeAt(0);
  // 检查选择是否在段落文本元素内
  if (!paragraphTextRef.value.contains(range.commonAncestorContainer)) {
    return null;
  }
  const selectedText = range.toString().trim();
  return selectedText.length > 0 ? selectedText : null;
};

// 解释选中的文本
const handleExplainSelection = () => {
  closeContextMenu();
  // 获取选中的文本
  const selectedText = getSelectedText();
  if (selectedText) {
    // 使用 ExplainService 生成解释提示词并发送到助手输入框
    const explainPrompt = ExplainService.generatePrompt(selectedText, settingsStore.uiLocale);
    uiStore.setAssistantInputMessage(explainPrompt);
  }
};

// 翻译历史对话框
const showTranslationHistoryDialog = ref(false);

// 获取可用的翻译历史数量（用于显示按钮文本）
const translationHistoryCount = computed(() => {
  if (!props.paragraph.translations || props.paragraph.translations.length === 0) {
    return 0;
  }
  return Math.min(props.paragraph.translations.length, 5);
});

// 打开翻译历史对话框
const openTranslationHistory = () => {
  showTranslationHistoryDialog.value = true;
  closeContextMenu();
  popoversRef.value?.hideRecent();
};

// 处理对话框中选择翻译
const handleDialogSelectTranslation = (translationId: string) => {
  emit('select-translation', props.paragraph.id, translationId);
};

// 编辑中实时把草稿同步到 editDraftStore：钉住实例（滚出窗口后仍持有焦点）继续输入时也持续更新，
// 否则滚回窗口时新实例的 onMounted 会先读到旧草稿、旧钉住实例的 onBeforeUnmount 后写入，导致最新输入回退。
watch(editingTranslationValue, (draft) => {
  if (isEditingTranslation.value) {
    props.editDraftStore?.set(`${props.paragraph.id}:${editingLanguage.value}`, draft);
  }
});

// 卸载前兜底暂存未保存编辑：编辑中段落被虚拟滚动卸载（滚出窗口）时，把当前草稿写入父级 editDraftStore，
// 以便重挂载（滚回 / 切到钉住层）后恢复，避免本地编辑态随实例销毁而丢失（实时 watch 之外的兜底）。
onBeforeUnmount(() => {
  if (isEditingTranslation.value && props.editDraftStore) {
    props.editDraftStore.set(
      `${props.paragraph.id}:${editingLanguage.value}`,
      editingTranslationValue.value,
    );
  }
});

// 重挂载后恢复编辑态：若父级 editDraftStore 中存有本段落的草稿，则自动重新进入编辑并写回草稿。
onMounted(() => {
  if (!props.editDraftStore || !hasTranslation.value) return;
  const draft = props.editDraftStore.get(`${props.paragraph.id}:${targetLanguage.value}`);
  if (draft === undefined) return;
  pendingRestoreDraft.value = draft;
  // 等 Inplace 的 display 区域挂好后再触发进入编辑（onTranslationOpen 会用 pendingRestoreDraft 初始化）
  void nextTick(() => {
    if (pendingRestoreDraft.value !== null) enterTranslationEditingByClick();
  });
});

// 组件卸载时清理临时元素
onUnmounted(() => {
  if (contextMenuTargetRef.value) {
    try {
      document.body.removeChild(contextMenuTargetRef.value);
    } catch {
      // 元素可能已经被移除，忽略错误
    }
    contextMenuTargetRef.value = null;
  }
});

// 暴露方法供父组件调用
defineExpose({
  startEditing: () => {
    enterTranslationEditingByClick();
  },
  stopEditing: () => {
    if (translationInplaceRef.value) {
      // 查找取消按钮并点击它来关闭编辑
      // 点击取消按钮会触发 @close 事件，从而调用 onTranslationClose 并发出 paragraph-edit-stop 事件
      const inplaceElement = getComponentElement(translationInplaceRef.value);
      if (inplaceElement) {
        // 查找取消按钮（通过图标类名）
        const cancelButton = inplaceElement
          .querySelector('.translation-edit-buttons button .pi-times')
          ?.closest('button') as HTMLElement;
        if (cancelButton) {
          cancelButton.click();
        } else {
          // 如果没有找到取消按钮，尝试查找并点击应用按钮（保存并关闭）
          const applyButton = inplaceElement
            .querySelector('.translation-edit-buttons button .pi-check')
            ?.closest('button') as HTMLElement;
          if (applyButton) {
            applyButton.click();
          }
        }
      }
    }
  },
  scrollIntoView: (options?: ScrollIntoViewOptions) => {
    if (paragraphCardRef.value) {
      paragraphCardRef.value.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
        ...options,
      });
    }
  },
});
</script>

<template>
  <div
    :id="props.id"
    ref="paragraphCardRef"
    class="paragraph-card"
    :class="{
      'has-content': hasContent,
      'paragraph-selected': props.selected,
      'touch-layout': isTouchLayout,
    }"
    tabindex="-1"
    @contextmenu="handleParagraphContextMenu"
    @mouseenter="handleParagraphMouseEnter"
    @click="emit('paragraph-click', props.paragraph.id)"
  >
    <span v-if="hasContent" class="paragraph-icon">¶</span>
    <!-- 桌面端：最近翻译按钮 -->
    <button
      v-if="!isTouchLayout && hasOtherTranslations"
      ref="recentTranslationButtonRef"
      class="recent-translation-icon-button"
      :style="{ right: `${recentTranslationButtonRight}rem` }"
      @click.stop="openTranslationHistory"
      @mouseenter="handleRecentTranslationMouseEnter"
      @mouseleave="handleRecentTranslationMouseLeave"
    >
      <i class="pi pi-history" />
    </button>
    <!-- 桌面端：编辑翻译按钮 -->
    <button
      v-if="!isTouchLayout && isEditButtonVisible"
      class="edit-translation-icon-button"
      :style="{ right: `${editButtonRight}rem` }"
      @click.stop="handleEditTranslationClick"
    >
      <i class="pi pi-pencil" />
    </button>
    <!-- 桌面端：上下文菜单按钮 -->
    <button
      v-if="!isTouchLayout && hasContent"
      ref="contextMenuButtonRef"
      class="context-menu-icon-button"
      @click.stop="handleContextMenuClick"
    >
      <i class="pi pi-ellipsis-v" />
    </button>
    <div class="paragraph-content">
      <p ref="paragraphTextRef" class="paragraph-text">
        <ParagraphHighlightedText
          :nodes="highlightedText"
          @term-enter="handleTermMouseEnter"
          @term-leave="handleTermMouseLeave"
          @character-enter="handleCharacterMouseEnter"
          @character-leave="handleCharacterMouseLeave"
        />
      </p>
      <div
        v-if="hasTranslation || props.isTranslating || props.isPolishing || props.isProofreading"
        class="paragraph-translation-wrapper"
      >
        <!-- 正在翻译或润色时显示 skeleton（覆盖现有翻译） -->
        <div
          v-if="props.isTranslating || props.isPolishing || props.isProofreading"
          class="paragraph-translation-skeleton"
        >
          <Skeleton width="100%" height="1.5rem" />
          <Skeleton width="85%" height="1.5rem" />
          <Skeleton width="70%" height="1.5rem" />
        </div>
        <!-- 有翻译文本且不在翻译时显示可编辑的翻译 -->
        <Inplace
          ref="translationInplaceRef"
          v-else-if="hasTranslation"
          class="translation-inplace"
          @open="onTranslationOpen"
          @close="onTranslationClose"
        >
          <template #display>
            <p
              ref="translationDisplayRef"
              class="paragraph-translation"
              @click="handleTranslationDisplayClick"
            >
              <template v-for="(node, index) in translationNodes" :key="index">
                <span v-if="node.type === 'text'">{{ node.content }}</span>
                <mark v-else class="search-highlight">{{ node.content }}</mark>
              </template>
            </p>
          </template>
          <template #content="{ closeCallback }">
            <div class="paragraph-translation-edit">
              <Textarea
                ref="translationTextareaRef"
                v-model="editingTranslationValue"
                :data-target-language="editingLanguage"
                class="translation-textarea"
                :auto-resize="true"
                @keydown="(e) => handleTranslationKeydown(e, closeCallback)"
              />
              <div class="translation-edit-actions">
                <div class="translation-edit-hints">
                  <span class="hint-text">{{ t('translationUi.editorHint') }}</span>
                </div>
                <div class="translation-edit-buttons">
                  <Button
                    :label="t('translationUi.cancel')"
                    icon="pi pi-times"
                    class="p-button-text p-button-sm"
                    size="small"
                    @click="cancelTranslation(closeCallback)"
                  />
                  <Button
                    :label="t('translationUi.apply')"
                    icon="pi pi-check"
                    class="p-button-sm"
                    size="small"
                    @click="applyTranslation(closeCallback)"
                  />
                </div>
              </div>
            </div>
          </template>
        </Inplace>
      </div>
    </div>

    <!-- 性能关键：所有 Popover 延迟挂载（首次交互后 nextTick 内完成），
         避免在 2000 段的章节里一次性创建 8000 个 Popover 实例。 -->
    <ParagraphPopovers
      :target-language="targetLanguage"
      v-if="popoversMounted"
      ref="popoversRef"
      :term="hoveredTerm"
      :character="hoveredCharacter"
      :characters="hoveredCharacters"
      :recent-translation="mostRecentTranslation"
      :has-text-selection="hasTextSelection"
      :translation-history-count="translationHistoryCount"
      @term-enter="handleTermPopoverMouseEnter"
      @term-hide="handleTermPopoverHide"
      @character-enter="handleCharacterPopoverMouseEnter"
      @character-hide="handleCharacterPopoverHide"
      @explain-selection="handleExplainSelection"
      @proofread="handleProofread"
      @polish="handlePolish"
      @retranslate="handleRetranslate"
      @copy-to-assistant="handleCopyToAssistant"
      @open-history="openTranslationHistory"
    />

    <!-- 翻译历史对话框 -->
    <TranslationHistoryDialog
      :visible="showTranslationHistoryDialog"
      :target-language="targetLanguage"
      :paragraph="paragraph"
      @update:visible="(val) => (showTranslationHistoryDialog = val)"
      @select-translation="handleDialogSelectTranslation"
    />
  </div>
</template>

<style scoped>
/* 段落卡片 */
.paragraph-card {
  padding: 1rem 1.25rem;
  width: 100%;
  position: relative;
  transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
}

.paragraph-card:focus {
  outline: none;
}

.paragraph-icon {
  position: absolute;
  top: 0.75rem;
  left: 0.75rem;
  font-size: 1rem;
  color: var(--moon-opacity-40);
  opacity: 0;
  transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
  pointer-events: none;
  z-index: 1;
}

.paragraph-card.has-content:hover .paragraph-icon {
  opacity: 1;
  color: var(--primary-opacity-70);
  transform: translateY(-2px);
}

.recent-translation-icon-button {
  position: absolute;
  top: 0.75rem;
  width: 1.75rem;
  height: 1.75rem;
  display: flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: 1px solid var(--white-opacity-20);
  border-radius: 4px;
  color: var(--moon-opacity-40);
  cursor: pointer;
  opacity: 0;
  transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
  z-index: 2;
}

.recent-translation-icon-button:hover {
  background-color: var(--white-opacity-10);
  border-color: var(--primary-opacity-50);
  color: var(--primary-opacity-100);
  opacity: 1;
}

.paragraph-card.has-content:hover .recent-translation-icon-button {
  opacity: 1;
}

.edit-translation-icon-button {
  position: absolute;
  top: 0.75rem;
  width: 1.75rem;
  height: 1.75rem;
  display: flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: 1px solid var(--white-opacity-20);
  border-radius: 4px;
  color: var(--moon-opacity-40);
  cursor: pointer;
  opacity: 0;
  transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
  z-index: 2;
}

.edit-translation-icon-button:hover {
  background-color: var(--white-opacity-10);
  border-color: var(--primary-opacity-50);
  color: var(--primary-opacity-100);
  opacity: 1;
}

.paragraph-card.paragraph-selected .edit-translation-icon-button,
.paragraph-card.has-content:hover .edit-translation-icon-button {
  opacity: 1;
}

.context-menu-icon-button {
  position: absolute;
  top: 0.75rem;
  right: 1.25rem;
  width: 1.75rem;
  height: 1.75rem;
  display: flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: 1px solid var(--white-opacity-20);
  border-radius: 4px;
  color: var(--moon-opacity-40);
  cursor: pointer;
  opacity: 0;
  transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
  z-index: 2;
}

.context-menu-icon-button:hover {
  background-color: var(--white-opacity-10);
  border-color: var(--primary-opacity-50);
  color: var(--primary-opacity-100);
}

.paragraph-card.has-content:hover .context-menu-icon-button {
  opacity: 1;
}

.paragraph-content {
  width: 100%;
  padding-right: 6rem; /* 为按钮留出空间：历史按钮右边距4rem + 宽度1.75rem ≈ 6rem */
}

.paragraph-card.touch-layout .paragraph-content {
  padding-right: 0;
}

.paragraph-text {
  margin: 0;
  /* 设计系统：原文用显示字体（Noto Serif JP），正文色 fg-2 */
  font-family: 'Noto Serif JP', 'Songti SC', 'STSong', 'SimSun', serif;
  color: rgba(247, 244, 236, 0.9);
  font-size: 0.9375rem;
  line-height: 1.8;
  white-space: pre-wrap;
  word-break: break-word;
}

/* 原文与译文之间的分隔线：设计系统规定使用渐变 1px 分割线替代硬线条 */
.paragraph-translation-wrapper {
  margin: 0.75rem 0 0 0;
  padding-top: 0.75rem;
  border-top: none;
  background-image: linear-gradient(to right, transparent, rgba(255, 255, 255, 0.15), transparent);
  background-size: 100% 1px;
  background-repeat: no-repeat;
  background-position: top;
}

.translation-inplace {
  width: 100%;
}

.translation-inplace :deep(.p-inplace-display) {
  padding: 0;
  border: none;
  background: transparent;
  cursor: text;
  transition: background-color 0.2s cubic-bezier(0.4, 0, 0.2, 1);
}

.translation-inplace :deep(.p-inplace-display:focus) {
  outline: none;
}

.translation-inplace :deep(.p-inplace-display:hover) {
  background-color: var(--white-opacity-5);
  border-radius: 4px;
  padding: 0.25rem 0.5rem;
  margin: -0.25rem -0.5rem;
}

.paragraph-translation {
  margin: 0;
  /* 译文排印：
   * - 字体保留 Noto Serif JP，与原文形成同一阅读节奏。
   * - 颜色使用 tsukuyomi-200 (#BAC9DB) 而非设计 token 中的 tsukuyomi-500——
   *   后者在极暗底上对比度约 5:1，长段阅读偏吃力；
   *   提亮到 200 级可达约 10:1，同时仍保留"冷月蓝"的身份色以区别原文。
   */
  font-family: 'Noto Serif JP', 'Songti SC', 'STSong', 'SimSun', serif;
  color: rgba(186, 201, 219, 0.95);
  font-size: 0.9375rem;
  line-height: 1.8;
  white-space: pre-wrap;
  word-break: break-word;
}

.paragraph-translation:focus {
  outline: none;
}

.paragraph-translation-skeleton {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.paragraph-translation-skeleton :deep(.p-skeleton) {
  background: var(--white-opacity-10);
  border-radius: 4px;
}

.paragraph-translation-edit {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  width: 100%;
  max-width: 100%;
  min-width: 300px;
}

.translation-textarea {
  width: 100%;
}

.translation-textarea :deep(textarea) {
  color: var(--primary-opacity-90);
  font-size: 0.9375rem;
  line-height: 1.8;
  font-family: inherit;
  background: var(--white-opacity-5);
  border: 1px solid var(--primary-opacity-30);
  border-radius: 4px;
  padding: 0.5rem;
  resize: vertical;
  min-height: 3rem;
}

.translation-textarea :deep(textarea:focus) {
  outline: none;
  border-color: var(--primary-opacity-60);
  background: var(--white-opacity-8);
}

.translation-edit-actions {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.5rem;
}

.translation-edit-hints {
  display: flex;
  align-items: center;
}

.hint-text {
  font-size: 0.75rem;
  color: var(--moon-opacity-60);
  font-style: italic;
}

.translation-edit-buttons {
  display: flex;
  gap: 0.5rem;
  align-items: center;
}

.translation-edit-buttons :deep(.p-button .p-button-label) {
  white-space: nowrap;
}

@media (max-width: 768px) {
  .paragraph-translation-edit {
    min-width: 0;
  }

  .translation-edit-actions {
    flex-direction: column;
    align-items: stretch;
    gap: 0.375rem;
  }

  .translation-edit-buttons {
    width: 100%;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.5rem;
  }

  .translation-edit-buttons :deep(.p-button) {
    width: 100%;
    min-width: 0;
    justify-content: center;
  }

  .translation-edit-hints {
    width: 100%;
  }

  .hint-text {
    font-size: 0.6875rem;
    line-height: 1.35;
  }
}

/* 行内高亮（.term-highlight / .character-highlight 及其 hover）已迁移到
   ParagraphHighlightedText.vue（scoped）—— 这些 span 渲染于该子组件，父级 scoped 无法命中。 */

/* 术语 / 角色提示框内容容器（.term-popover-content / .character-popover-content 及滚动条样式、
   :deep(.p-popover-content) 内边距）已迁移到 ParagraphPopovers.vue（scoped）—— 内容渲染于该子组件的 Popover 内。 */

.popover-header {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

.popover-term-name,
.popover-character-name {
  font-size: 0.9375rem;
  font-weight: 600;
  color: var(--moon-opacity-100);
  line-height: 1.4;
}

.popover-character-name-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.popover-character-sex {
  font-size: 0.75rem;
  padding: 0.125rem 0.375rem;
  border-radius: 4px;
  background: rgba(168, 85, 247, 0.2);
  color: rgba(196, 181, 253, 1);
  font-weight: 500;
}

.popover-translation {
  font-size: 0.875rem;
  color: var(--moon-opacity-90);
  line-height: 1.4;
  font-weight: 500;
}

.popover-description {
  font-size: 0.8125rem;
  color: var(--moon-opacity-80);
  line-height: 1.5;
  margin-top: 0.25rem;
  padding-top: 0.5rem;
  border-top: 1px solid var(--white-opacity-20);
}

.popover-aliases {
  font-size: 0.8125rem;
  color: var(--moon-opacity-80);
  line-height: 1.5;
  margin-top: 0.25rem;
  padding-top: 0.5rem;
  border-top: 1px solid var(--white-opacity-20);
}

.popover-aliases-label {
  color: var(--moon-opacity-70);
}

.popover-aliases-list {
  color: var(--moon-opacity-90);
}

/* 多角色匹配提示 */
.popover-multiple-characters-hint {
  margin-bottom: 0.5rem;
  padding-bottom: 0.5rem;
  border-bottom: 1px solid var(--white-opacity-20);
}

.popover-multiple-characters-hint .hint-text {
  font-size: 0.8125rem;
  color: var(--moon-opacity-80);
  font-style: italic;
  font-weight: 500;
}

/* 角色分隔线 */
.popover-character-divider {
  height: 1px;
  background: var(--white-opacity-20);
  margin: 0.75rem 0;
}

/* 角色项容器（.popover-character-item）已迁移到 ParagraphCharacterPopoverList.vue（scoped）——
   该元素渲染于该子组件，父级 scoped 无法命中。 */

/* 搜索高亮 */
.search-highlight {
  background-color: rgba(242, 192, 55, 0.3);
  color: theme('colors.warning.DEFAULT');
  border-radius: 2px;
  padding: 0 1px;
}

/* 最近翻译提示框内容容器（.recent-translation-popover-content 及 :deep(.p-popover-content) 内边距）
   已迁移到 ParagraphPopovers.vue（scoped）—— 内容渲染于该子组件的 Popover 内。 */

.recent-translation-text {
  font-size: 0.875rem;
  color: var(--moon-opacity-90);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 200px;
  overflow-y: auto;
  padding: 0.5rem;
  background: var(--white-opacity-5);
  border-radius: 4px;
  border: 1px solid var(--white-opacity-10);
}

.recent-translation-hint {
  font-size: 0.75rem;
  color: var(--moon-opacity-60);
  font-style: italic;
  text-align: center;
  padding-top: 0.25rem;
}

.popover-label {
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--moon-opacity-90);
  margin-bottom: 0.25rem;
}

/* 上下文菜单 Popover 样式 - 注意: portaled 到 body 的内容样式在 unscoped style 块中 */

.context-menu-content {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

/* 上下文菜单分隔线 */
.context-menu-divider {
  height: 1px;
  background: var(--white-opacity-20);
  margin: 0.5rem 0;
}

/* 翻译历史部分 */
.translation-history-section {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

.translation-history-list {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  max-height: 20rem;
  overflow-y: auto;
  padding: 0.25rem 0;
}

.translation-history-item {
  padding: 0.5rem 0.75rem;
  border-radius: 4px;
  cursor: pointer;
  transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
  border: 1px solid transparent;
}

.translation-history-item:hover {
  background-color: var(--white-opacity-10);
  border-color: var(--primary-opacity-30);
}

.translation-history-item.is-selected {
  background-color: var(--primary-opacity-20);
  border-color: var(--primary-opacity-50);
}

.translation-history-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 0.25rem;
}

.translation-history-model {
  font-size: 0.75rem;
  color: var(--moon-opacity-70);
  font-weight: 500;
}

.translation-history-check {
  font-size: 0.75rem;
  color: var(--primary-opacity-100);
}

.translation-history-text {
  font-size: 0.8125rem;
  color: var(--moon-opacity-90);
  line-height: 1.4;
  word-break: break-word;
}
</style>

<!--
  Unscoped 样式：用于 PrimeVue Popover portal 到 body 的上下文菜单内容。
  因为 Popover 默认 appendTo="body"，scoped 样式无法覆盖 PrimeVue 的暗色主题。
  使用 .context-menu-popover 前缀限定作用域，避免影响其他组件。
-->
<style>
.context-menu-popover .p-popover-content {
  padding: 0.5rem;
}

.context-menu-popover .context-menu-button.p-button.p-button-text {
  width: 100%;
  justify-content: flex-start;
  padding: 0.5rem 0.75rem;
  font-size: 0.875rem;
  color: var(--moon-opacity-100);
  transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
}

.context-menu-popover .context-menu-button.p-button.p-button-text:hover {
  background-color: var(--white-opacity-10);
  color: var(--primary-opacity-100);
}

.context-menu-popover .context-menu-button .p-button-label {
  font-weight: 500;
}
</style>
