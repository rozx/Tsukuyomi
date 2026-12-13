# Proposal

## Why

平板模式下的动态背景在观感上存在三处明显瑕疵：左侧星空未放入 64px 图标导航栏且缺少向右渐隐遮罩，在首页、书库与阅读页正文旁留下一道竖直硬切边；阅读页展开目录或竖屏时外侧留白不足却仍渲染被压缩的月詠立绘、被裁切的环轨与叠入译文的光晕；非阅读工作台页（首页、书库、AI 模型、帮助、外部 Agent 等）缺乏右侧留白且卡片近乎透明，大幅立绘与较亮光晕直接骑在卡片边框或右栏文字背后，且云雾丢失上下边缘渐隐。同时，手机模式目前完全禁用动态背景且设置页隐藏风格预览，用户希望顺带补全手机端的低干扰动态壁纸体验。

## What Changes

- 平板壳层 `MainLayoutTablet` 在左侧 64px 图标导航栏容器内提供 `#reading-sky-rail` 锚点，让左侧星空与桌面端折叠导航栏一致落在导航栏底层；未落入导航栏时为左侧星空补齐向右渐隐兜底。
- 平板非阅读工作台页（首页、书库、设置、AI 模型、帮助、导入、外部 Agent 及书籍设定面板等）的右侧动态背景改为静谧星点与薄雾，隐藏大幅月詠立绘、配套新月/环轨与强光晕；桌面端工作台页与设置页风格预览保持不变。
- 提高阅读页右侧主插画（月詠与银蓝星轨的新月/环轨）的最小留白宽度门槛，当平板展开目录栏、处于竖屏或窗口过窄导致可用留白不足时收起立绘、新月、环轨与光晕，仅保留渐淡的星点与薄雾；仅在留白充足时完整呈现。
- 为 `.sky-workspace` 恢复与上下边缘渐隐的复合遮罩，消除顶部与底部云雾的生硬截断。
- 为手机模式（`MainLayoutMobile` + `MainLayout` + `ReadingSky`）新增全宽视口固定的静谧动态背景（无大幅月詠立绘与居中新月/环轨，单画布渲染轻柔星点与左右边缘错层薄雾，跟随文档滚动视差，支持开关、速度、透明度、后台暂停与减少动态效果），并在手机设置页同步展示风格预览卡片与三语说明文案。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `moonlit-reading-background`: 明确平板左侧星空归入左侧图标导航栏、平板非阅读工作台页右侧采用静谧星点薄雾、补强阅读页空间不足时一并收起立绘/新月/环轨与光晕的判定，并扩展至手机模式全站静谧星点与薄雾动态背景及设置页风格预览。

## Impact

- 布局与组件：`src/layouts/MainLayout.vue`、`src/layouts/main-layout/MainLayoutTablet.vue`、`src/layouts/main-layout/MainLayoutMobile.vue`、`src/components/novel/ReadingBackground.vue`、`src/components/novel/ReadingSky.vue`、`src/components/novel/reading-sky.ts`、`src/components/settings/ReadingBackgroundSection.vue`
- 文案与文档：`src/i18n/{zh-CN,zh-TW,en-US}/settings.ts`、`public/help/{zh-CN,zh-TW,en-US}/settings-guide.md`
- 测试：`src/__tests__/reading-sky.test.ts`、`src/__tests__/main-layout-route-outlet.test.ts`、`src/__tests__/desk-pet-setting.test.ts`
- 规格：`openspec/specs/moonlit-reading-background/spec.md`（归档时合并）
- 不改变 `AppSettings` 数据结构、跨设备同步协议以及桌面端既有呈现。
