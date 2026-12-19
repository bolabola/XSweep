# XSweep Session Handoff

**Last Updated:** 2026-12-19  
**Latest Release Commit:** `62eae9b` (`manifest.json` bumped to `1.2.2` by CI in `68a92e2`)

---

## 1. Completed Work & Architecture Decisions

### Unified Floating Panel & Entry Points (`background.js`, `content.js`)
- Replaced the single-purpose popup with a unified `#xcleaner-root` floating panel featuring **`Unfollow` | `Settings`** tabs (removed all `token_garden` references across code, docs, and store assets).
- Wired `chrome.action.onClicked` in [`background.js`](./background.js) without adding any new `manifest.json` permissions:
  - On X tabs: toggles `#xcleaner-root` (defaults to `Unfollow` on the user's own profile page and `Settings` on other X pages).
  - On non-X tabs: opens `https://x.com/home`.
- Hardened `isOwnProfilePage()` and `ensureAnchor()` with `isProfileMainPage()` and `[role="tablist"]` exclusion so the profile `XSweep` pill only renders next to `Following / Followers` on the user's own main profile page — never inside the `/following`, `/followers`, or `/verified_followers` tab bar.

### Customizable Home Timeline Hover Actions & Settings (`content.js`)
- Persisted under `chrome.storage.local` key `xsw_ui_settings_v1` with instant live updates (no page reload) and cross-tab sync via `chrome.storage.onChanged`:
  - `actionPosition`: `"below-avatar"` (default) | `"inline-header"`
  - `avatarLayout`: `"row"` (1 Row, default) | `"column"` (2 Rows)
  - Feature toggles (all default `true`): `showBlockButton`, `showListButton`, `showViewCounts`, `showMutualBadge`
- **Below-avatar layout**: Injects `.xsw-avatar-actions` in flex flow inside the left avatar column right after `[data-post-avatar="true"]` (new `x-web`) or `[data-testid="Tweet-User-Avatar"]` (legacy X). Collapsed (`max-height: 0`) at rest and expands on hover / `:focus-within` / active popover, pushing vertical thread lines (`flex-1`) downward without overlap.
- **Timeline View Counts alignment fix**: Locked `.xsw-views-wrap` to `height: 20px; max-height: 20px; align-self: center; overflow: visible` and `.xsw-views-btn` to `height: 36px; margin: -8px 0`, preventing `[role="group"]` from expanding to `36px` and misaligning the Grok icon vertically.

### Mutual Follow `⇄` Badge (`views-interceptor.js`, `content.js`)
- Extended [`views-interceptor.js`](./views-interceptor.js) (MAIN world) to passively extract user `following` / `followed_by` flags from GraphQL (`relationship_perspectives`, `legacy`), REST, SSR Flight rows, and React Fibers, broadcasting `XSWEEP_RELATIONS_DATA` with zero extra API requests.
- Renders an always-visible `18×18` emerald green `⇄` badge (`.xsw-mutual-badge`) next to the author's display name / verified badge on tweets, with horizontal-container detection (`resolveHorizontalTarget`).

### Strict `/home` Scope (`content.js`)
- Enforced `isHomeTimelinePage()` (`pathname === "/home"`): tweet hover buttons (Block / Lists), Mutual Follow badge, and Timeline View Counts render **only** on `https://x.com/home` (and `https://twitter.com/home`).
- Navigating away from `/home` triggers `clearHomeTimelineInjections()`, removing all injected tweet UI and closing any open Lists popover to avoid layout conflicts on post detail, profile, or follower/following pages.

### Bilingual Docs & Store Assets
- Updated English + 简体中文 copy in [`README.md`](./README.md), [`STORE_LISTING.md`](./STORE_LISTING.md), and [`manifest.json`](./manifest.json).
- Regenerated and visually verified all 7 Chrome Web Store PNG assets in [`store-assets/`](./store-assets/):
  - 5 screenshots (1280×800): `preview-1-unfollow.png`, `preview-2-lists.png`, `preview-3-block.png`, `preview-4-themes.png`, `preview-5-views.png`
  - 2 promo tiles: `promo-small-440x280.png` (440×280), `promo-marquee-1400x560.png` (1400×560)

---

## 2. Pending Manual Actions
- **Chrome Web Store Developer Dashboard**: Open `Store listing` (商品详情) for **XSweep**, paste the updated English / 简体中文 descriptions from [`STORE_LISTING.md`](./STORE_LISTING.md), upload the 5 refreshed screenshots and 2 promo tiles from `store-assets/`, then save and submit for review.
