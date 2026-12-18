# Tasks

## 1. 测试先行（TDD）

- [x] 1.1 新增 `src/__tests__/book-details-store.test.ts`：覆盖 `catalogSortOrder` 与 `catalogScrollTop` 的默认值、按书隔离、持久化、旧数据兼容与异常值清洗
- [x] 1.2 扩展 `src/__tests__/volumes-list-utils.test.ts`：覆盖 `sortCatalogVolumes` 的正序/倒序、空数组、`chapters` 为 `undefined` 及不修改原数据
- [x] 1.3 新增 `src/__tests__/use-catalog-scroll-memory.ui.test.ts`：覆盖防抖保存、切书/卸载前 flush、骨架屏阶段不误覆盖、加载完成后恢复、排序切换重置、手机端窗口滚动隔离
- [x] 1.4 扩展 `src/__tests__/tablet-chapter-lists.ui.test.ts`：覆盖平板目录倒序时禁用上移/下移

## 2. 核心实现

- [x] 2.1 在 `src/stores/book-details.ts` 中新增 `CatalogSortOrder`、`catalogSortOrder`、`catalogScrollTop` 及对应 getters/actions 与数据清洗
- [x] 2.2 在 `src/components/novel/volumes-list-utils.ts` 中新增 `sortCatalogVolumes` 纯函数
- [x] 2.3 新增 `src/composables/book-details/useCatalogScrollMemory.ts`
- [x] 2.4 在 `src/composables/book-details/useBookDetailsPage.ts` 中接入 `sortedVolumes`、`catalogSortOrder`、`isCatalogReversed`、`toggleCatalogSortOrder`、滚动位置记忆与倒序重排守卫

## 3. 界面与多语言

- [x] 3.1 在 `src/i18n/{zh-CN,zh-TW,en-US}/reader-ui.ts` 中同步新增目录排序按钮文案
- [x] 3.2 更新 `src/components/novel/VolumesList.vue` 与 `src/components/novel/ChapterListItem.vue`（暴露 `scrollContainer`、倒序禁用拖拽与上下移）
- [x] 3.3 更新 `src/components/novel/VolumesListTablet.vue`（暴露 `scrollContainer`、倒序禁用上下移菜单项）
- [x] 3.4 更新 `src/pages/book-details/BookSidebar.vue`（渲染 `sortedVolumes`、增加排序切换按钮、绑定滚动容器）
- [x] 3.5 更新 `src/pages/book-details/BookMobileChapterTree.vue`、`src/pages/book-details/BookMobileCatalogSortButton.vue`、`src/pages/book-details/BookMobileTabContent.vue`、`src/pages/book-details/BookDetailsMobile.vue`、`src/pages/book-details/BookDetailsMobileOverview.vue`、`src/pages/book-details/BookDetailsMobileReader.vue`（渲染 `sortedVolumes`、复用共享排序切换按钮、倒序禁用上下移）

## 4. 验证

- [x] 4.1 运行相关 Vitest 单元与 UI 测试并确认全部通过
- [x] 4.2 运行变更文件 ESLint、`vue-tsc`、`check:i18n` 与 Fallow 重复/复杂度检查（仓内已有与本次无关的存量问题已在交付说明中单独列出）
- [ ] 4.3 注：当前环境未安装 `openspec` CLI，待在有 CLI 的环境运行 `openspec validate book-catalog-sort-and-scroll --strict --no-interactive`
