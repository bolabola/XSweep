# XSweep

**XSweep** is a fast, native-feeling, and privacy-first Chrome extension for **X (Twitter)**. Built to match X's modern monochrome UI in both Light and Dark modes, it lets you clean up your following list, organize accounts into X Lists in one click, and block timeline noise with instant undo — all 100% locally in your browser.

## Features

### 1. Smart Batch Unfollow
- **Precision Filters**: Filter your following list by **inactive days** (0 / 7d / 30d / 90d / custom) and **follower count** (0 / <1k / <5k / custom).
- **Safe Protection**: Toggle **Protect Follow-back** to keep mutuals safe, and maintain a custom **Protected accounts** whitelist (`@user1, @user2`).
- **Rate-Limit Friendly Speeds**: Choose between **Slow**, **Normal**, and **Fast** pacing with randomized delays.
- **Live Preview & Quick Undo**: Preview matched accounts with follower/following counts, mutual badges, and inactivity stats before acting. Click any avatar to inspect their profile, unfollow individually, or click **Follow** to undo right in the list.
- **One-Click Stop**: Halt any batch run immediately at any time.

### 2. One-Click X Lists Manager
- **Multi-Select Lists Popover**: Hover any tweet, user cell, or profile header and click the Lists icon to add or remove that account across multiple owned X Lists at once — no page navigation required.
- **Instant Sync**: Shows public/private list badges, live member counts, and one-click refresh.

### 3. Instant Timeline Block + Undo
- **Hover-Reveal Block Button**: A subtle block button appears next to tweet authors only when you hover, keeping your timeline clutter-free (automatically skips promoted ads and your own account).
- **5-Second Stacking Undo Toasts**: Blocked tweets smoothly collapse out of view while a floating monochrome toast gives you 5 seconds to click **Undo**, unblocking the user and restoring the tweet in place.

### 4. Restore Timeline View Counts
- **Views Right Next to Like**: Automatically restores post view counts directly beside the Like button on Home, Profile, Search, List, and Reply feeds after X's redesign — no need to click into each post.
- **Zero Extra Requests**: Passively reads view counts already delivered in your active X feed with native compact formatting (e.g., `1.5万` / `15.2K`) and exact full-count hover tooltips.

### 5. Built for the New X UI & 100% Private
- **Native X Design**: Automatically adapts to X's Light and Dark themes (`data-theme` + live CSS tokens) with high-contrast monochrome pills, hairline borders, and squircle cards.
- **Privacy-First**: Zero external servers, zero analytics, zero tracking. Everything runs locally using your active X browser session.

## Installation (Developer Mode)

1. Clone or download this repository.
2. Open Chrome and go to `chrome://extensions/`.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the folder containing `manifest.json`.

## Usage

### Batch Unfollow
1. Log in to [x.com](https://x.com) and open your own profile page (`https://x.com/<your_handle>`).
2. Click the **XSweep** button next to your Following count.
3. Click **Load Following**, configure your filters and protection rules, and click **Preview** to review candidates.
4. Click **Unfollow All** (or unfollow accounts one by one) and click **Stop** anytime.

### Quick Lists & Timeline Block
1. Browse your Home timeline, search results, or any user profile.
2. Hover a tweet to reveal the **Block** and **Lists** icons next to the author's handle.
3. Click **Lists** to toggle list memberships in a floating popover, or click **Block** to hide the user immediately with a 5-second **Undo** toast.

## License

MIT License. See [LICENSE](./LICENSE).
