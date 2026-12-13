# tablet-component-variants Specification (Delta)

## MODIFIED Requirements

### Requirement: 平板不重复 Mobile 底部抽屉

所有现有 `Mobile*Sheet` / `MobileBottomSheet` 组件 MUST NOT 在平板壳层中挂载或渲染；平板使用 `AppRightPanel` + `AdaptiveDialog` 提供等价交互。`AdaptiveDialog`（由 `useAdaptiveDialog` 驱动）在平板端 MUST 默认继承调用方声明的 `desktopWidth`（上限 `92vw`）与可选 `desktopHeight`（未设置时自适应内容高度而非强行撑满，上限 `92vh`），并继续支持显式传入 `tabletWidth` / `tabletHeight` 覆盖默认尺寸（上限 `96vw` / `96vh`）。

#### Scenario: AdaptiveDialog 设备分派

- **WHEN** 任意页面通过 `AdaptiveDialog` 打开对话框并且 `useDeviceVariant() === 'tablet'`
- **THEN** `AdaptiveDialog` MUST 走桌面风格 `Dialog` 分支，而非 `MobileBottomSheet` 分支（与现有实现一致，不得在本次变更中改为 sheet 分支）

#### Scenario: 平板端未显式设置平板尺寸的紧凑弹窗自适应内容高度

- **GIVEN** 任意页面的 `AdaptiveDialog` 仅配置了 `desktopWidth="25rem"`（或 `desktopWidth="40rem"`），未配置 `desktopHeight`、`tabletWidth` 或 `tabletHeight`
- **WHEN** 当前设备处于平板布局（`deviceType === 'tablet'`）
- **THEN** 对话框样式 MUST 继承 `width: 25rem`（上限 `maxWidth: 92vw`），且 MUST NOT 强制设置固定 `height`（高度由内容自适应，并受 `maxHeight: 92vh` 约束）

#### Scenario: 平板端带固定桌面高度的弹窗继承高度并受视口上限保护

- **GIVEN** 任意页面的 `AdaptiveDialog` 配置了 `desktopWidth="900px"` 与 `desktopHeight="90vh"`，未配置 `tabletWidth` 或 `tabletHeight`
- **WHEN** 当前设备处于平板布局（`deviceType === 'tablet'`）
- **THEN** 对话框样式 MUST 继承 `width: 900px`（`maxWidth: 92vw`）与 `height: 90vh`（`maxHeight: 92vh`）

#### Scenario: 平板端支持显式覆盖宽高

- **GIVEN** 某 `AdaptiveDialog` 显式配置了 `tabletWidth` 或 `tabletHeight`（例如 `tabletHeight="auto"` 覆盖 `desktopHeight`）
- **WHEN** 当前设备处于平板布局（`deviceType === 'tablet'`）
- **THEN** 对话框样式 MUST 采用显式传入的 `tabletWidth` / `tabletHeight`，并受 `maxWidth: 96vw` / `maxHeight: 96vh` 约束

#### Scenario: 共享 Popover 组件直接复用

- **WHEN** 平板页面需要展示 Popover（如 `ChapterSettingsPopover` / `ChatSessionListPopover` / `CharacterPopover` / `TermPopover`）
- **THEN** 平板 MUST 直接复用现有组件，MUST NOT 创建 `*Tablet.vue` 副本
