# Design

## Context

See `proposal.md` for motivation.
- Desktop (`MainLayoutDesktop.vue`) mounts `<div id="reading-sky-rail" aria-hidden="true" />` behind `AppSideMenu`, while Tablet (`MainLayoutTablet.vue`) lacked that anchor and disabled the left-sky Teleport.
- On reading pages, `BookDetailsTablet.vue` adds `--tablet-paragraph-actions: 3rem` (48px), causing `--margin-width` to floor at `68px` (20px container padding + 48px action space) even with 0px outer margin, exceeding the previous `52px` hide threshold.
- On Mobile (`MainLayoutMobile.vue`), `<main>` has `overflow: visible` and uses document (`window`) scrolling rather than a fixed-height scroll container; previously `MainLayout.vue` skipped mounting `ReadingBackground` on mobile (`variant === 'mobile'`) and `ReadingBackgroundSection.vue` hid style previews on mobile.

## Goals / Non-Goals

**Goals:**
- Unify left-side sky placement between desktop and tablet by rendering `.sky-left` inside `MainLayoutTablet`'s 64px `TabletNavRail` wrapper (`#reading-sky-rail`), with a horizontal fade fallback if ever rendered outside a rail.
- Switch tablet non-reader workspace pages (`tablet && workspace && !preview`) to quiet starlight + drifting mist (no large `MoonlitFigure`, crescent, orbits, or heavy radial spotlight).
- Hide reading-page figure, crescent, orbits, and left-extending glow whenever the measured right margin width is narrower than `READING_FEATURE_MIN_WIDTH` (`104px`), smoothly restoring them once space opens up.
- Restore vertical top/bottom mask fade on `.sky-workspace` using `mask-composite: intersect`.
- Enable calm, full-viewport-fixed, single-canvas dynamic background on Mobile (`variant === 'mobile'`) positioned between `MobileSysBar` and `MobileTabBar`, reacting to `window` scroll parallax, plus style preview cards in mobile Settings and synchronized three-language i18n/help docs.

**Non-Goals:**
- Changing `AppSettings` schema, sync protocol, or adding new Pinia stores / tablet-or-mobile-specific background settings.
- Showing large `MoonlitFigure` or centered crescent/orbits over narrow mobile screens or tablet workspace cards.

## Decisions

1. **Mount `#reading-sky-rail` in `MainLayoutTablet.vue` and detect rail presence cleanly**:
   - Wrap `<TabletNavRail />` in `.tablet-shell-rail` (`position: relative; isolation: isolate; flex-shrink: 0; height: 100%; display: flex;`) with `<div id="reading-sky-rail" aria-hidden="true" />` behind it, matching `MainLayoutDesktop.vue` with zero extra state.
   - In `ReadingSky.vue`, omit `.sky-left` entirely on `mobile` (`v-if="!preview && !mobile"`) and enable `<Teleport to="#reading-sky-rail" defer>` whenever `#reading-sky-rail` exists in `document` (both desktop and tablet). When rendered outside a rail (`.sky-left:not(.sky-rail)`), apply an intersected right-fade mask as a safe fallback.

2. **Quiet scene (`'stars'`) for tablet workspace, narrow reading margins, and mobile**:
   - Export `READING_FEATURE_MIN_WIDTH = 104` from `src/components/novel/reading-sky.ts`.
   - `104px` cleanly separates cramped tablet margins (`68px` portrait / landscape sidebar-open, `72px`–`80px` 1024/1280 cramped) from comfortable margins (`115px` at 1366px sidebar-open, `158px` at 1180px sidebar-closed, `116px` narrow desktop).
   - Track `narrowReading` reactively from `right.value.clientWidth` (`width > 0 && width < READING_FEATURE_MIN_WIDTH`) inside `paint()` / `ResizeObserver`, paired with CSS `@container (width < 104px)` hiding `.moonlit-figure` immediately on first paint. Because `canvas.clientWidth` always equals `--margin-width` regardless of `.sky-reading` padding-left, toggling `.sky-reading` ↔ `.sky-quiet` cannot oscillate.
   - Unified `scene` resolution:
     - `preview` -> `preferences.style` (full preview across desktop, tablet, and mobile settings)
     - `mobile` -> `'stars'`
     - `tablet && workspace` -> `'stars'`
     - `!workspace && narrowReading` -> `'stars'`
     - `panelOpen && preferences.style === 'moonlit'` -> `'stars'`
     - otherwise -> `preferences.style`

3. **Mobile viewport-fixed single-canvas architecture (`MainLayoutMobile.vue` + `ReadingSky.vue`)**:
   - Give `MainLayoutMobile.vue`'s `<main>` `position: relative; isolation: isolate;`. `isolation: isolate` establishes a stacking context without creating a `position: fixed` containing block, so `.sky-mobile` (`position: fixed; top: var(--mobile-sysbar-height, 37px); bottom: var(--mobile-tabbar-height, 77px); inset-inline: 0; width: auto; z-index: -1;`) stays locked to the viewport between the top system bar and bottom tab bar, paints above `<main>`'s `bg-night-900/60` and below all page content, and keeps canvas height bounded to viewport height even on very long chapters.
   - Because `mist.webp` concentrates cloud wisps along its left and right edges (transparent/black center), `.sky-mobile > .sky-mist::before` uses `right center / auto 92%` and `::after` uses `left center / auto 92%` at gentle opacity (`0.45` / `0.32`), framing the phone edges softly while keeping center reading contrast crisp.
   - On `mobile`, `ReadingSky.vue` attaches a passive `window` scroll listener in addition to `main`'s capture listener (ignoring `aside, nav, [role="dialog"], textarea, [contenteditable], .book-sidebar, .cp-messages, .tcp-messages, .mbs-panel`) and reads `window.scrollY / (document.scrollingElement.scrollHeight - window.innerHeight)` when no inner main container is actively scrolled.

4. **Composite vertical + horizontal fade on `.sky-workspace`**:
   - Intersect `.sky-workspace`'s horizontal gradient with the vertical top/bottom fade gradient via `mask-composite: intersect` so desktop workspace mist also fades cleanly at top/bottom edges.

5. **Mobile Settings preview and tri-lingual docs**:
   - Remove `v-if="variant !== 'mobile'"` in `ReadingBackgroundSection.vue` so phone users see live previews of both styles, and update `src/i18n/{zh-CN,zh-TW,en-US}/settings.ts` and `public/help/{zh-CN,zh-TW,en-US}/settings-guide.md`.

## Risks / Trade-offs

- **Mobile GPU / battery overhead** → Rendering a single viewport-sized canvas (no `.sky-left`, no SVG `MoonlitFigure`, throttled at ~20fps `48ms` frame interval, paused when `document.hidden`, static under `prefers-reduced-motion`) keeps overhead minimal.
- **iOS/mobile dynamic viewport height (`100dvh`) resize** → `ResizeObserver` on the fixed canvas coalesces height changes cleanly into the next animation frame without layout thrashing.
- **Overlay panels (bottom sheets, side menu) scrolling on mobile** → Those live outside `<main>` or inside `[role="dialog"]` / `aside`, so their internal scroll does not move `window.scrollY` or trigger background parallax.
