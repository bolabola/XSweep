# XSweep

[English](#english) · [简体中文](#简体中文)

---

<a id="english"></a>

## English

**XSweep** is a fast, native-feeling, and 100% local Chrome extension for **X (Twitter)**. Built for the modern X web interface in both Light and Dark modes, it restores Home timeline post view counts, highlights mutual follows at a glance, cleans up your following list safely, organizes accounts into X Lists in one click, and blocks timeline noise with instant undo — all controllable from a unified **Unfollow / Settings** panel.

### Features

#### 1. Home Timeline View Counts & Mutual Follow Badge
- **Views Right Next to Like**: Restores post view counts directly beside the Like button on your **Home timeline (`x.com/home`)** — cleanly aligned with every native action button including Grok.
- **Mutual Follow `⇄` Badge**: Always-visible emerald green `⇄` badge next to mutuals' display names so you recognize friends at a glance while scrolling.
- **Zero Extra Requests & Layout-Safe Scope**: Passively reads view counts and follow relationships already delivered in your active X feed (native compact formatting like `15.2K` / `203.9K` / `1.5万` + exact hover tooltip), and renders strictly on `x.com/home` so detail pages, profiles, and follower lists stay untouched.

#### 2. Smart Batch Unfollow
- **Precision Filters**: Filter your following list by **inactive days** (`0` / `7d` / `30d` / `90d` / custom) and **follower count** (`0` / `<1k` / `<5k` / custom).
- **Safe Protection**: Toggle **Protect Follow-back** to keep mutuals safe, and maintain a custom **Protected accounts** whitelist (`@user1, @user2`).
- **Rate-Limit Friendly Speeds**: Choose between **Slow**, **Normal**, and **Fast** pacing with randomized delays, and click **Stop** at any time.
- **Live Preview & Quick Undo**: Inspect matched accounts with follower/following counts, mutual badges, and inactivity stats before acting. Unfollow individually or click **Follow** to undo right in the list.

#### 3. Instant Timeline Block + 5s Undo
- **Customizable Hover-Reveal Icons**: Hover any tweet to reveal clean **Block** and **Lists** buttons directly **below the avatar** (default, **1 Row** or **2 Rows**) or at the **end of the header row**.
- **Thread-Safe Layout**: When placed below the avatar on thread posts, icons smoothly push the vertical thread line downward with zero overlap, and automatically skip promoted ads and your own account.
- **5-Second Stacking Undo Toasts**: Blocked tweets smoothly collapse out of view while floating toasts give you 5 seconds to click **Undo** and restore the tweet in place.

#### 4. One-Click X Lists Manager
- **Multi-Select Lists Popover**: Hover any Home timeline tweet and click the Lists icon to add or remove that account across multiple owned X Lists at once — zero page reloads.
- **Instant Sync**: Shows public/private list badges, live member counts, and one-click refresh.

#### 5. Unified Panel, Live Settings & 100% Local Privacy
- **One Panel, Two Tabs**: Click the **XSweep** icon in Chrome's toolbar on any X page to toggle the unified **Unfollow / Settings** panel (or click the **XSweep** button next to Following on your own profile to jump straight to Unfollow).
- **Real-Time Customization**: Switch icon placement (**Below avatar** vs. **Header row**), below-avatar layout (**1 Row** vs. **2 Rows**), and feature toggles (**Quick Block**, **Quick Lists**, **Timeline View Counts**, **Mutual Follow Badge**) live without refreshing — automatically synced across all open X tabs.
- **Native Light & Dark Themes**: Seamlessly matches X's Light, Dim, and Dark modes.
- **Privacy-First**: Zero external servers, zero analytics, zero tracking. Everything runs 100% locally using your active X browser session.

### Installation (Developer Mode)

1. Clone or download this repository.
2. Open Chrome and navigate to `chrome://extensions/`.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the folder containing `manifest.json`.

### Usage

- **Settings & Customization**: Click the **XSweep** extension icon in Chrome's toolbar on any X page to open the panel, switch to **Settings**, and adjust icon position, layout, or feature toggles live.
- **Batch Unfollow**: Click **XSweep** next to your Following count on your profile page (or switch to the **Unfollow** tab from anywhere on X), click **Load Following**, set filters, **Preview**, and run **Unfollow All**.
- **Quick Block & Lists**: Hover any tweet to reveal the Block and Lists icons below the avatar (or at the end of the header row).

---

<a id="简体中文"></a>

## 简体中文

**XSweep** 是一款专为新版 **X（Twitter）** 打造的极简、原生、100% 纯本地 Chrome 扩展。它自动适配 X 的浅色与深色模式，集成了**首页时间线恢复浏览数、互关状态徽标、智能批量取关、一键 X Lists 分类、时间线秒拉黑与撤销**，并通过统一的 **Unfollow / Settings** 双标签面板支持实时个性化设置。

### 核心功能

#### 1. 首页时间线浏览数 & 互关状态徽标
- **点赞旁恢复浏览数**：在 **首页信息流（`x.com/home`）** 自动在点赞按钮旁恢复显示帖子浏览数，与 Grok、书签、分享等原生图标严格齐平。
- **昵称旁互关 `⇄` 徽标**：互关账号的昵称 / 认证徽章右侧常驻显示柔和翡翠绿 `⇄` 双向箭头图标，刷流一眼认出熟人。
- **零额外请求 · 严格限定首页**：被动读取当前 X 信息流已有数据（原生缩写格式如 `1.5万` / `15.2K` / `203.9K` + 悬停精确数字），且所有推文按钮与状态仅在 `x.com/home` 渲染，切换至帖子详情页、他人主页或关注/粉丝列表时自动清理，杜绝排版错位。

#### 2. 智能批量取关
- **多维精准筛选**：支持按**未活跃天数**（`0` / `7d` / `30d` / `90d` / 自定义）与**粉丝数上限**（`0` / `<1k` / `<5k` / 自定义）快速筛查。
- **双重防误伤保护**：一键开启**保护互关（Protect Follow-back）**，并支持自定义**白名单账号**（`@user1, @user2`）。
- **可控速率与随时暂停**：提供 **Slow / Normal / Fast** 三档随机延迟速率，批量执行中可随时一键 **Stop**。
- **实时预览与原地撤销**：执行前可预览匹配账号的粉丝/关注数、互关标识与未活跃天数；支持单独取关，已取关账号可直接点 **Follow** 撤销。

#### 3. 时间线一键拉黑 + 5 秒撤销
- **可定制悬浮操作图标**：悬停推文时在**头像下方**（默认，支持 **1 行并排** 或 **2 行竖排**）或**昵称行末尾**浮现极简的**拉黑**与 **Lists** 图标。
- **对话串竖线防重叠**：在包含回复竖线的推文中，头像下方图标展开时会顺滑把竖线往下挤压、绝不重叠，同时自动跳过广告推文和本人账号。
- **5 秒堆叠撤销提示**：点击拉黑后推文平滑折叠，底部弹出独立计时的 5 秒 **Undo** 提示条，误点可一键解除拉黑并原地恢复推文。

#### 4. 一键 X Lists 列表管理
- **多选浮层即点即改**：在首页时间线悬停推文并点击 Lists 图标，即可在原生风格浮层中同时勾选/取消勾选多个自建列表，无需跳转页面。
- **实时同步**：清晰展示公开/私密锁标识、实时成员数量，并支持一键刷新。

#### 5. 统一双标签面板 · 实时设置 · 100% 本地隐私
- **双入口统一体验**：在任意 X 页面点击浏览器插件栏的 **XSweep** 图标即可开关统一的 **Unfollow / Settings** 面板；在个人主页点击 `Following` 旁的 **XSweep** 按钮则直达 Unfollow 标签页。
- **所见即所得实时生效**：在 **Settings** 中随时切换图标位置（头像下方 / 昵称行末尾）、头像下方排列（1 行 / 2 行）以及 **Quick Block / Quick Lists / Timeline View Counts / Mutual Follow Badge** 四项独立开关，无需刷新页面即刻生效，并跨标签页自动同步。
- **原生浅色 / 深色主题**：自动跟随 X 的 Light / Dim / Dark 主题。
- **隐私优先**：零外部服务器、零埋点、零数据上传，所有操作仅在本地通过你当前的 X 浏览器会话完成。

### 安装方式（开发者模式）

1. 克隆或下载本仓库。
2. 在 Chrome 地址栏打开 `chrome://extensions/`。
3. 开启右上角的 **开发者模式（Developer mode）**。
4. 点击 **加载已解压的扩展程序（Load unpacked）**，选择包含 `manifest.json` 的目录即可。

### 使用方法

- **打开设置**：在任意 X 页面点击 Chrome 工具栏中的 **XSweep** 图标，切换到 **Settings** 标签即可实时调整图标位置、排列方式与各功能开关。
- **批量清理关注**：在自己主页点击关注数旁的 **XSweep** 按钮（或在任意 X 页面点插件栏图标后切到 **Unfollow**），点击 **Load Following** 加载关注列表，配置筛选条件后点击 **Preview** 预览并执行 **Unfollow All**。
- **快捷拉黑与加列表**：鼠标悬停任意推文，即可在头像下方（或昵称行末尾）直接点击拉黑或管理 Lists。

---

## License

MIT License. See [LICENSE](./LICENSE).
