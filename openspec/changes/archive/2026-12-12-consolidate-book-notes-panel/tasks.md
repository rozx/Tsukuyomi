# Tasks

## 1. 路由与状态工具（TDD）

- [x] 1.1 编写 `book-notes-route`、`MemoryService.countBookMemories` 与路由重定向的失败测试，覆盖合法/非法/缺省/数组/大小写 `tab`、旧路径重定向保留 query、单书记忆计数。
- [x] 1.2 实现 `src/composables/book-details/book-notes-route.ts`、`MemoryService.countBookMemories` 及 `src/router/routes.ts` 路由更新与重定向。

## 2. 设定笔记合并面板与三端适配（TDD）

- [x] 2.1 编写 `BookNotesPanel` 与 `BookDetailsPage`（桌面/平板/手机）的失败测试，覆盖侧栏 3 入口、Tab 切换与 URL 同步、内嵌模式去重标题、数量角标与实时刷新、键盘切 Tab、手机端四段标签同步、旧路径跳转与跨断点状态保持。
- [x] 2.2 为 `TerminologyPanel`、`CharacterSettingPanel`、`MemoryPanel` 增加可选 `embedded` 属性隐藏重复标题区。
- [x] 2.3 实现 `src/components/novel/BookNotesPanel.vue`（标题区 + 无障碍水平 Tab 栏 + 数量角标 + 实时记忆数监听）。
- [x] 2.4 更新 `useBookDetailsPage.ts`、`BookSidebarSettingsMenu.vue`、`BookDetailsDesktop.vue` 与既有快捷键测试，完成三端整合。

## 3. 多语言、文档与质量验证

- [x] 3.1 同步更新 `zh-CN`、`zh-TW`、`en-US` 的 `reader-ui.ts` 文案，并更新三语帮助文档与 `scripts/screenshots/shots.ts`。
- [x] 3.2 运行 Vitest 测试、`bun run lint`、`bun run type-check`、`bun run quality-check`，验证全部通过并勾选任务。

## 4. 面板视觉统一与 `AdaptiveDialog` 平板全局尺寸修复（TDD）

- [x] 4.1 统一术语/角色/记忆三个子面板的工具栏、卡片网格、空状态与编辑/详情/删除弹窗（抽取 `DialogFormField.vue` 与 `entity-dialog.css`）。
- [x] 4.2 编写 `useAdaptiveDialog` 与 `AdaptiveDialog` 平板/桌面/手机尺寸与响应式更新的失败测试（`src/__tests__/use-adaptive-dialog.test.ts`）。
- [x] 4.3 在共享 `useAdaptiveDialog.ts` / `AdaptiveDialog.vue` 实现平板默认继承 `desktopWidth`（上限 `92vw`）与自适应内容高度（上限 `92vh`），并移除各弹窗冗余的平板尺寸覆盖属性。
- [x] 4.4 运行全部相关单测、静态检查与平板多页面弹窗实测，验证通过后勾选任务。
