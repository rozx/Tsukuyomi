# Tasks

## 1. 平板左侧导航栏底衬与工作台/阅读页留白自适应

- [x] 1.1 在 `src/__tests__/reading-sky.test.ts` 中新增回归测试（先确认失败）：覆盖平板工作台页隐藏月詠立绘与环轨、阅读页留白低于 `READING_FEATURE_MIN_WIDTH` 时收起月詠/新月/环轨并在放宽后恢复、以及存在 `#reading-sky-rail` 时平板左侧星空传送至导航栏锚点
- [x] 1.2 在 `src/layouts/main-layout/MainLayoutTablet.vue` 为左侧 64px `TabletNavRail` 包裹 `.tablet-shell-rail` 并提供 `#reading-sky-rail` 锚点，验证单测与桌面折叠导航栏结构一致
- [x] 1.3 更新 `src/components/novel/reading-sky.ts` 与 `src/components/novel/ReadingSky.vue`：导出 `READING_FEATURE_MIN_WIDTH`，让平板左侧星空传送到 `#reading-sky-rail`（缺省兜底向右渐隐），平板工作台与窄阅读留白切为静谧星点薄雾，并修复 `.sky-workspace` 上下渐隐复合遮罩；验证 `reading-sky.test.ts` 全部通过

## 2. 手机端视口固定静谧动态背景与设置预览

- [x] 2.1 在 `src/__tests__/reading-sky.test.ts`、`src/__tests__/main-layout-route-outlet.test.ts` 与 `src/__tests__/desk-pet-setting.test.ts` 中新增/更新测试（先确认失败）：覆盖手机布局挂载单画布静谧背景（不挂 `.sky-left` 与 `.moonlit-figure`）、响应 `window` 滚动视差且忽略弹窗滚动、以及手机端通用设置展示两张风格预览卡片
- [x] 2.2 更新 `src/layouts/MainLayout.vue`、`src/layouts/main-layout/MainLayoutMobile.vue`、`src/components/novel/ReadingBackground.vue`、`src/components/novel/ReadingSky.vue` 与 `src/components/settings/ReadingBackgroundSection.vue`：接入手机端视口固定单画布动态背景、左右边缘柔雾、`window` 滚动视差与手机设置页预览卡片；验证相关单元测试全部转绿
- [x] 2.3 同步更新三语设置提示文案（`src/i18n/{zh-CN,zh-TW,en-US}/settings.ts`）与三语帮助文档（`public/help/{zh-CN,zh-TW,en-US}/settings-guide.md`），验证 `bun run check:i18n` 通过

## 3. 核验与浏览器目视检查

- [x] 3.1 运行 `openspec validate refine-tablet-dynamic-background --strict --no-interactive`、`bun run lint`、`bun run type-check`、`bun run quality-check` 与受影响单元测试，确认全部零错误通过
- [x] 3.2 在浏览器中核验平板横屏/竖屏（首页、书库、阅读页开合目录、设置）与手机端（首页、书库、阅读页、设置）的动态背景视觉表现与交互
