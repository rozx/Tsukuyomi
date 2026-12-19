# ci-validation Specification

## Purpose

为日常开发提供快速反馈，在准备合并和定时复查时提供项目完整测试、覆盖率和可维护性检查，让开发者能区分两种验证结果及各自的适用范围。

## Requirements

### Requirement: 日常 PR 检查

系统 SHALL 根据整个 PR 的变更选择测试，并取消同一 PR 已过时的日常运行。

#### Scenario: 只改文档

- **WHEN** PR 只涉及明确识别的文档路径
- **THEN** 系统 SHALL 跳过应用测试和代码分析，留下可见的范围判断

#### Scenario: 只改 CI 或附带文档

- **WHEN** 普通 PR 除明确识别的文档以外，仅新增或修改工作流 YAML、范围选择脚本或其自测
- **THEN** 系统 SHALL 执行 actionlint 和 CI 自测，不安装应用依赖，不运行应用检查或生成覆盖率

#### Scenario: CI 与应用混合变更

- **WHEN** 工作流或范围选择脚本与应用源码、依赖或测试配置在同一 PR 中修改
- **THEN** 系统 SHALL 在 CI 自测和 actionlint 之外保留应用变更要求的检查，不受文件顺序影响

#### Scenario: 修改源码

- **WHEN** 普通 PR 新增或修改可追踪的源文件
- **THEN** 系统 SHALL 运行受影响的测试、ESLint、类型检查和静态 Fallow，不生成或复用 Istanbul 覆盖率

#### Scenario: 检索评测源码

- **WHEN** 普通 PR 新增或修改 scripts/embedding-eval 下的 browser-retrieval.ts 或 event-probes.ts
- **THEN** 系统 SHALL 运行受影响测试和静态检查，允许没有受影响测试时继续文件读取测试。删除文件、混入未知脚本或强制全量事件仍 SHALL 运行全量检查

#### Scenario: 大范围依赖变更

- **WHEN** 普通 PR 进入受影响检查且涉及 src/i18n 下的源码、IndexedDB、章节向量服务或本地重排服务
- **THEN** 系统 SHALL 使用同一 PR 基准将受影响测试并行分为三片，三片并集等于未分片的测试集，任一片失败都必须使检查失败
- **AND** 其他受影响检查 SHALL 使用单片。静态 Fallow 和额外的文件读取测试 SHALL 各执行一次

#### Scenario: 测试直接读取文件

- **WHEN** 日常 PR 进入受影响测试路径，即使 Vitest 的变更选择未匹配任何测试
- **THEN** 系统 SHALL 独立执行 Electron 安全、卷章标题上下文、界面翻译键和三语帮助集合的文件读取测试，任一失败都必须使检查失败

#### Scenario: 应用内帮助内容

- **WHEN** 普通 PR 仅新增或修改 `public/help/` 下的 Markdown
- **THEN** 系统 SHALL 按受影响测试路径验证应用资源，删除或重命名已有资源时执行全量验证

#### Scenario: 无法安全缩小范围

- **WHEN** 修改依赖、测试配置、删除文件或变更其他不能可靠追踪的内容
- **THEN** 系统 SHALL 执行完整测试，或在无法取得基准时明确失败

### Requirement: 全量验证

系统 SHALL 在合并准备阶段提供全量测试和基于本次运行的覆盖率分析，并支持定时复查。

#### Scenario: 验证合并候选

- **WHEN** 代码 PR 从草稿转为可评审、获得批准或进入合并队列
- **THEN** 系统 SHALL 执行全量覆盖率测试，以本次报告检查变更的复杂度及覆盖风险

#### Scenario: 手动或定时检查

- **WHEN** 通过手动入口或每日计划触发检查
- **THEN** 系统 SHALL 在选定版本上运行全量测试并生成包含覆盖率分析的报告
