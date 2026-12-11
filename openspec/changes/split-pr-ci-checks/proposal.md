# Proposal

## Why

同一 PR 连续推送时，每次都会重新跑全仓 Vitest 和 Istanbul。近期四次测试及覆盖率约需 7 至 11 分钟，后续 Fallow 步骤只需 10 至 15 秒。希望尽快反馈代码问题，也保留基于当前提交的完整测试和覆盖率检查。

## What Changes

- 按 PR 取消过时运行。普通更新选择受影响测试，保留静态分析，纯文档跳过应用检查。
- 日常 PR 仅变更工作流和范围选择脚本时，运行 actionlint 与 CI 自测，跳过应用检查。
- 在提请评审、批准、合并队列、手动和定时事件中运行全套测试并向 Fallow 提供覆盖率。
- 公开验证方式和分支保护边界，保持本地完整检查命令不变。

## Capabilities

### New Capabilities

- `ci-validation` — 选择检查范围、取消过时任务并区分静态检查与覆盖率检查。

### Modified Capabilities

## Impact

仅涉及 GitHub Actions、测试范围选择、相关测试和开发文档。无需更改发布流程、应用代码或仓库保护设置。
