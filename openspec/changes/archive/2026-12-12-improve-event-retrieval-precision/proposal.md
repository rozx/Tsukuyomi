## Why

章节检索有时把仅人物相同、主客体相反或后续使用的段落排在目标事件前。需要用真实翻译块验证记忆召回，并用同一批正反例评估改进。

## What Changes

- 通过共用翻译入口验证实际书库中的记忆命中，记录样本限制。补充旧记忆里并列箭头映射的短词证据。
- 提高不相关问题的拒答能力，保护跨语言正例和已确认的字面命中。
- 让章节检索利用首次习得、首次尝试及事件方向的证据。以额外小说和多语言问题验证结果。

## Capabilities

### New Capabilities

### Modified Capabilities

- `memory-relevance-scoring`：识别成组记录的短原文和译名。
- `chapter-embedding-search`：处理证据不足、起源与方向相似的事件。
- `local-search-reranking`：扩展本地对照与多语言评测。

## Impact

影响章节检索、站内与外部 Agent 共用说明及本地评测。真实书库样本只在本地读取，回归集使用合成场景。
