const MY_ACCOUNT_KEY = "my_x_account";
console.info(`[XSweep] content.js ${chrome.runtime.getManifest?.().version || ""} loaded`);
const UNFOLLOW_KEY = "x_unfollow_settings_v4";
const UI_SETTINGS_KEY = "xsw_ui_settings_v1";

const UNFOLLOW_DEFAULTS = {
  unfollowAllSpeed: "slow",
  protectFollowBack: true,
  includeUnknownActivity: false,
  protectedAccounts: "",
  followerLimit: 5000,
  inactiveDays: 30
};

const UI_SETTINGS_DEFAULTS = {
  actionPosition: "below-avatar", // "below-avatar" | "inline-header"
  avatarLayout: "row",            // "row" | "column"
  showBlockButton: true,
  showListButton: true,
  showViewCounts: true,
  showMutualBadge: true
};

let uiSettings = { ...UI_SETTINGS_DEFAULTS };

const SPEED_DELAYS = {
  fast: [100, 200],
  normal: [1000, 2000],
  slow: [2000, 4000]
};

const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
const RESERVED_PATHS = new Set([
  "home", "explore", "messages", "notifications", "search", "compose", "settings", "i",
  "lists", "bookmarks", "communities", "jobs", "grok", "premium", "tos", "privacy",
  "login", "logout", "signup", "intent", "hashtag", "download", "about",
  "who_to_follow", "verified-choose"
]);

const runtimeState = {
  activeTab: "unfollow",
  running: false,
  stopRequested: false,
  confirmBatch: false,
  count: 0,
  target: 0,
  message: "Ready",
  myHandle: "",
  currentHandle: "",
  authToken: "",
  csrfToken: "",
  loadingUsers: false,
  loadingMore: false,
  previewLoading: false,
  previewOpen: false,
  unfollowUsers: [],
  filteredUsers: [],
  unfollowedSet: new Set(),
  busyHandles: new Set(),
  nextCursor: "-1",
  graphqlQueries: {}
};

const ui = {
  anchor: null,
  root: null
};

let renderSeq = 0;
let filterInputTimer = null;
let extensionInvalidated = false;
let refreshIntervalId = null;
let hasInjectedHomeUi = false;
let homeTimelineMounted = false;
let timelineScanRaf = 0;

function isContextInvalidatedError(err) {
  return /Extension context invalidated/i.test(String(err?.message || err || ""));
}

function handleExtensionInvalidated() {
  if (extensionInvalidated) return;
  extensionInvalidated = true;
  if (refreshIntervalId !== null) {
    clearInterval(refreshIntervalId);
    refreshIntervalId = null;
  }
  if (timelineScanRaf) {
    cancelAnimationFrame(timelineScanRaf);
    timelineScanRaf = 0;
  }
  try {
    timelineObserver?.disconnect();
  } catch {
    // Ignore
  }
  try {
    themeObserver?.disconnect();
  } catch {
    // Ignore
  }
}

function isExtensionValid() {
  if (extensionInvalidated) return false;
  try {
    if (!chrome?.runtime?.id) {
      handleExtensionInvalidated();
      return false;
    }
    return true;
  } catch {
    handleExtensionInvalidated();
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function interruptibleSleep(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (runtimeState.stopRequested) return;
    const remaining = end - Date.now();
    await sleep(Math.min(150, Math.max(0, remaining)));
  }
}

function rand(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function textOf(el) {
  return (el?.innerText || el?.textContent || "").trim();
}

function isValidHandle(h) {
  return typeof h === "string" && HANDLE_RE.test(h);
}

function sanitizeAvatarUrl(raw) {
  if (!raw || typeof raw !== "string") return "";
  try {
    const url = new URL(raw.trim());
    return url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

function normalizeNonNegativeInt(raw, fallback = 0) {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === "string" && raw.trim() === "") return 0;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.floor(num));
}

function extractHandleFromPath() {
  const parts = window.location.pathname.split("/").filter(Boolean);
  const candidate = String(parts[0] || "").trim();
  if (!isValidHandle(candidate) || RESERVED_PATHS.has(candidate.toLowerCase())) {
    return "";
  }
  return candidate.toLowerCase();
}

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

function parseProtectedAccounts(raw) {
  return new Set(
    String(raw || "")
      .split(/[\s,]+/)
      .map((item) => item.trim().replace(/^@+/, "").toLowerCase())
      .filter(Boolean)
  );
}

function daysSince(dateValue) {
  if (!dateValue) return null;
  const time = new Date(dateValue).getTime();
  if (!Number.isFinite(time)) return null;
  return Math.floor((Date.now() - time) / 86400000);
}

function formatCount(value) {
  return value == null ? "-" : Number(value).toLocaleString();
}

function formatDays(days) {
  if (days == null) return "Activity unknown";
  if (days <= 0) return "Active today";
  return `Inactive ${days}d`;
}

function getInactivePreset(value) {
  if (!value || value === 0) return "off";
  if (value === 7) return "7d";
  if (value === 30) return "30d";
  if (value === 90) return "90d";
  return "custom";
}

function getFollowerPreset(value) {
  if (!value || value === 0) return "off";
  if (value === 1000) return "lt1k";
  if (value === 5000) return "lt5k";
  return "custom";
}

function renderChoiceButton(group, value, label, current) {
  const selected = current === value ? " xur-choice-active" : "";
  return `<button class="xur-choice${selected}" data-choice-group="${escapeHtml(group)}" data-choice-value="${escapeHtml(value)}">${escapeHtml(label)}</button>`;
}

function normalizeUser(user) {
  const rawScreenName = String(user?.screen_name || "").trim().replace(/^@+/, "").toLowerCase();
  const screenName = isValidHandle(rawScreenName) ? rawScreenName : "";
  const lastStatusAt = user?.status?.created_at || null;
  return {
    id: String(user?.id_str || user?.id || screenName),
    name: String(user?.name || screenName),
    screen_name: screenName,
    description: String(user?.description || ""),
    followers_count: Number.isFinite(user?.followers_count) ? user.followers_count : Number(user?.followers_count || 0),
    friends_count: Number.isFinite(user?.friends_count) ? user.friends_count : Number(user?.friends_count || 0),
    profile_image_url_https: sanitizeAvatarUrl(user?.profile_image_url_https || user?.profile_image_url || ""),
    followed_by: Boolean(user?.followed_by),
    following: Boolean(user?.following),
    status_created_at: lastStatusAt,
    daysInactive: daysSince(lastStatusAt)
  };
}

async function getStorage(key, defaults) {
  if (!isExtensionValid()) return { ...defaults };
  try {
    const raw = await chrome.storage.local.get(key);
    return { ...defaults, ...(raw?.[key] || {}) };
  } catch (err) {
    if (isContextInvalidatedError(err)) handleExtensionInvalidated();
    return { ...defaults };
  }
}

async function setStorage(key, value) {
  if (!isExtensionValid()) return;
  try {
    await chrome.storage.local.set({ [key]: value });
  } catch (err) {
    if (isContextInvalidatedError(err)) handleExtensionInvalidated();
  }
}

function normalizeUiSettings(raw) {
  const merged = { ...UI_SETTINGS_DEFAULTS, ...(raw || {}) };
  return {
    actionPosition: merged.actionPosition === "inline-header" ? "inline-header" : "below-avatar",
    avatarLayout: merged.avatarLayout === "column" ? "column" : "row",
    showBlockButton: Boolean(merged.showBlockButton),
    showListButton: Boolean(merged.showListButton),
    showViewCounts: Boolean(merged.showViewCounts),
    showMutualBadge: Boolean(merged.showMutualBadge)
  };
}

async function loadUiSettings() {
  if (!isExtensionValid()) return uiSettings;
  try {
    const raw = await chrome.storage.local.get(UI_SETTINGS_KEY);
    uiSettings = normalizeUiSettings(raw?.[UI_SETTINGS_KEY]);
  } catch (err) {
    if (isContextInvalidatedError(err)) handleExtensionInvalidated();
  }
  return uiSettings;
}

function applyUiSettingsLive(prevSettings = null) {
  if (!uiSettings.showListButton) {
    closeListPopover();
  }
  if (!uiSettings.showMutualBadge) {
    document.querySelectorAll(".xsw-mutual-badge").forEach((el) => el.remove());
  }
  try {
    injectBlockButtons();
  } catch {
    // Ignore transient DOM errors
  }
  try {
    injectViewCounts();
    if (
      (uiSettings.showViewCounts && prevSettings && !prevSettings.showViewCounts) ||
      (uiSettings.showMutualBadge && prevSettings && !prevSettings.showMutualBadge)
    ) {
      requestViewsSnapshot();
    }
  } catch {
    // Ignore transient DOM errors
  }
}

async function updateUiSettings(patch) {
  const prev = { ...uiSettings };
  uiSettings = normalizeUiSettings({ ...uiSettings, ...patch });
  await setStorage(UI_SETTINGS_KEY, uiSettings);
  applyUiSettingsLive(prev);
  if (ui.root) {
    await renderPanel();
  }
}

function resetAccountScopedState() {
  listCache.ownedLists = null;
  listCache.fetchedAt = 0;
  mutualUsersCache.clear();
  runtimeState.unfollowUsers = [];
  runtimeState.filteredUsers = [];
  runtimeState.unfollowedSet.clear();
  runtimeState.busyHandles.clear();
  runtimeState.nextCursor = "-1";
  runtimeState.confirmBatch = false;
  runtimeState.count = 0;
  runtimeState.target = 0;
  runtimeState.previewOpen = false;
}

async function loadMyHandle() {
  if (!isExtensionValid()) return runtimeState.myHandle;
  try {
    const raw = await chrome.storage.local.get(MY_ACCOUNT_KEY);
    const account = raw?.[MY_ACCOUNT_KEY];
    const candidate = String(account?.x_handle || account?.screen_name || "").trim().replace(/^@+/, "").toLowerCase();
    runtimeState.myHandle = isValidHandle(candidate) ? candidate : "";
  } catch (err) {
    if (isContextInvalidatedError(err)) handleExtensionInvalidated();
  }
  return runtimeState.myHandle;
}

async function saveMyHandle(handle) {
  const value = String(handle || "").trim().replace(/^@+/, "").toLowerCase();
  if (!isValidHandle(value)) return;
  runtimeState.myHandle = value;
  if (!isExtensionValid()) return;
  try {
    await chrome.storage.local.set({
      [MY_ACCOUNT_KEY]: {
        x_handle: value,
        detected_at: new Date().toISOString()
      }
    });
  } catch (err) {
    if (isContextInvalidatedError(err)) handleExtensionInvalidated();
  }
}

function extractOwnHandleFromDom() {
  const profileLink = document.querySelector("a[data-testid='AppTabBar_Profile_Link'][href]");
  const href = String(profileLink?.getAttribute("href") || "");
  const match = href.match(/^\/([A-Za-z0-9_]{1,15})(?:$|[/?#])/);
  if (match && isValidHandle(match[1]) && !RESERVED_PATHS.has(match[1].toLowerCase())) {
    return match[1].toLowerCase();
  }

  if (
    document.querySelector("[data-testid='editProfileButton']") ||
    document.querySelector("main a[href='/settings/profile']")
  ) {
    const pathHandle = extractHandleFromPath();
    if (pathHandle) return pathHandle;
  }

  const mainButtons = document.querySelectorAll("main a, main button");
  for (const el of mainButtons) {
    const t = textOf(el).toLowerCase();
    if (t === "edit profile" || t === "编辑个人资料") {
      const pathHandle = extractHandleFromPath();
      if (pathHandle) return pathHandle;
    }
  }

  const accountLinks = Array.from(document.querySelectorAll("nav a[href], header a[href]"));
  for (const link of accountLinks) {
    const url = String(link.getAttribute("href") || "");
    const label = `${textOf(link)} ${String(link.getAttribute("aria-label") || "")}`.toLowerCase();
    if (!label.includes("profile") && !label.includes("个人资料")) continue;
    const found = url.match(/^\/([A-Za-z0-9_]{1,15})(?:$|[/?#])/);
    if (found && isValidHandle(found[1]) && !RESERVED_PATHS.has(found[1].toLowerCase())) {
      return found[1].toLowerCase();
    }
  }
  return "";
}

async function ensureMyHandle() {
  const domHandle = extractOwnHandleFromDom();
  if (domHandle && isValidHandle(domHandle)) {
    if (runtimeState.myHandle && runtimeState.myHandle !== domHandle) {
      resetAccountScopedState();
      await saveMyHandle(domHandle);
      scheduleTimelineScan();
    } else if (!runtimeState.myHandle) {
      const prevStored = await loadMyHandle();
      if (prevStored && prevStored !== domHandle) {
        resetAccountScopedState();
      }
      await saveMyHandle(domHandle);
    }
    return domHandle;
  }
  if (!runtimeState.myHandle) {
    await loadMyHandle();
  }
  return runtimeState.myHandle;
}

function getCsrfTokenFromCookie() {
  try {
    const match = String(document.cookie || "").match(/(?:^|;\s*)ct0=([^;]+)/);
    return match ? decodeURIComponent(match[1]).trim() : "";
  } catch {
    return "";
  }
}

async function requestAuthHeaders(forceRefresh = false) {
  const cookieCsrf = getCsrfTokenFromCookie();
  if (cookieCsrf) {
    runtimeState.csrfToken = cookieCsrf;
  }

  if (!forceRefresh && runtimeState.authToken && runtimeState.csrfToken) {
    return true;
  }
  if (!isExtensionValid()) {
    return Boolean(runtimeState.authToken && runtimeState.csrfToken);
  }
  try {
    const response = await chrome.runtime.sendMessage({ requestingAuthHeaders: true });
    if (response?.authToken?.value) {
      runtimeState.authToken = response.authToken.value;
    }
    const freshCookieCsrf = getCsrfTokenFromCookie();
    runtimeState.csrfToken = freshCookieCsrf || response?.csrfToken?.value || runtimeState.csrfToken;
    if (response?.graphqlQueries) {
      runtimeState.graphqlQueries = { ...runtimeState.graphqlQueries, ...response.graphqlQueries };
    }
  } catch (err) {
    if (isContextInvalidatedError(err)) handleExtensionInvalidated();
  }
  return Boolean(runtimeState.authToken && runtimeState.csrfToken);
}

function apiHost() {
  return window.location.host.includes("twitter.com") ? "https://api.twitter.com" : "https://api.x.com";
}

async function apiRequest(method, path, params = {}, retried = false) {
  await requestAuthHeaders(retried);
  const csrf = getCsrfTokenFromCookie() || runtimeState.csrfToken;
  if (csrf) runtimeState.csrfToken = csrf;
  if (!runtimeState.authToken || !runtimeState.csrfToken) {
    throw new Error("Missing captured auth headers. Scroll X first so the extension can observe requests.");
  }

  let fetchUrl;
  const fetchOptions = {
    method,
    credentials: "include",
    headers: {
      authorization: runtimeState.authToken,
      "x-csrf-token": runtimeState.csrfToken,
      "x-twitter-active-user": "yes",
      "x-twitter-auth-type": "OAuth2Session"
    }
  };

  if (method === "POST") {
    const body = new URLSearchParams();
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== "") {
        body.set(key, String(value));
      }
    });
    fetchUrl = new URL(path, apiHost()).toString();
    fetchOptions.headers["content-type"] = "application/x-www-form-urlencoded; charset=UTF-8";
    fetchOptions.body = body.toString();
  } else {
    const url = new URL(path, apiHost());
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, String(value));
      }
    });
    fetchUrl = url.toString();
  }

  const response = await fetch(fetchUrl, fetchOptions);
  const json = await response.json().catch(() => null);
  if ((response.status === 401 || response.status === 403) && !retried) {
    const prevAuthToken = runtimeState.authToken;
    const prevCsrfToken = runtimeState.csrfToken;
    await requestAuthHeaders(true);
    const freshCookieCsrf = getCsrfTokenFromCookie();
    if (freshCookieCsrf) runtimeState.csrfToken = freshCookieCsrf;

    const authChanged =
      runtimeState.authToken !== prevAuthToken ||
      runtimeState.csrfToken !== prevCsrfToken;
    const isCsrfOrAuthError =
      response.status === 401 ||
      (Array.isArray(json?.errors) &&
        json.errors.some(
          (e) => Number(e?.code) === 353 || /csrf|authenticat/i.test(String(e?.message || ""))
        ));

    if (authChanged || isCsrfOrAuthError) {
      return apiRequest(method, path, params, true);
    }
  }
  if (!response.ok) {
    const message = json?.errors?.[0]?.message || `Request failed: ${response.status}`;
    const error = new Error(message);
    error.payload = json;
    error.status = response.status;
    throw error;
  }
  return json;
}

function apiGet(path, params = {}) {
  return apiRequest("GET", path, params, false);
}

function apiPost(path, params = {}) {
  return apiRequest("POST", path, params, false);
}

async function loadRelationshipPage(screenName, cursor = "-1") {
  const result = await apiGet("/1.1/friends/list.json", {
    screen_name: screenName,
    count: 200,
    cursor: String(cursor || "-1"),
    skip_status: false,
    include_user_entities: false
  });
  const users = Array.isArray(result?.users) ? result.users.map(normalizeUser) : [];
  for (const user of users) {
    if (user.screen_name) {
      setMutualStatus(user.screen_name, Boolean(user.following && user.followed_by));
    }
  }
  return {
    users,
    nextCursor: String(result?.next_cursor_str ?? result?.next_cursor ?? "0")
  };
}

async function loadFollowingPages(screenName, options = {}) {
  const maxPages = Math.max(1, Number(options.maxPages || 10));
  const dedupe = new Map();
  if (Array.isArray(options.existingUsers)) {
    for (const u of options.existingUsers) {
      if (u?.screen_name) dedupe.set(u.screen_name, u);
    }
  }
  let cursor = String(options.startCursor || "-1");
  let pagesLoaded = 0;

  while (pagesLoaded < maxPages) {
    const page = await loadRelationshipPage(screenName, cursor);
    pagesLoaded += 1;

    for (const user of page.users) {
      if (user?.screen_name) {
        dedupe.set(user.screen_name, user);
      }
    }

    runtimeState.message = `Loading page ${pagesLoaded} · ${dedupe.size} users loaded`;
    if (ui.root) await renderPanel();

    if (!page.nextCursor || page.nextCursor === "0" || page.nextCursor === cursor) {
      cursor = "0";
      break;
    }
    cursor = page.nextCursor;
  }

  return {
    users: [...dedupe.values()],
    nextCursor: cursor,
    pagesLoaded
  };
}

async function unfollowUser(screenName) {
  await apiPost("/1.1/friendships/destroy.json", { screen_name: screenName });
  if (setMutualStatus(screenName, false)) {
    scheduleTimelineScan();
  }
}

async function followUser(screenName) {
  await apiPost("/1.1/friendships/create.json", { screen_name: screenName });
}

async function blockUser(screenName) {
  await apiPost("/1.1/blocks/create.json", { screen_name: screenName });
}

async function unblockUser(screenName) {
  await apiPost("/1.1/blocks/destroy.json", { screen_name: screenName });
}

const listCache = {
  ownedLists: null,
  fetchedAt: 0
};

function normalizeList(list) {
  return {
    id: String(list?.id_str || list?.id || ""),
    name: String(list?.name || ""),
    mode: String(list?.mode || "public").toLowerCase(),
    member_count: Number(list?.member_count || 0)
  };
}

async function fetchOwnedLists(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && listCache.ownedLists && now - listCache.fetchedAt < 60000) {
    return listCache.ownedLists;
  }
  await ensureMyHandle();
  const dedupe = new Map();
  let cursor = "-1";
  const maxPages = 5;

  for (let page = 0; page < maxPages; page += 1) {
    const params = { count: 100, cursor };
    if (runtimeState.myHandle) {
      params.screen_name = runtimeState.myHandle;
    }
    const result = await apiGet("/1.1/lists/ownerships.json", params);
    const batch = Array.isArray(result?.lists) ? result.lists.map(normalizeList).filter((l) => l.id) : [];
    for (const list of batch) {
      dedupe.set(list.id, list);
    }
    const nextCursor = String(result?.next_cursor_str ?? result?.next_cursor ?? "0");
    if (!nextCursor || nextCursor === "0" || nextCursor === cursor) break;
    cursor = nextCursor;
  }

  const lists = [...dedupe.values()];
  listCache.ownedLists = lists;
  listCache.fetchedAt = Date.now();
  return lists;
}

async function fetchUserListMemberships(screenName) {
  const ids = new Set();
  let cursor = "-1";
  const maxPages = 5;

  for (let page = 0; page < maxPages; page += 1) {
    const result = await apiGet("/1.1/lists/memberships.json", {
      screen_name: screenName,
      filter_to_owned_lists: true,
      count: 100,
      cursor
    });
    const lists = Array.isArray(result?.lists) ? result.lists : [];
    for (const list of lists) {
      const id = String(list?.id_str || list?.id || "");
      if (id) ids.add(id);
    }
    const nextCursor = String(result?.next_cursor_str ?? result?.next_cursor ?? "0");
    if (!nextCursor || nextCursor === "0" || nextCursor === cursor) break;
    cursor = nextCursor;
  }
  return ids;
}

async function addUserToList(listId, screenName) {
  await apiPost("/1.1/lists/members/create.json", {
    list_id: listId,
    screen_name: screenName
  });
}

async function removeUserFromList(listId, screenName) {
  await apiPost("/1.1/lists/members/destroy.json", {
    list_id: listId,
    screen_name: screenName
  });
}

const PROFILE_SUBTABS = new Set(["with_replies", "highlights", "articles", "media", "likes"]);
const LIGHTBOX_PATH_RE = /^\/[^/]+\/status\/\d+\/(?:photo|video)(?:\/|$)/i;

function isHomeTimelinePage() {
  const path = String(window.location.pathname || "").replace(/\/+$/, "").toLowerCase();
  return path === "/home";
}

function shouldInjectHomeTimeline() {
  if (isHomeTimelinePage()) {
    homeTimelineMounted = true;
    return true;
  }
  if (homeTimelineMounted && LIGHTBOX_PATH_RE.test(window.location.pathname || "")) {
    if (document.querySelector('[role="dialog"]') || hasInjectedHomeUi) {
      return true;
    }
  }
  homeTimelineMounted = false;
  return false;
}

function isProfileMainPage() {
  const parts = window.location.pathname.split("/").filter(Boolean);
  if (!parts.length || !extractHandleFromPath()) return false;
  if (parts.length === 1) return true;
  if (parts.length === 2 && PROFILE_SUBTABS.has(parts[1].toLowerCase())) return true;
  return false;
}

function isOwnProfilePage() {
  const viewedHandle = extractHandleFromPath();
  runtimeState.currentHandle = viewedHandle;
  if (!viewedHandle || !isProfileMainPage()) return false;
  return Boolean(runtimeState.myHandle && runtimeState.myHandle === viewedHandle);
}

function getDelay(speed) {
  const bucket = SPEED_DELAYS[speed] || SPEED_DELAYS.slow;
  return rand(bucket[0], bucket[1]);
}

function filterUnfollowUsers(users, settings) {
  const protectedAccounts = parseProtectedAccounts(settings.protectedAccounts);
  const followerLimit = normalizeNonNegativeInt(settings.followerLimit, 0);
  const inactiveDays = normalizeNonNegativeInt(settings.inactiveDays, 0);
  const includeUnknownActivity = Boolean(settings.includeUnknownActivity);
  return users.filter((user) => {
    if (!user.screen_name) return false;
    if (protectedAccounts.has(user.screen_name)) return false;
    if (settings.protectFollowBack && user.followed_by) return false;
    if (followerLimit > 0 && user.followers_count >= followerLimit) return false;
    if (inactiveDays > 0) {
      if (user.daysInactive == null) {
        if (!includeUnknownActivity) return false;
      } else if (user.daysInactive <= inactiveDays) {
        return false;
      }
    }
    return true;
  });
}

// ─── Styles ──────────────────────────────────────────

function ensureStyles() {
  if (document.getElementById("xcleaner-style") || !document.head) return;
  const style = document.createElement("style");
  style.id = "xcleaner-style";
  style.textContent = `
    #xcleaner-anchor{display:inline-flex;align-items:center;margin-inline-start:12px}

    .xsw-theme-light{
      color-scheme:light;
      --xsw-font:var(--x-font-brand,"TwitterChirp"),-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
      --xsw-bg:var(--x-bg-modal,#ffffff);
      --xsw-bg-secondary:var(--x-bg-secondary,#f2f2f2);
      --xsw-bg-tertiary:var(--x-bg-tertiary,#ebebeb);
      --xsw-bg-input:var(--x-bg-inputs,rgba(0,0,0,.04));
      --xsw-fg:var(--x-fg-primary,#000000);
      --xsw-fg-inverted:var(--x-fg-inverted,#ffffff);
      --xsw-muted:var(--x-fg-secondary,#666666);
      --xsw-brand:var(--x-fg-brand,#1d9bf0);
      --xsw-btn-primary:#141414;
      --xsw-btn-primary-hover:rgba(20,20,20,.84);
      --xsw-border:var(--x-border-divider,rgba(0,0,0,.08));
      --xsw-btn-border:var(--x-border-normal,rgba(0,0,0,.15));
      --xsw-hover:var(--x-hover-subtle,rgba(0,0,0,.04));
      --xsw-icon-hover:var(--x-hover-subtle,rgba(0,0,0,.06));
      --xsw-badge-bg:var(--x-bg-secondary,#f2f2f2);
      --xsw-choice-active-bg:#ffffff;
      --xsw-check-border:var(--x-border-normal,rgba(0,0,0,.28));
      --xsw-switch-off:rgba(0,0,0,.2);
      --xsw-shadow:var(--x-shadow-lg,0 8px 24px rgba(0,0,0,.12),0 1px 2px rgba(0,0,0,.06));
      --xsw-shadow-popup:var(--x-shadow-popup,0 4px 20px rgba(0,0,0,.12));
      --xsw-shadow-sm:var(--x-shadow-sm,0 1px 2px rgba(0,0,0,.08))
    }
    .xsw-theme-dim{
      color-scheme:dark;
      --xsw-font:var(--x-font-brand,"TwitterChirp"),-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
      --xsw-bg:#15202b;
      --xsw-bg-secondary:#1e2732;
      --xsw-bg-tertiary:#273340;
      --xsw-bg-input:rgba(255,255,255,.06);
      --xsw-fg:#f7f9f9;
      --xsw-fg-inverted:#0f1419;
      --xsw-muted:#8b98a5;
      --xsw-brand:#1d9bf0;
      --xsw-btn-primary:#f7f9f9;
      --xsw-btn-primary-hover:rgba(247,249,249,.86);
      --xsw-border:rgba(255,255,255,.12);
      --xsw-btn-border:rgba(255,255,255,.22);
      --xsw-hover:rgba(255,255,255,.06);
      --xsw-icon-hover:rgba(247,249,249,.1);
      --xsw-badge-bg:#273340;
      --xsw-choice-active-bg:#38444d;
      --xsw-check-border:#8b98a5;
      --xsw-switch-off:rgba(255,255,255,.24);
      --xsw-shadow:0 8px 24px rgba(0,0,0,.45),0 0 0 1px rgba(255,255,255,.12);
      --xsw-shadow-popup:0 6px 20px rgba(0,0,0,.45);
      --xsw-shadow-sm:0 1px 2px rgba(0,0,0,.28)
    }
    .xsw-theme-dark{
      color-scheme:dark;
      --xsw-font:var(--x-font-brand,"TwitterChirp"),-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
      --xsw-bg:var(--x-bg-modal,#141414);
      --xsw-bg-secondary:var(--x-bg-tertiary,#262626);
      --xsw-bg-tertiary:#2e2e2e;
      --xsw-bg-input:var(--x-bg-inputs,rgba(255,255,255,.08));
      --xsw-fg:var(--x-fg-primary,#ffffff);
      --xsw-fg-inverted:var(--x-fg-inverted,#000000);
      --xsw-muted:var(--x-fg-secondary,#999999);
      --xsw-brand:var(--x-fg-brand,#1d9bf0);
      --xsw-btn-primary:#ffffff;
      --xsw-btn-primary-hover:rgba(255,255,255,.86);
      --xsw-border:var(--x-border-divider,rgba(255,255,255,.12));
      --xsw-btn-border:var(--x-border-normal,rgba(255,255,255,.18));
      --xsw-hover:var(--x-hover-subtle,rgba(255,255,255,.08));
      --xsw-icon-hover:var(--x-hover-subtle,rgba(255,255,255,.1));
      --xsw-badge-bg:var(--x-bg-tertiary,#262626);
      --xsw-choice-active-bg:#383838;
      --xsw-check-border:var(--x-border-normal,rgba(255,255,255,.32));
      --xsw-switch-off:rgba(255,255,255,.24);
      --xsw-shadow:var(--x-shadow-lg,0 10px 30px rgba(0,0,0,.65),0 0 0 .5px rgba(255,255,255,.16));
      --xsw-shadow-popup:var(--x-shadow-popup,0 8px 24px rgba(0,0,0,.6));
      --xsw-shadow-sm:0 1px 2px rgba(0,0,0,.35)
    }

    .xur-btn{border:none;border-radius:9999px;padding:0 16px;height:32px;font-weight:600;font-size:13px;line-height:1;cursor:pointer;white-space:nowrap;transition:background-color .15s,color .15s,border-color .15s,opacity .15s;font-family:var(--xsw-font,"TwitterChirp",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif);display:inline-flex;align-items:center;justify-content:center;gap:6px;box-sizing:border-box}
    .xur-btn:active:not(:disabled){opacity:.84}
    .xur-btn-main,#xcleaner-anchor .xur-btn-main{color:var(--xsw-fg-inverted,#fff);background:var(--xsw-btn-primary,#141414)}
    .xur-btn-main:hover:not(:disabled),#xcleaner-anchor .xur-btn-main:hover:not(:disabled){background:var(--xsw-btn-primary-hover,rgba(20,20,20,.84))}
    .xur-btn-soft{color:var(--xsw-fg,#000);background:transparent;border:1px solid var(--xsw-btn-border,rgba(0,0,0,.15))}
    .xur-btn-soft:hover:not(:disabled){color:#f4212e;background:rgba(244,33,46,.1);border-color:rgba(244,33,46,.32)}
    .xur-btn-danger{color:#fff;background:#f4212e;font-weight:600;font-size:14px;height:38px;padding:0 20px}
    .xur-btn-danger:hover:not(:disabled){background:#dc1e29}
    .xur-btn-stop{color:#000;background:#ffd400;font-weight:600;font-size:14px;height:38px;padding:0 20px}
    .xur-btn-stop:hover:not(:disabled){background:#f2c900}
    .xur-btn-follow{color:var(--xsw-fg-inverted,#fff);background:var(--xsw-btn-primary,#141414);border:none;border-radius:9999px;cursor:pointer;font-weight:600;font-size:13px;height:30px;padding:0 14px;font-family:var(--xsw-font);transition:background-color .15s,opacity .15s}
    .xur-btn-follow:hover:not(:disabled){background:var(--xsw-btn-primary-hover,rgba(20,20,20,.84))}
    .xur-user-unfollowed{opacity:.55}
    .xur-btn-close{color:var(--xsw-fg,#000);background:transparent;border:none;width:34px;height:34px;border-radius:9999px;padding:0;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:background-color .15s;flex-shrink:0}
    .xur-btn-close svg{width:18px;height:18px;fill:currentColor;pointer-events:none}
    .xur-btn-close:hover{background:var(--xsw-icon-hover,rgba(0,0,0,.06))}

    .xsw-block-btn,.xsw-list-btn{display:none;align-items:center;justify-content:center;width:20px;height:20px;border:none;border-radius:9999px;background:transparent;color:var(--x-fg-secondary,#666);cursor:pointer;padding:0;margin-inline-start:2px;flex-shrink:0;transition:background-color .15s,color .15s,scale .12s;vertical-align:middle}
    .xsw-block-btn svg,.xsw-list-btn svg{width:14px;height:14px;fill:currentColor;pointer-events:none}
    .xsw-block-btn:active,.xsw-list-btn:active{scale:.92}
    .xsw-block-btn:focus-visible,.xsw-list-btn:focus-visible{outline:2px solid var(--x-fg-brand,#1d9bf0);outline-offset:1px}
    .xsw-block-btn:hover{background:rgba(244,33,46,.12);color:#f4212e}
    .xsw-list-btn:hover,.xsw-list-btn.xsw-active{background:rgba(29,155,240,.12);color:var(--x-fg-brand,#1d9bf0)}

    .xsw-inline-actions{display:none;align-items:center;align-self:center;gap:2px;margin-inline-start:4px;vertical-align:middle;flex-shrink:0}
    .xsw-inline-actions .xsw-block-btn,.xsw-inline-actions .xsw-list-btn{display:inline-flex;margin-inline-start:0}
    :is([data-testid="tweet"],article):hover .xsw-inline-actions,.xsw-inline-actions:focus-within,.xsw-inline-actions:has(.xsw-active){display:inline-flex}

    .xsw-avatar-actions{display:flex;align-items:center;justify-content:center;width:max-content;flex-shrink:0;max-height:0;margin-top:0;opacity:0;overflow:hidden;pointer-events:none;transition:opacity .15s ease,max-height .15s ease,margin-top .15s ease}
    .xsw-avatar-actions.xsw-layout-row{flex-direction:row;gap:2px}
    .xsw-avatar-actions.xsw-layout-column{flex-direction:column;gap:2px}
    .xsw-avatar-actions .xsw-block-btn,.xsw-avatar-actions .xsw-list-btn{display:inline-flex;margin-inline-start:0}
    .xsw-avatar-actions.xsw-layout-row .xsw-block-btn,.xsw-avatar-actions.xsw-layout-row .xsw-list-btn{width:21px;height:21px}
    .xsw-avatar-actions.xsw-layout-row .xsw-block-btn svg,.xsw-avatar-actions.xsw-layout-row .xsw-list-btn svg{width:15px;height:15px}
    .xsw-avatar-actions.xsw-layout-column .xsw-block-btn,.xsw-avatar-actions.xsw-layout-column .xsw-list-btn,.xsw-avatar-actions .xsw-block-btn:only-child,.xsw-avatar-actions .xsw-list-btn:only-child{width:24px;height:24px}
    .xsw-avatar-actions.xsw-layout-column .xsw-block-btn svg,.xsw-avatar-actions.xsw-layout-column .xsw-list-btn svg,.xsw-avatar-actions .xsw-block-btn:only-child svg,.xsw-avatar-actions .xsw-list-btn:only-child svg{width:16px;height:16px}
    :is([data-testid="tweet"],article):hover .xsw-avatar-actions.xsw-layout-row,.xsw-avatar-actions.xsw-layout-row:focus-within,.xsw-avatar-actions.xsw-layout-row:has(.xsw-active){max-height:26px;margin-top:4px;opacity:1;pointer-events:auto}
    :is([data-testid="tweet"],article):hover .xsw-avatar-actions.xsw-layout-column,.xsw-avatar-actions.xsw-layout-column:focus-within,.xsw-avatar-actions.xsw-layout-column:has(.xsw-active){max-height:54px;margin-top:3px;opacity:1;pointer-events:auto}
    .xsw-avatar-actions:focus-within{overflow:visible}
    @media (hover:none){
      .xsw-avatar-actions.xsw-layout-row{max-height:26px;margin-top:4px;opacity:1;pointer-events:auto}
      .xsw-avatar-actions.xsw-layout-column{max-height:54px;margin-top:3px;opacity:1;pointer-events:auto}
    }
    @media (prefers-reduced-motion:reduce){.xsw-avatar-actions{transition:none}}

    .xsw-mutual-badge{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:9999px;background:rgba(0,186,124,.14);color:#00ba7c;flex-shrink:0;vertical-align:middle;margin-inline-start:4px;cursor:default}
    .xsw-mutual-badge svg{width:12px;height:12px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round;display:block;pointer-events:none}
    :has(> .xsw-mutual-badge[data-xsw-fix-row="1"]),:has(> .xsw-inline-actions[data-xsw-fix-row="1"]){display:flex!important;flex-direction:row!important;align-items:center!important;flex-wrap:nowrap!important}

    .xsw-views-wrap{display:flex;align-items:center;align-self:center;flex:1 1 0%;min-width:0;height:20px;max-height:20px;overflow:visible}
    .xsw-views-btn{display:inline-flex;align-items:center;height:36px;margin:-8px 0;padding:0 10px;border:none;border-radius:9999px;background:transparent;color:var(--x-fg-secondary,var(--xsw-muted,#71767b));font-family:var(--xsw-font,"TwitterChirp",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif);font-size:13px;line-height:16px;font-weight:400;cursor:pointer;white-space:nowrap;user-select:none;transition:color .15s,background-color .15s;box-sizing:border-box}
    .xsw-views-btn:hover{color:var(--x-fg-brand,#1d9bf0);background:rgba(29,155,240,.1)}
    .xsw-views-btn svg{width:18.75px;height:18.75px;fill:currentColor;flex-shrink:0;display:block}
    .xsw-views-count{padding-inline-start:4px;font-variant-numeric:tabular-nums;line-height:16px}

    .xsw-list-popover{
      position:fixed;z-index:2147483647;width:304px;max-height:384px;display:flex;flex-direction:column;
      border-radius:16px;background:var(--xsw-bg);color:var(--xsw-fg);
      border:.5px solid var(--xsw-btn-border);box-shadow:var(--xsw-shadow-popup);
      font-family:var(--xsw-font);overflow:hidden
    }
    .xsw-list-pop-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 12px 12px 16px;border-bottom:1px solid var(--xsw-border)}
    .xsw-list-pop-titles{min-width:0;display:flex;flex-direction:column;gap:1px}
    .xsw-list-pop-title{font-size:15px;font-weight:600;line-height:20px;color:var(--xsw-fg)}
    .xsw-list-pop-handle{font-size:13px;line-height:16px;color:var(--xsw-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .xsw-list-pop-actions{display:flex;align-items:center;gap:2px;flex-shrink:0}
    .xsw-list-pop-icon{border:none;background:transparent;color:var(--xsw-fg);cursor:pointer;width:32px;height:32px;border-radius:9999px;display:inline-flex;align-items:center;justify-content:center;padding:0;transition:background-color .15s}
    .xsw-list-pop-icon svg{width:18px;height:18px;fill:currentColor;pointer-events:none}
    .xsw-list-pop-icon:hover{background:var(--xsw-icon-hover)}
    .xsw-list-pop-body{overflow-y:auto;padding:6px;display:flex;flex-direction:column;gap:2px;scrollbar-width:thin;scrollbar-color:var(--xsw-btn-border) transparent}
    .xsw-list-pop-item{display:flex;align-items:center;gap:12px;padding:10px;border-radius:12px;cursor:pointer;color:var(--xsw-fg);transition:background-color .15s;user-select:none;border:none;background:transparent;width:100%;text-align:left;font-family:inherit;box-sizing:border-box}
    .xsw-list-pop-item:hover:not(:disabled){background:var(--xsw-hover)}
    .xsw-list-pop-item:disabled{opacity:.55;cursor:wait}
    .xsw-list-pop-thumb{width:36px;height:36px;border-radius:10px;background:var(--xsw-badge-bg);color:var(--xsw-muted);display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}
    .xsw-list-pop-thumb svg{width:18px;height:18px;fill:currentColor}
    .xsw-list-pop-info{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
    .xsw-list-pop-name-row{display:flex;align-items:center;gap:4px;min-width:0}
    .xsw-list-pop-name{font-size:15px;font-weight:600;line-height:20px;color:var(--xsw-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .xsw-list-pop-lock{width:14px;height:14px;fill:var(--xsw-muted);flex-shrink:0}
    .xsw-list-pop-meta{font-size:13px;line-height:16px;color:var(--xsw-muted)}
    .xsw-list-pop-check{width:20px;height:20px;border-radius:6px;border:1.5px solid var(--xsw-check-border);display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;color:var(--xsw-fg-inverted);transition:background-color .15s,border-color .15s;box-sizing:border-box}
    .xsw-list-pop-check svg{width:13px;height:13px;fill:currentColor;display:none}
    .xsw-list-pop-check.checked{background:var(--xsw-btn-primary);border-color:var(--xsw-btn-primary)}
    .xsw-list-pop-check.checked svg{display:block}
    .xsw-list-pop-msg{padding:24px 16px;text-align:center;font-size:14px;color:var(--xsw-muted);line-height:20px;display:flex;align-items:center;justify-content:center;gap:10px}
    .xsw-x-spinner{display:inline-block;width:20px;height:20px;border:2px solid var(--xsw-btn-border);border-top-color:var(--xsw-fg);border-radius:50%;animation:xur-spin .75s linear infinite}
    .xsw-list-pop-err{padding:8px 16px;font-size:12px;color:#f4212e;background:rgba(244,33,46,.08);border-top:1px solid var(--xsw-border)}

    .xsw-toast-stack{position:fixed;bottom:32px;left:50%;transform:translateX(-50%);z-index:2147483647;display:flex;flex-direction:column-reverse;gap:8px;pointer-events:none}
    .xsw-blocked-toast{background:var(--xsw-btn-primary,#141414);color:var(--xsw-fg-inverted,#fff);padding:10px 16px;border-radius:9999px;font-size:14px;font-weight:500;font-family:var(--xsw-font,"TwitterChirp",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif);box-shadow:var(--xsw-shadow-popup,0 6px 20px rgba(0,0,0,.22));border:.5px solid var(--xsw-border,rgba(255,255,255,.12));opacity:0;transition:opacity .2s,margin-top .25s;display:flex;align-items:center;gap:12px;pointer-events:auto;white-space:nowrap}
    .xsw-blocked-toast.xsw-show{opacity:1}
    .xsw-undo-btn{background:var(--xsw-hover,rgba(255,255,255,.16));color:var(--xsw-fg-inverted,#fff);border:1px solid currentColor;border-radius:9999px;padding:3px 11px;font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;transition:opacity .15s;opacity:.9}
    .xsw-undo-btn:hover{opacity:1}

    #xcleaner-root{
      position:fixed;top:60px;right:20px;z-index:2147483647;
      width:404px;
      max-height:85vh;overflow-y:auto;overflow-x:hidden;
      border-radius:20px;
      background:var(--xsw-bg);
      color:var(--xsw-fg);
      box-shadow:var(--xsw-shadow);
      font-family:var(--xsw-font);
      border:.5px solid var(--xsw-btn-border);
      scrollbar-width:thin;
      scrollbar-color:var(--xsw-btn-border) transparent
    }
    @supports not (scrollbar-color:auto){
      #xcleaner-root,.xsw-list-pop-body{scrollbar-width:auto}
      #xcleaner-root::-webkit-scrollbar,.xsw-list-pop-body::-webkit-scrollbar{width:5px}
      #xcleaner-root::-webkit-scrollbar-track,.xsw-list-pop-body::-webkit-scrollbar-track{background:transparent}
      #xcleaner-root::-webkit-scrollbar-thumb,.xsw-list-pop-body::-webkit-scrollbar-thumb{background:var(--xsw-btn-border);border-radius:9999px}
    }
    @supports (corner-shape:squircle){
      #xcleaner-root{corner-shape:squircle;border-radius:28px}
      .xsw-list-popover{corner-shape:squircle;border-radius:22px}
      .xsw-list-pop-thumb{corner-shape:squircle;border-radius:12px}
      .xur-skeleton{corner-shape:squircle;border-radius:16px}
    }

    .xur-head{padding:14px 12px 12px 18px;display:flex;justify-content:space-between;align-items:center;gap:12px}
    .xur-title{font-size:18px;font-weight:600;line-height:22px;letter-spacing:-.01em;color:var(--xsw-fg);display:flex;align-items:center;flex-wrap:wrap;gap:6px}
    .xur-sub{font-size:13px;color:var(--xsw-muted);margin-top:2px;font-weight:400}

    .xur-tabs{display:flex;border-bottom:1px solid var(--xsw-border);padding:0 12px;gap:4px}
    .xur-tab{position:relative;flex:1;height:40px;border:none;background:transparent;color:var(--xsw-muted);font-family:inherit;font-size:14px;font-weight:500;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;border-radius:10px 10px 0 0;transition:background-color .15s,color .15s}
    .xur-tab:hover{background:var(--xsw-hover);color:var(--xsw-fg)}
    .xur-tab:focus-visible{outline:2px solid var(--xsw-brand);outline-offset:-2px}
    .xur-tab-active{color:var(--xsw-fg);font-weight:600}
    .xur-tab-active::after{content:"";position:absolute;bottom:0;left:50%;transform:translateX(-50%);width:48px;height:3px;border-radius:9999px;background:var(--xsw-btn-primary)}
    .xur-tab-dot{width:6px;height:6px;border-radius:50%;background:#ffd400;box-shadow:0 0 0 2px rgba(255,212,0,.28)}

    .xsw-pos-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
    .xsw-pos-card{display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:14px;border:1.5px solid var(--xsw-border);background:var(--xsw-bg-secondary);color:var(--xsw-fg);cursor:pointer;text-align:left;font-family:inherit;transition:border-color .15s,background-color .15s,box-shadow .15s;box-sizing:border-box}
    .xsw-pos-card:hover{border-color:var(--xsw-btn-border)}
    .xsw-pos-card:focus-visible{outline:2px solid var(--xsw-brand);outline-offset:2px}
    .xsw-pos-card-active{border-color:var(--xsw-btn-primary);background:var(--xsw-bg);box-shadow:var(--xsw-shadow-sm)}
    .xsw-pos-preview{display:flex;gap:7px;padding:8px;border-radius:10px;background:var(--xsw-bg);border:1px solid var(--xsw-border);min-height:54px;box-sizing:border-box}
    .xsw-pos-card-active .xsw-pos-preview{background:var(--xsw-bg-secondary)}
    .xsw-pos-left{display:flex;flex-direction:column;align-items:center;gap:4px;width:20px;flex-shrink:0}
    .xsw-pos-avatar{width:18px;height:18px;border-radius:50%;background:var(--xsw-btn-border);flex-shrink:0}
    .xsw-pos-dots{display:flex;gap:3px;align-items:center;justify-content:center}
    .xsw-pos-dots-col{flex-direction:column;gap:2px}
    .xsw-pos-dot{width:6px;height:6px;border-radius:50%;display:block}
    .xsw-pos-dot-block{background:#f4212e}
    .xsw-pos-dot-list{background:var(--xsw-brand)}
    .xsw-pos-right{flex:1;min-width:0;display:flex;flex-direction:column;gap:5px;padding-top:2px}
    .xsw-pos-headrow{display:flex;align-items:center;gap:4px}
    .xsw-pos-line{height:5px;border-radius:9999px;background:var(--xsw-btn-border)}
    .xsw-pos-line-muted{background:var(--xsw-border)}
    .xsw-pos-label{font-size:13px;font-weight:600;color:var(--xsw-fg);display:flex;align-items:center;justify-content:space-between;gap:4px}
    .xsw-pos-check{width:15px;height:15px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;background:var(--xsw-btn-primary);color:var(--xsw-fg-inverted);flex-shrink:0}
    .xsw-pos-check svg{width:10px;height:10px;fill:currentColor}
    .xsw-sub-section{margin-top:12px;display:grid;gap:8px}
    .xsw-sub-label{font-size:12px;font-weight:600;color:var(--xsw-muted)}
    .xsw-hint{font-size:12px;line-height:16px;color:var(--xsw-muted)}
    .xsw-toggle-text{display:flex;flex-direction:column;gap:1px;min-width:0}
    .xsw-toggle-desc{font-size:12px;font-weight:400;line-height:16px;color:var(--xsw-muted)}
    .xsw-settings-dimmed{opacity:.55}

    .xur-stats{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap;padding:12px 18px;font-size:14px;color:var(--xsw-muted);border-bottom:1px solid var(--xsw-border)}
    .xur-stats-left{display:flex;gap:16px;align-items:center}
    .xur-stat-item{display:flex;align-items:center;gap:4px}
    .xur-stat-val{color:var(--xsw-fg);font-weight:600}
    .xur-btn-load-more{height:28px;padding:0 12px;font-size:12px;font-weight:600;color:var(--xsw-fg);background:transparent;border:1px solid var(--xsw-btn-border);border-radius:9999px;cursor:pointer;font-family:inherit;display:inline-flex;align-items:center;gap:6px;transition:background-color .15s}
    .xur-btn-load-more:hover:not(:disabled){background:var(--xsw-hover)}
    .xur-btn-load-more:disabled{opacity:.65;cursor:not-allowed}
    .xur-confirm-note{font-size:12px;color:#f4212e;line-height:16px}
    .xur-btn-cancel{color:var(--xsw-fg);background:transparent;border:1px solid var(--xsw-btn-border);border-radius:9999px;height:38px;padding:0 16px;font-size:14px;font-weight:600;cursor:pointer;font-family:inherit;flex:1}
    .xur-btn-cancel:hover:not(:disabled){background:var(--xsw-hover)}

    .xur-body{display:grid;gap:0;padding:0}

    .xur-load-shell{padding:18px;display:grid;gap:14px}
    .xur-load-main{width:100%;height:42px;border-radius:9999px;font-size:15px;font-weight:600}
    .xur-skeleton{border-radius:14px;padding:14px;background:var(--xsw-bg-secondary);border:1px solid var(--xsw-border);display:grid;gap:10px}
    .xur-skeleton-line{height:10px;border-radius:999px;background:linear-gradient(90deg,var(--xsw-bg-tertiary),var(--xsw-border),var(--xsw-bg-tertiary));background-size:200% 100%;animation:xur-shimmer 1.8s ease-in-out infinite}
    @keyframes xur-shimmer{0%{background-position:200% 0}100%{background-position:-200% 0}}

    .xur-btn-loading{opacity:.72;cursor:not-allowed;display:flex;align-items:center;justify-content:center;gap:8px}
    .xur-spinner{display:inline-block;width:16px;height:16px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;opacity:.85;animation:xur-spin .7s linear infinite}
    @keyframes xur-spin{to{transform:rotate(360deg)}}
    .xur-load-progress{font-size:13px;color:var(--xsw-muted);font-weight:500;text-align:center;padding:2px 0}

    .xur-card{border-bottom:1px solid var(--xsw-border)}
    .xur-card-head{display:flex;align-items:center;justify-content:space-between;padding:12px 18px 8px;font-size:14px;font-weight:600;color:var(--xsw-fg)}
    .xur-card-head-left{display:flex;align-items:center;gap:8px}
    .xur-card-head-icon{width:16px;height:16px;fill:var(--xsw-muted);flex-shrink:0}
    .xur-card-body{padding:2px 18px 14px}

    .xur-choice-row{display:flex;gap:2px;background:var(--xsw-bg-secondary);padding:3px;border-radius:9999px}
    .xur-choice{border:none;background:transparent;color:var(--xsw-muted);padding:6px 10px;border-radius:9999px;font-size:13px;font-weight:500;cursor:pointer;flex:1;text-align:center;transition:background-color .15s,color .15s,box-shadow .15s;font-family:inherit}
    .xur-choice:hover{color:var(--xsw-fg)}
    .xur-choice-active{background:var(--xsw-choice-active-bg);color:var(--xsw-fg);font-weight:600;box-shadow:var(--xsw-shadow-sm)}

    .xur-toggle-row{display:flex;align-items:center;justify-content:space-between;padding:13px 18px;font-size:14px;font-weight:600;color:var(--xsw-fg)}
    .xur-toggle-left{display:flex;align-items:center;gap:8px}
    .xur-switch{position:relative;width:42px;height:24px;border-radius:9999px;background:var(--xsw-switch-off);border:none;cursor:pointer;transition:background-color .2s ease;flex-shrink:0}
    .xur-switch::after{content:"";position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:#fff;transition:left .2s ease,background-color .2s ease;box-shadow:0 1px 3px rgba(0,0,0,.22)}
    .xur-switch-on{background:var(--xsw-btn-primary)}
    .xur-switch-on::after{left:21px;background:var(--xsw-fg-inverted)}

    .xur-field{display:grid;gap:4px;font-size:13px;color:var(--xsw-muted)}
    .xur-field input,.xur-field select,.xur-field textarea{border:1px solid var(--xsw-border);border-radius:12px;padding:9px 12px;font-size:14px;background:var(--xsw-bg-input);color:var(--xsw-fg);font-family:inherit;transition:border-color .15s,background-color .15s,box-shadow .15s;box-sizing:border-box;width:100%}
    .xur-field input:focus,.xur-field select:focus,.xur-field textarea:focus{outline:none;border-color:var(--xsw-fg);background:transparent;box-shadow:0 0 0 1px var(--xsw-fg)}
    .xur-field input::placeholder,.xur-field textarea::placeholder{color:var(--xsw-muted)}
    .xur-field textarea{min-height:60px;resize:vertical}

    .xur-footer{padding:14px 18px 16px;display:grid;gap:10px}
    .xur-footer-count{font-size:13px;color:var(--xsw-muted)}
    .xur-footer-count span{color:var(--xsw-fg);font-weight:600}
    .xur-footer-actions{display:flex;gap:10px;align-items:center}
    .xur-btn-preview{color:var(--xsw-fg);background:transparent;border:1px solid var(--xsw-btn-border);border-radius:9999px;height:38px;padding:0 16px;font-size:14px;font-weight:600;cursor:pointer;display:flex;align-items:center;gap:6px;transition:background-color .15s;font-family:inherit;flex:1;justify-content:center}
    .xur-btn-preview:hover:not(:disabled){background:var(--xsw-hover)}
    .xur-btn-preview-icon{width:16px;height:16px;fill:currentColor}
    .xur-btn-unfollow-all{flex:1}

    .xur-list{display:flex;flex-direction:column}
    .xur-user{display:grid;grid-template-columns:40px 1fr auto;gap:12px;align-items:center;padding:12px 18px;border-bottom:1px solid var(--xsw-border);transition:background-color .15s}
    .xur-user:hover{background:var(--xsw-hover)}
    .xur-avatar{width:40px;height:40px;border-radius:50%;background:var(--xsw-badge-bg);object-fit:cover;display:block}
    .xur-name{font-size:15px;font-weight:600;line-height:20px;color:var(--xsw-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .xur-handle{font-size:13px;color:var(--xsw-muted);line-height:18px}
    .xur-meta{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}
    .xur-chip{display:inline-block;padding:2px 7px;border-radius:9999px;background:var(--xsw-badge-bg);font-size:11px;font-weight:500;color:var(--xsw-muted);line-height:15px}

    .xur-list-wrap{padding:0}
    .xur-list-head{display:flex;justify-content:space-between;align-items:center;padding:10px 18px;border-bottom:1px solid var(--xsw-border);font-size:14px;font-weight:600;color:var(--xsw-fg)}
    .xur-list-meta{font-size:12px;font-weight:400;color:var(--xsw-muted)}
    .xur-results-empty{padding:24px 18px;color:var(--xsw-muted);font-size:14px;text-align:center}

    .xur-inline-input{margin-top:8px}
    .xur-preview-wrap{border-top:1px solid var(--xsw-border);max-height:320px;overflow-y:auto;scrollbar-width:thin;scrollbar-color:var(--xsw-btn-border) transparent}
  `;
  document.head.appendChild(style);
}

// ─── UI ──────────────────────────────────────────────

function closePanel() {
  if (filterInputTimer !== null) {
    clearTimeout(filterInputTimer);
    filterInputTimer = null;
  }
  runtimeState.confirmBatch = false;
  ui.root?.remove();
  ui.root = null;
}

function renderUserRows(users) {
  return users.map((user) => {
    const isUnfollowed = runtimeState.unfollowedSet.has(user.screen_name);
    const isBusy = runtimeState.running || runtimeState.busyHandles.has(user.screen_name);
    const disabledAttr = isBusy ? " disabled" : "";
    const avatarUrl = sanitizeAvatarUrl(user.profile_image_url_https);
    const avatarHtml = avatarUrl
      ? `<img class="xur-avatar" src="${escapeHtml(avatarUrl)}" alt="" />`
      : `<div class="xur-avatar" aria-hidden="true"></div>`;
    const actionBtn = isUnfollowed
      ? `<button class="xur-btn xur-btn-follow" data-refollow="${escapeHtml(user.screen_name)}"${disabledAttr}>Follow</button>`
      : `<button class="xur-btn xur-btn-soft" data-single="${escapeHtml(user.screen_name)}" style="height:30px;padding:0 12px"${disabledAttr}>Unfollow</button>`;
    return `
    <div class="xur-user${isUnfollowed ? " xur-user-unfollowed" : ""}">
      <a href="https://x.com/${escapeHtml(user.screen_name)}" target="_blank" rel="noopener">${avatarHtml}</a>
      <div style="min-width:0">
        <div class="xur-name">${escapeHtml(user.name)}</div>
        <div class="xur-handle">@${escapeHtml(user.screen_name)}</div>
        <div class="xur-meta">
          <span class="xur-chip">${escapeHtml(formatCount(user.followers_count))} followers</span>
          <span class="xur-chip">${escapeHtml(formatCount(user.friends_count))} following</span>
          ${user.followed_by ? '<span class="xur-chip">Follows you</span>' : ""}
          <span class="xur-chip">${escapeHtml(formatDays(user.daysInactive))}</span>
        </div>
      </div>
      ${actionBtn}
    </div>`;
  }).join("");
}

function hasMoreFollowingPages() {
  return Boolean(runtimeState.nextCursor && runtimeState.nextCursor !== "0" && runtimeState.nextCursor !== "-1");
}

function renderPreviewBody(users) {
  if (!users.length) {
    return '<div class="xur-results-empty">No users match the current filters.</div>';
  }
  const truncatedNote = users.length > 100
    ? `<div class="xur-results-empty">Showing first 100 of ${escapeHtml(formatCount(users.length))} matched accounts.</div>`
    : "";
  return `${renderUserRows(users.slice(0, 100))}${truncatedNote}`;
}

function renderSettingsTab() {
  const isBelowAvatar = uiSettings.actionPosition === "below-avatar";
  const isColLayout = uiSettings.avatarLayout === "column";
  const anyActionEnabled = uiSettings.showBlockButton || uiSettings.showListButton;
  const checkMark = `<span class="xsw-pos-check" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M9.64 18.952l-5.55-4.861 1.317-1.504 3.951 3.459 8.459-10.948L19.4 6.32 9.64 18.952z"/></svg></span>`;

  return `
    <div class="xur-card${anyActionEnabled ? "" : " xsw-settings-dimmed"}">
      <div class="xur-card-head">
        <div class="xur-card-head-left">
          <svg class="xur-card-head-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5A1.5 1.5 0 015.5 4h13A1.5 1.5 0 0120 5.5v13a1.5 1.5 0 01-1.5 1.5h-13A1.5 1.5 0 014 18.5v-13zM6 6v12h3V6H6zm5 0v12h7V6h-7z"/></svg>
          Action icons position
        </div>
      </div>
      <div class="xur-card-body">
        <div class="xsw-pos-grid" role="radiogroup" aria-label="Action icons position">
          <button type="button" role="radio" aria-checked="${isBelowAvatar ? "true" : "false"}" class="xsw-pos-card${isBelowAvatar ? " xsw-pos-card-active" : ""}" data-ui-pos="below-avatar">
            <div class="xsw-pos-preview" aria-hidden="true">
              <div class="xsw-pos-left">
                <span class="xsw-pos-avatar"></span>
                <span class="xsw-pos-dots${isColLayout ? " xsw-pos-dots-col" : ""}">
                  <span class="xsw-pos-dot xsw-pos-dot-block"></span>
                  <span class="xsw-pos-dot xsw-pos-dot-list"></span>
                </span>
              </div>
              <div class="xsw-pos-right">
                <span class="xsw-pos-line" style="width:68%"></span>
                <span class="xsw-pos-line xsw-pos-line-muted" style="width:94%"></span>
                <span class="xsw-pos-line xsw-pos-line-muted" style="width:58%"></span>
              </div>
            </div>
            <div class="xsw-pos-label">
              <span>Below avatar</span>
              ${isBelowAvatar ? checkMark : ""}
            </div>
          </button>

          <button type="button" role="radio" aria-checked="${!isBelowAvatar ? "true" : "false"}" class="xsw-pos-card${!isBelowAvatar ? " xsw-pos-card-active" : ""}" data-ui-pos="inline-header">
            <div class="xsw-pos-preview" aria-hidden="true">
              <div class="xsw-pos-left">
                <span class="xsw-pos-avatar"></span>
              </div>
              <div class="xsw-pos-right">
                <div class="xsw-pos-headrow">
                  <span class="xsw-pos-line" style="width:54%"></span>
                  <span class="xsw-pos-dots">
                    <span class="xsw-pos-dot xsw-pos-dot-block"></span>
                    <span class="xsw-pos-dot xsw-pos-dot-list"></span>
                  </span>
                </div>
                <span class="xsw-pos-line xsw-pos-line-muted" style="width:94%"></span>
                <span class="xsw-pos-line xsw-pos-line-muted" style="width:64%"></span>
              </div>
            </div>
            <div class="xsw-pos-label">
              <span>Header row</span>
              ${!isBelowAvatar ? checkMark : ""}
            </div>
          </button>
        </div>

        ${isBelowAvatar ? `
          <div class="xsw-sub-section">
            <div class="xsw-sub-label">Below-avatar layout</div>
            <div class="xur-choice-row">
              ${renderChoiceButton("avatar-layout", "row", "1 Row", uiSettings.avatarLayout)}
              ${renderChoiceButton("avatar-layout", "column", "2 Rows", uiSettings.avatarLayout)}
            </div>
            <div class="xsw-hint">Reveals on hover and shifts thread lines down without overlap.</div>
          </div>
        ` : `
          <div class="xsw-sub-section">
            <div class="xsw-hint">Reveals on hover at the end of the author &amp; timestamp row.</div>
          </div>
        `}
      </div>
    </div>

    <div class="xur-card">
      <div class="xur-toggle-row">
        <div class="xur-toggle-left">
          <svg class="xur-card-head-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.75c-4.56 0-8.25 3.69-8.25 8.25s3.69 8.25 8.25 8.25 8.25-3.69 8.25-8.25S16.56 3.75 12 3.75zM2.25 12c0-5.385 4.365-9.75 9.75-9.75s9.75 4.365 9.75 9.75-4.365 9.75-9.75 9.75S2.25 17.385 2.25 12zm4.396-5.304a.75.75 0 011.06 0l10.598 10.598a.75.75 0 01-1.06 1.06L6.646 7.756a.75.75 0 010-1.06z"/></svg>
          <div class="xsw-toggle-text">
            <span>Quick Block</span>
            <span class="xsw-toggle-desc">Hover button on tweets with 5s undo</span>
          </div>
        </div>
        <button type="button" class="xur-switch ${uiSettings.showBlockButton ? "xur-switch-on" : ""}" data-ui-toggle="showBlockButton" aria-pressed="${uiSettings.showBlockButton ? "true" : "false"}"></button>
      </div>
    </div>

    <div class="xur-card">
      <div class="xur-toggle-row">
        <div class="xur-toggle-left">
          <svg class="xur-card-head-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5.5A1.5 1.5 0 014.5 4h11a1.5 1.5 0 010 3h-11A1.5 1.5 0 013 5.5zm0 6A1.5 1.5 0 014.5 10h11a1.5 1.5 0 010 3h-11A1.5 1.5 0 013 11.5zm0 6A1.5 1.5 0 014.5 16h7a1.5 1.5 0 010 3h-7A1.5 1.5 0 013 17.5zm15.25-3.25a.75.75 0 011.5 0v2.5h2.5a.75.75 0 010 1.5h-2.5v2.5a.75.75 0 01-1.5 0v-2.5h-2.5a.75.75 0 010-1.5h2.5v-2.5z"/></svg>
          <div class="xsw-toggle-text">
            <span>Quick Lists</span>
            <span class="xsw-toggle-desc">Add/remove accounts across Lists</span>
          </div>
        </div>
        <button type="button" class="xur-switch ${uiSettings.showListButton ? "xur-switch-on" : ""}" data-ui-toggle="showListButton" aria-pressed="${uiSettings.showListButton ? "true" : "false"}"></button>
      </div>
    </div>

    <div class="xur-card">
      <div class="xur-toggle-row">
        <div class="xur-toggle-left">
          <svg class="xur-card-head-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.75 21V3h2v18h-2zM18 21V8.5h2V21h-2zM4 21l.004-10h2L6 21H4zm9.248 0v-7h2v7h-2z"/></svg>
          <div class="xsw-toggle-text">
            <span>Timeline View Counts</span>
            <span class="xsw-toggle-desc">Show post view counts next to Like</span>
          </div>
        </div>
        <button type="button" class="xur-switch ${uiSettings.showViewCounts ? "xur-switch-on" : ""}" data-ui-toggle="showViewCounts" aria-pressed="${uiSettings.showViewCounts ? "true" : "false"}"></button>
      </div>
    </div>

    <div class="xur-card" style="border-bottom:none">
      <div class="xur-toggle-row">
        <div class="xur-toggle-left">
          <svg class="xur-card-head-icon" viewBox="0 0 24 24" aria-hidden="true" style="fill:none;stroke:var(--xsw-muted);stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round"><path d="M7 10h12l-3.5-3.5"/><path d="M17 14H5l3.5 3.5"/></svg>
          <div class="xsw-toggle-text">
            <span>Mutual Follow Badge</span>
            <span class="xsw-toggle-desc">Show green ⇄ icon next to mutuals</span>
          </div>
        </div>
        <button type="button" class="xur-switch ${uiSettings.showMutualBadge ? "xur-switch-on" : ""}" data-ui-toggle="showMutualBadge" aria-pressed="${uiSettings.showMutualBadge ? "true" : "false"}"></button>
      </div>
    </div>
  `;
}

async function renderPanel() {
  const seq = ++renderSeq;
  ensureStyles();

  if (!ui.root) {
    ui.root = document.createElement("div");
    ui.root.id = "xcleaner-root";
    document.body.appendChild(ui.root);
  }
  ui.root.className = detectXTheme();

  const prevScroll = ui.root?.querySelector(".xur-preview-wrap")?.scrollTop ?? 0;

  const settings = await getStorage(UNFOLLOW_KEY, UNFOLLOW_DEFAULTS);
  if (seq !== renderSeq || !ui.root) return { ok: false, stale: true };

  const followerLimit = normalizeNonNegativeInt(settings.followerLimit, 5000);
  const inactiveDays = normalizeNonNegativeInt(settings.inactiveDays, 0);
  const viewedHandle = extractHandleFromPath();
  const activeTab = runtimeState.activeTab === "settings" ? "settings" : "unfollow";
  const users = runtimeState.filteredUsers;
  const hasLoaded = runtimeState.unfollowUsers.length > 0;
  const hasMore = hasMoreFollowingPages();
  const inactivePreset = getInactivePreset(inactiveDays);
  const followerPreset = getFollowerPreset(followerLimit);
  const speedPreset = SPEED_DELAYS[settings.unfollowAllSpeed] ? String(settings.unfollowAllSpeed) : "slow";
  const pendingCount = users.filter((u) => !runtimeState.unfollowedSet.has(u.screen_name)).length;

  let bodyContent = "";

  if (activeTab === "settings") {
    bodyContent = renderSettingsTab();
  } else if (!hasLoaded) {
    const isLoading = runtimeState.loadingUsers;
    const showStatus = isLoading || (runtimeState.message && runtimeState.message !== "Ready" && runtimeState.message !== "Panel opened.");
    bodyContent = `
      <div class="xur-load-shell">
        <button class="xur-btn xur-btn-main xur-load-main ${isLoading ? "xur-btn-loading" : ""}" data-load="following" ${isLoading ? "disabled" : ""}>
          ${isLoading ? '<span class="xur-spinner"></span>Loading...' : "Load Following"}
        </button>
        ${showStatus ? `<div class="xur-load-progress">${escapeHtml(runtimeState.message)}</div>` : ""}
        <div class="xur-skeleton">
          <div class="xur-skeleton-line" style="width:30%"></div>
          <div class="xur-skeleton-line" style="width:82%"></div>
          <div class="xur-skeleton-line" style="width:68%"></div>
          <div class="xur-skeleton-line" style="width:50%"></div>
        </div>
      </div>
    `;
  } else {
    let primaryActionHtml = "";
    if (runtimeState.running) {
      primaryActionHtml = '<button class="xur-btn xur-btn-stop xur-btn-unfollow-all" data-stop="1">Stop</button>';
    } else if (runtimeState.confirmBatch) {
      primaryActionHtml = `
        <button class="xur-btn-cancel" data-batch-cancel="1">Cancel</button>
        <button class="xur-btn xur-btn-danger xur-btn-unfollow-all" data-batch-confirm="1" ${pendingCount === 0 ? "disabled" : ""}>Confirm (${escapeHtml(formatCount(pendingCount))})</button>
      `;
    } else {
      primaryActionHtml = `<button class="xur-btn xur-btn-danger xur-btn-unfollow-all" data-batch="1" ${pendingCount === 0 ? "disabled" : ""}>Unfollow All</button>`;
    }

    bodyContent = `
      <div class="xur-stats">
        <div class="xur-stats-left">
          <span class="xur-stat-item"><span class="xur-stat-val" data-stat="following">${escapeHtml(formatCount(runtimeState.unfollowUsers.length))}${hasMore ? "+" : ""}</span> Following</span>
          <span class="xur-stat-item"><span class="xur-stat-val" data-stat="selected">${escapeHtml(formatCount(users.length))}</span> Selected</span>
        </div>
        ${hasMore ? `<button type="button" class="xur-btn-load-more" data-load-more="1" ${runtimeState.loadingMore || runtimeState.running ? "disabled" : ""}>${runtimeState.loadingMore ? '<span class="xsw-x-spinner" style="width:12px;height:12px"></span>Loading…' : "Load more"}</button>` : ""}
      </div>

      <div class="xur-card">
        <div class="xur-card-head">
          <div class="xur-card-head-left">
            <svg class="xur-card-head-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2C6.486 2 2 6.486 2 12s4.486 10 10 10 10-4.486 10-10S17.514 2 12 2zm0 18c-4.411 0-8-3.589-8-8s3.589-8 8-8 8 3.589 8 8-3.589 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67V7z"/></svg>
            Inactive days &gt; (0 = no limit)
          </div>
        </div>
        <div class="xur-card-body">
          <div class="xur-choice-row">
            ${renderChoiceButton("inactive", "off", "0", inactivePreset)}
            ${renderChoiceButton("inactive", "7d", "7d", inactivePreset)}
            ${renderChoiceButton("inactive", "30d", "30d", inactivePreset)}
            ${renderChoiceButton("inactive", "90d", "90d", inactivePreset)}
            ${renderChoiceButton("inactive", "custom", "Custom", inactivePreset)}
          </div>
          ${inactivePreset === "custom" ? `<label class="xur-field xur-inline-input">
            <input id="xur-days" type="number" min="0" step="1" value="${escapeHtml(inactiveDays)}" placeholder="Custom days" />
          </label>` : ""}
        </div>
      </div>

      <div class="xur-card">
        <div class="xur-toggle-row">
          <div class="xur-toggle-left">
            <svg class="xur-card-head-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 100 20 10 10 0 000-20zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg>
            <div class="xsw-toggle-text">
              <span>Include unknown activity</span>
              <span class="xsw-toggle-desc">Include accounts with no visible post date</span>
            </div>
          </div>
          <button type="button" class="xur-switch ${settings.includeUnknownActivity ? "xur-switch-on" : ""}" id="xur-unknown-activity-switch" aria-pressed="${settings.includeUnknownActivity ? "true" : "false"}"></button>
        </div>
      </div>

      <div class="xur-card">
        <div class="xur-card-head">
          <div class="xur-card-head-left">
            <svg class="xur-card-head-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/></svg>
            Followers &lt; (0 = no limit)
          </div>
        </div>
        <div class="xur-card-body">
          <div class="xur-choice-row">
            ${renderChoiceButton("followers", "off", "0", followerPreset)}
            ${renderChoiceButton("followers", "lt1k", "1k", followerPreset)}
            ${renderChoiceButton("followers", "lt5k", "5k", followerPreset)}
            ${renderChoiceButton("followers", "custom", "Custom", followerPreset)}
          </div>
          ${followerPreset === "custom" ? `<label class="xur-field xur-inline-input">
            <input id="xur-follower-limit" type="number" min="0" step="1" value="${escapeHtml(followerLimit)}" placeholder="Custom limit" />
          </label>` : ""}
        </div>
      </div>

      <div class="xur-card">
        <div class="xur-card-head">
          <div class="xur-card-head-left">
            <svg class="xur-card-head-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M13 2L3 14h8l-1 8 10-12h-8l1-8z"/></svg>
            Speed
          </div>
        </div>
        <div class="xur-card-body">
          <div class="xur-choice-row">
            ${renderChoiceButton("speed", "slow", "Slow", speedPreset)}
            ${renderChoiceButton("speed", "normal", "Normal", speedPreset)}
            ${renderChoiceButton("speed", "fast", "Fast", speedPreset)}
          </div>
        </div>
      </div>

      <div class="xur-card">
        <div class="xur-toggle-row">
          <div class="xur-toggle-left">
            <svg class="xur-card-head-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2l7 4v6c0 5.25-3.4 9.74-7 11-3.6-1.26-7-5.75-7-11V6l7-4z"/></svg>
            Protect Follow-back
          </div>
          <button type="button" class="xur-switch ${settings.protectFollowBack ? "xur-switch-on" : ""}" id="xur-protect-switch" aria-pressed="${settings.protectFollowBack ? "true" : "false"}"></button>
        </div>
      </div>

      <div class="xur-card">
        <div class="xur-card-head">
          <div class="xur-card-head-left">
            <svg class="xur-card-head-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm0 10.99h7c-.53 4.12-3.28 7.79-7 8.94V12H5V6.3l7-3.11v8.8z"/></svg>
            Protected accounts
          </div>
        </div>
        <div class="xur-card-body">
          <label class="xur-field">
            <textarea id="xur-protected" rows="2" placeholder="e.g. @user1, @user2">${escapeHtml(settings.protectedAccounts)}</textarea>
          </label>
        </div>
      </div>

      <div class="xur-footer">
        <div class="xur-footer-count" data-stat="footer-count"><span>${escapeHtml(formatCount(users.length))}</span> users selected</div>
        ${runtimeState.confirmBatch && speedPreset === "fast" ? '<div class="xur-confirm-note">Fast mode increases rate-limit risk on X.</div>' : ""}
        <div class="xur-footer-actions">
          ${runtimeState.confirmBatch ? "" : `
          <button class="xur-btn-preview ${runtimeState.previewLoading ? "xur-btn-loading" : ""}" data-preview="1" ${runtimeState.previewLoading ? "disabled" : ""}>
            ${runtimeState.previewLoading ? '<span class="xsw-x-spinner" style="width:16px;height:16px"></span>Loading...' : '<svg class="xur-btn-preview-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/></svg>Preview'}
          </button>`}
          ${primaryActionHtml}
        </div>
      </div>

      ${runtimeState.previewOpen ? `
        <div class="xur-preview-wrap">
          <div class="xur-list-wrap">
            <div class="xur-list-head">
              <span>Preview</span>
              <span class="xur-list-meta" data-stat="status-message">${escapeHtml(runtimeState.message)}</span>
            </div>
            <div class="xur-list" data-stat="preview-list">${renderPreviewBody(users)}</div>
          </div>
        </div>` : ""}
    `;
  }

  ui.root.innerHTML = `
    <div class="xur-head">
      <div>
        <div class="xur-title">XSweep</div>
        <div class="xur-sub">@${escapeHtml(runtimeState.myHandle || viewedHandle || "-")}</div>
      </div>
      <button class="xur-btn-close" data-close="1" title="Close"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.59 12L4.54 5.96l1.42-1.42L12 10.59l6.04-6.05 1.42 1.42L13.41 12l6.05 6.04-1.42 1.42L12 13.41l-6.04 6.05-1.42-1.42L10.59 12z"/></svg></button>
    </div>
    <div class="xur-tabs" role="tablist" aria-label="XSweep sections">
      <button type="button" role="tab" aria-selected="${activeTab === "unfollow" ? "true" : "false"}" class="xur-tab${activeTab === "unfollow" ? " xur-tab-active" : ""}" data-panel-tab="unfollow">
        Unfollow${runtimeState.running ? '<span class="xur-tab-dot" aria-hidden="true"></span>' : ""}
      </button>
      <button type="button" role="tab" aria-selected="${activeTab === "settings" ? "true" : "false"}" class="xur-tab${activeTab === "settings" ? " xur-tab-active" : ""}" data-panel-tab="settings">
        Settings
      </button>
    </div>
    <div class="xur-body">
      ${bodyContent}
    </div>
  `;

  const previewWrap = ui.root.querySelector(".xur-preview-wrap");
  if (previewWrap && prevScroll) previewWrap.scrollTop = prevScroll;

  // Wire up event handlers
  ui.root.querySelector("[data-close='1']")?.addEventListener("click", closePanel);

  ui.root.querySelectorAll("[data-panel-tab]").forEach((tabBtn) => {
    tabBtn.addEventListener("click", async () => {
      const targetTab = tabBtn.getAttribute("data-panel-tab");
      if (!targetTab || targetTab === runtimeState.activeTab) return;
      runtimeState.activeTab = targetTab;
      runtimeState.confirmBatch = false;
      await renderPanel();
    });
  });

  ui.root.querySelectorAll("[data-ui-pos]").forEach((posBtn) => {
    posBtn.addEventListener("click", async () => {
      const pos = posBtn.getAttribute("data-ui-pos");
      if (!pos || pos === uiSettings.actionPosition) return;
      await updateUiSettings({ actionPosition: pos });
    });
  });

  ui.root.querySelectorAll("[data-ui-toggle]").forEach((toggleBtn) => {
    toggleBtn.addEventListener("click", async () => {
      const key = toggleBtn.getAttribute("data-ui-toggle");
      if (!key || !(key in UI_SETTINGS_DEFAULTS)) return;
      await updateUiSettings({ [key]: !uiSettings[key] });
    });
  });

  ui.root.querySelector("[data-batch='1']")?.addEventListener("click", async () => {
    if (runtimeState.running) return;
    await saveFiltersAndUpdateInPlace(false);
    const readyCount = runtimeState.filteredUsers.filter((u) => !runtimeState.unfollowedSet.has(u.screen_name)).length;
    if (readyCount === 0) return;
    runtimeState.confirmBatch = true;
    await renderPanel();
  });

  ui.root.querySelector("[data-batch-cancel='1']")?.addEventListener("click", async () => {
    runtimeState.confirmBatch = false;
    await renderPanel();
  });

  ui.root.querySelector("[data-batch-confirm='1']")?.addEventListener("click", async () => {
    runtimeState.confirmBatch = false;
    await saveFiltersAndUpdateInPlace(false);
    await runBatch();
  });

  ui.root.querySelector("[data-stop='1']")?.addEventListener("click", () => {
    runtimeState.stopRequested = true;
    runtimeState.message = "Stopping…";
    updateStatusMessageInPlace();
    if (!isPanelInputFocused()) {
      renderPanel();
    }
  });

  ui.root.querySelector("[data-preview='1']")?.addEventListener("click", async () => {
    if (runtimeState.previewLoading) return;
    runtimeState.confirmBatch = false;
    runtimeState.previewLoading = true;
    await renderPanel();

    await new Promise((resolve) => requestAnimationFrame(resolve));
    await saveFiltersAndUpdateInPlace(false);

    runtimeState.previewLoading = false;
    runtimeState.previewOpen = !runtimeState.previewOpen;
    await renderPanel();
  });

  ui.root.querySelectorAll("[data-load]").forEach((button) => {
    button.addEventListener("click", async () => {
      await loadUsersForPanel();
    });
  });

  ui.root.querySelector("[data-load-more='1']")?.addEventListener("click", async () => {
    await loadMoreUsersForPanel();
  });

  ui.root.querySelectorAll("[data-choice-group]").forEach((button) => {
    button.addEventListener("click", async () => {
      const group = button.getAttribute("data-choice-group");
      const value = button.getAttribute("data-choice-value");
      if (group === "avatar-layout") {
        if (value && value !== uiSettings.avatarLayout) {
          await updateUiSettings({ avatarLayout: value });
        }
        return;
      }
      runtimeState.confirmBatch = false;
      const next = { ...await getStorage(UNFOLLOW_KEY, UNFOLLOW_DEFAULTS) };
      if (group === "inactive") {
        if (value === "off") next.inactiveDays = 0;
        if (value === "7d") next.inactiveDays = 7;
        if (value === "30d") next.inactiveDays = 30;
        if (value === "90d") next.inactiveDays = 90;
        if (value === "custom") {
          const cur = normalizeNonNegativeInt(next.inactiveDays, 0);
          if ([0, 7, 30, 90].includes(cur)) next.inactiveDays = 14;
        }
      }
      if (group === "followers") {
        if (value === "off") next.followerLimit = 0;
        if (value === "lt1k") next.followerLimit = 1000;
        if (value === "lt5k") next.followerLimit = 5000;
        if (value === "custom") {
          const cur = normalizeNonNegativeInt(next.followerLimit, 0);
          if ([0, 1000, 5000].includes(cur)) next.followerLimit = 2000;
        }
      }
      if (group === "speed" && value && SPEED_DELAYS[value]) {
        next.unfollowAllSpeed = value;
      }
      await setStorage(UNFOLLOW_KEY, next);
      runtimeState.filteredUsers = filterUnfollowUsers(runtimeState.unfollowUsers, next);
      runtimeState.target = runtimeState.filteredUsers.length;
      runtimeState.message = `Filtered ${runtimeState.filteredUsers.length} accounts.`;
      await renderPanel();
    });
  });

  ui.root.querySelector("#xur-protect-switch")?.addEventListener("click", async () => {
    runtimeState.confirmBatch = false;
    const next = { ...await getStorage(UNFOLLOW_KEY, UNFOLLOW_DEFAULTS) };
    next.protectFollowBack = !next.protectFollowBack;
    await setStorage(UNFOLLOW_KEY, next);
    runtimeState.filteredUsers = filterUnfollowUsers(runtimeState.unfollowUsers, next);
    runtimeState.target = runtimeState.filteredUsers.length;
    runtimeState.message = `Filtered ${runtimeState.filteredUsers.length} accounts.`;
    await renderPanel();
  });

  ui.root.querySelector("#xur-unknown-activity-switch")?.addEventListener("click", async () => {
    runtimeState.confirmBatch = false;
    const next = { ...await getStorage(UNFOLLOW_KEY, UNFOLLOW_DEFAULTS) };
    next.includeUnknownActivity = !next.includeUnknownActivity;
    await setStorage(UNFOLLOW_KEY, next);
    runtimeState.filteredUsers = filterUnfollowUsers(runtimeState.unfollowUsers, next);
    runtimeState.target = runtimeState.filteredUsers.length;
    runtimeState.message = `Filtered ${runtimeState.filteredUsers.length} accounts.`;
    await renderPanel();
  });

  ui.root.querySelectorAll("#xur-days,#xur-follower-limit,#xur-protected").forEach((input) => {
    input.addEventListener("input", () => {
      if (filterInputTimer !== null) clearTimeout(filterInputTimer);
      filterInputTimer = setTimeout(() => {
        filterInputTimer = null;
        saveFiltersAndUpdateInPlace(true);
      }, 180);
    });
    input.addEventListener("change", () => {
      if (filterInputTimer !== null) {
        clearTimeout(filterInputTimer);
        filterInputTimer = null;
      }
      saveFiltersAndUpdateInPlace(true);
    });
  });

  bindRowActionButtons();

  return { ok: true, candidates: users.length };
}

function bindRowActionButtons() {
  if (!ui.root) return;
  ui.root.querySelectorAll("[data-single]").forEach((button) => {
    button.addEventListener("click", async () => {
      const screenName = button.getAttribute("data-single");
      if (!screenName) return;
      await runSingleAction(screenName);
    });
  });

  ui.root.querySelectorAll("[data-refollow]").forEach((button) => {
    button.addEventListener("click", async () => {
      const screenName = button.getAttribute("data-refollow");
      if (!screenName) return;
      await runSingleFollow(screenName);
    });
  });
}

function isPanelInputFocused() {
  const active = document.activeElement;
  if (!active || !ui.root || !ui.root.contains(active)) return false;
  const tag = active.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function updateStatusMessageInPlace() {
  const statusEl = ui.root?.querySelector("[data-stat='status-message']");
  if (statusEl) {
    statusEl.textContent = runtimeState.message;
  }
}

function updateUnfollowCountsInPlace() {
  if (!ui.root) return;
  const hasMore = hasMoreFollowingPages();
  const followingEl = ui.root.querySelector("[data-stat='following']");
  if (followingEl) {
    followingEl.textContent = `${formatCount(runtimeState.unfollowUsers.length)}${hasMore ? "+" : ""}`;
  }
  const selectedEl = ui.root.querySelector("[data-stat='selected']");
  if (selectedEl) {
    selectedEl.textContent = formatCount(runtimeState.filteredUsers.length);
  }
  const footerCountEl = ui.root.querySelector("[data-stat='footer-count']");
  if (footerCountEl) {
    footerCountEl.innerHTML = `<span>${escapeHtml(formatCount(runtimeState.filteredUsers.length))}</span> users selected`;
  }
  updateStatusMessageInPlace();

  const pendingCount = runtimeState.filteredUsers.filter((u) => !runtimeState.unfollowedSet.has(u.screen_name)).length;
  const batchBtn = ui.root.querySelector("[data-batch='1']");
  if (batchBtn && !runtimeState.running) {
    batchBtn.disabled = pendingCount === 0;
  }
  const confirmBtn = ui.root.querySelector("[data-batch-confirm='1']");
  if (confirmBtn && !runtimeState.running) {
    confirmBtn.disabled = pendingCount === 0;
    confirmBtn.textContent = `Confirm (${formatCount(pendingCount)})`;
  }

  const previewListEl = ui.root.querySelector("[data-stat='preview-list']");
  if (previewListEl) {
    previewListEl.innerHTML = renderPreviewBody(runtimeState.filteredUsers);
    bindRowActionButtons();
  }
}

function resetConfirmFooterInPlace() {
  const footerEl = ui.root?.querySelector(".xur-footer");
  if (!footerEl) return;
  const usersCount = runtimeState.filteredUsers.length;
  const pendingCount = runtimeState.filteredUsers.filter((u) => !runtimeState.unfollowedSet.has(u.screen_name)).length;
  footerEl.innerHTML = `
    <div class="xur-footer-count" data-stat="footer-count"><span>${escapeHtml(formatCount(usersCount))}</span> users selected</div>
    <div class="xur-footer-actions">
      <button class="xur-btn-preview ${runtimeState.previewLoading ? "xur-btn-loading" : ""}" data-preview="1" ${runtimeState.previewLoading ? "disabled" : ""}>
        ${runtimeState.previewLoading ? '<span class="xsw-x-spinner" style="width:16px;height:16px"></span>Loading...' : '<svg class="xur-btn-preview-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/></svg>Preview'}
      </button>
      ${runtimeState.running
        ? '<button class="xur-btn xur-btn-stop xur-btn-unfollow-all" data-stop="1">Stop</button>'
        : `<button class="xur-btn xur-btn-danger xur-btn-unfollow-all" data-batch="1" ${pendingCount === 0 ? "disabled" : ""}>Unfollow All</button>`}
    </div>
  `;
  footerEl.querySelector("[data-preview='1']")?.addEventListener("click", async () => {
    if (runtimeState.previewLoading) return;
    runtimeState.confirmBatch = false;
    runtimeState.previewLoading = true;
    await renderPanel();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await saveFiltersAndUpdateInPlace(false);
    runtimeState.previewLoading = false;
    runtimeState.previewOpen = !runtimeState.previewOpen;
    await renderPanel();
  });
  footerEl.querySelector("[data-batch='1']")?.addEventListener("click", async () => {
    if (runtimeState.running) return;
    await saveFiltersAndUpdateInPlace(false);
    const readyCount = runtimeState.filteredUsers.filter((u) => !runtimeState.unfollowedSet.has(u.screen_name)).length;
    if (readyCount === 0) return;
    runtimeState.confirmBatch = true;
    await renderPanel();
  });
  footerEl.querySelector("[data-stop='1']")?.addEventListener("click", () => {
    runtimeState.stopRequested = true;
    runtimeState.message = "Stopping…";
    updateStatusMessageInPlace();
    if (!isPanelInputFocused()) {
      renderPanel();
    }
  });
}

// ─── Actions ─────────────────────────────────────────

async function saveFiltersAndUpdateInPlace(updateMessage = true) {
  if (!ui.root) return;
  const wasConfirming = runtimeState.confirmBatch;
  runtimeState.confirmBatch = false;
  if (wasConfirming) {
    resetConfirmFooterInPlace();
  }
  const current = await getStorage(UNFOLLOW_KEY, UNFOLLOW_DEFAULTS);
  const daysInput = ui.root.querySelector("#xur-days");
  const followerInput = ui.root.querySelector("#xur-follower-limit");
  const protectedInput = ui.root.querySelector("#xur-protected");

  const settings = {
    ...current,
    inactiveDays: daysInput ? normalizeNonNegativeInt(daysInput.value, 0) : normalizeNonNegativeInt(current.inactiveDays, 0),
    followerLimit: followerInput ? normalizeNonNegativeInt(followerInput.value, 0) : normalizeNonNegativeInt(current.followerLimit, 0),
    protectedAccounts: protectedInput ? String(protectedInput.value) : String(current.protectedAccounts ?? "")
  };
  await setStorage(UNFOLLOW_KEY, settings);
  runtimeState.filteredUsers = filterUnfollowUsers(runtimeState.unfollowUsers, settings);
  runtimeState.target = runtimeState.filteredUsers.length;
  if (updateMessage) {
    runtimeState.message = `Filtered ${runtimeState.filteredUsers.length} accounts.`;
  }
  updateUnfollowCountsInPlace();
}

async function applyFiltersAndRender() {
  if (!ui.root) return;
  await saveFiltersAndUpdateInPlace(true);
  await renderPanel();
}

async function loadUsersForPanel() {
  if (runtimeState.loadingUsers) return;
  runtimeState.confirmBatch = false;
  runtimeState.loadingUsers = true;
  runtimeState.message = "Loading following...";
  if (ui.root) await renderPanel();

  try {
    await ensureMyHandle();
    if (!runtimeState.myHandle) {
      throw new Error("Could not detect your account. Please open your X profile page first.");
    }
    const result = await loadFollowingPages(runtimeState.myHandle, { maxPages: 10, startCursor: "-1" });
    runtimeState.unfollowUsers = result.users;
    const settings = await getStorage(UNFOLLOW_KEY, UNFOLLOW_DEFAULTS);
    runtimeState.filteredUsers = filterUnfollowUsers(result.users, settings);
    runtimeState.nextCursor = result.nextCursor;
    runtimeState.target = runtimeState.filteredUsers.length;
    const moreText = hasMoreFollowingPages() ? " (more available)" : "";
    runtimeState.message = `Loaded ${result.users.length} accounts from ${result.pagesLoaded} page(s)${moreText}.`;
  } catch (error) {
    runtimeState.message = String(error?.message || error || "Failed to load following.");
  } finally {
    runtimeState.loadingUsers = false;
    if (ui.root) await renderPanel();
  }
}

async function loadMoreUsersForPanel() {
  if (runtimeState.loadingMore || runtimeState.loadingUsers || runtimeState.running) return;
  if (!hasMoreFollowingPages()) return;
  runtimeState.confirmBatch = false;
  runtimeState.loadingMore = true;
  runtimeState.message = "Loading more following...";
  if (ui.root) await renderPanel();

  try {
    await ensureMyHandle();
    if (!runtimeState.myHandle) {
      throw new Error("Could not detect your account. Please open your X profile page first.");
    }
    const result = await loadFollowingPages(runtimeState.myHandle, {
      maxPages: 5,
      startCursor: runtimeState.nextCursor,
      existingUsers: runtimeState.unfollowUsers
    });
    runtimeState.unfollowUsers = result.users;
    const settings = await getStorage(UNFOLLOW_KEY, UNFOLLOW_DEFAULTS);
    runtimeState.filteredUsers = filterUnfollowUsers(result.users, settings);
    runtimeState.nextCursor = result.nextCursor;
    runtimeState.target = runtimeState.filteredUsers.length;
    const moreText = hasMoreFollowingPages() ? " (more available)" : "";
    runtimeState.message = `Loaded ${result.users.length} total accounts${moreText}.`;
  } catch (error) {
    runtimeState.message = String(error?.message || error || "Failed to load more following.");
  } finally {
    runtimeState.loadingMore = false;
    if (ui.root) await renderPanel();
  }
}

async function runSingleAction(screenName) {
  if (!screenName || runtimeState.running || runtimeState.busyHandles.has(screenName)) return;
  runtimeState.busyHandles.add(screenName);
  runtimeState.message = `Unfollowing @${screenName}...`;
  if (ui.root) await renderPanel();

  try {
    await unfollowUser(screenName);
    runtimeState.count += 1;
    runtimeState.unfollowedSet.add(screenName);
    runtimeState.message = `Unfollowed @${screenName}.`;
  } catch (error) {
    runtimeState.message = String(error?.message || error);
  } finally {
    runtimeState.busyHandles.delete(screenName);
    if (ui.root) await renderPanel();
  }
}

async function runSingleFollow(screenName) {
  if (!screenName || runtimeState.running || runtimeState.busyHandles.has(screenName)) return;
  runtimeState.busyHandles.add(screenName);
  runtimeState.message = `Following @${screenName}...`;
  if (ui.root) await renderPanel();

  try {
    await followUser(screenName);
    runtimeState.unfollowedSet.delete(screenName);
    runtimeState.message = `Followed @${screenName}.`;
  } catch (error) {
    runtimeState.message = String(error?.message || error);
  } finally {
    runtimeState.busyHandles.delete(screenName);
    if (ui.root) await renderPanel();
  }
}

async function runBatch() {
  if (runtimeState.running) return;

  const targetCount = runtimeState.filteredUsers.filter((u) => !runtimeState.unfollowedSet.has(u.screen_name)).length;
  if (targetCount === 0) {
    runtimeState.target = 0;
    runtimeState.confirmBatch = false;
    runtimeState.message = "No pending accounts to unfollow.";
    if (ui.root) await renderPanel();
    return;
  }

  runtimeState.running = true;
  runtimeState.stopRequested = false;
  runtimeState.confirmBatch = false;
  runtimeState.count = 0;
  runtimeState.target = targetCount;

  const settings = await getStorage(UNFOLLOW_KEY, UNFOLLOW_DEFAULTS);
  const speed = SPEED_DELAYS[settings.unfollowAllSpeed] ? settings.unfollowAllSpeed : "slow";
  let stopError = "";

  for (const user of [...runtimeState.filteredUsers]) {
    if (runtimeState.stopRequested) break;
    if (runtimeState.unfollowedSet.has(user.screen_name)) continue;

    runtimeState.message = `Unfollowing @${user.screen_name} (${runtimeState.count + 1}/${runtimeState.target})`;
    if (ui.root) {
      if (isPanelInputFocused()) {
        updateStatusMessageInPlace();
      } else {
        await renderPanel();
      }
    }

    try {
      await unfollowUser(user.screen_name);
      runtimeState.unfollowedSet.add(user.screen_name);
      runtimeState.count += 1;
      if (ui.root) {
        updateUnfollowCountsInPlace();
      }
    } catch (error) {
      stopError = `Stopped on @${user.screen_name}: ${String(error?.message || error)}`;
      break;
    }

    if (runtimeState.stopRequested) break;
    await interruptibleSleep(getDelay(speed));
  }

  const wasStopped = runtimeState.stopRequested;
  runtimeState.running = false;
  runtimeState.stopRequested = false;
  runtimeState.message = stopError
    ? stopError
    : (wasStopped
      ? `Stopped at ${runtimeState.count}/${runtimeState.target}.`
      : `Finished ${runtimeState.count}/${runtimeState.target}.`);

  if (ui.root) {
    if (isPanelInputFocused()) {
      updateUnfollowCountsInPlace();
    } else {
      await renderPanel();
    }
  }
}

// ─── Bootstrap ───────────────────────────────────────

function ensureAnchor() {
  ensureStyles();
  if (!isOwnProfilePage()) {
    ui.anchor?.remove();
    ui.anchor = null;
    return;
  }

  const handle = runtimeState.myHandle || runtimeState.currentHandle;
  const safeHandle = isValidHandle(handle) ? handle : "";
  const isNotTab = (el) => el && !el.closest('[role="tablist"]') && el.getAttribute("role") !== "tab";
  const followingCandidates = [
    ...(safeHandle ? document.querySelectorAll(`a[href="/${safeHandle}/following" i]`) : []),
    ...document.querySelectorAll('main a[href$="/following" i], [data-testid="primaryColumn"] a[href$="/following" i]')
  ];
  const followingLink = followingCandidates.find(isNotTab) || null;
  const parent = followingLink?.parentElement;
  const host = parent?.querySelector('a[href$="/followers" i], a[href$="/verified_followers" i]')
    ? parent
    : parent?.parentElement;

  if (!host || host.closest('[role="tablist"]')) {
    ui.anchor?.remove();
    ui.anchor = null;
    return;
  }

  const themeClass = detectXTheme();
  if (ui.anchor && ui.anchor.parentElement === host && ui.anchor.querySelector("#xcleaner-open")) {
    if (ui.anchor.className !== themeClass) ui.anchor.className = themeClass;
    return;
  }

  if (!ui.anchor) {
    ui.anchor = document.createElement("span");
    ui.anchor.id = "xcleaner-anchor";
    host.appendChild(ui.anchor);
  } else if (ui.anchor.parentElement !== host) {
    host.appendChild(ui.anchor);
  }
  ui.anchor.className = themeClass;

  ui.anchor.innerHTML = `<button class="xur-btn xur-btn-main" id="xcleaner-open">XSweep</button>`;
  ui.anchor.querySelector("#xcleaner-open")?.addEventListener("click", async () => {
    if (ui.root && runtimeState.activeTab === "unfollow") {
      closePanel();
      return;
    }
    runtimeState.activeTab = "unfollow";
    runtimeState.message = "Panel opened.";
    await renderPanel();
  });
}

let lastSeenPathname = "";
let contextInitialized = false;

async function refreshContext() {
  if (!isExtensionValid()) return;
  if (document.hidden && contextInitialized) return;
  contextInitialized = true;

  runtimeState.currentHandle = extractHandleFromPath();
  await ensureMyHandle();
  if (!runtimeState.authToken || !runtimeState.csrfToken) {
    await requestAuthHeaders().catch(() => false);
  }
  ensureAnchor();
  if (window.location.pathname !== lastSeenPathname) {
    lastSeenPathname = window.location.pathname;
    if (shouldInjectHomeTimeline()) {
      requestViewsSnapshot();
      scheduleTimelineScan();
      setTimeout(() => {
        if (isExtensionValid()) scheduleTimelineScan();
      }, 450);
    } else if (hasInjectedHomeUi) {
      clearHomeTimelineInjections();
    }
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "PING") {
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === "STATUS") {
    sendResponse({
      ok: true,
      state: {
        running: runtimeState.running,
        count: runtimeState.count,
        target: runtimeState.target,
        message: runtimeState.message
      }
    });
    return false;
  }

  if (message?.type === "TOGGLE_PANEL" || message?.type === "OPEN_PANEL") {
    (async () => {
      try {
        if (message?.type === "TOGGLE_PANEL" && ui.root) {
          closePanel();
          sendResponse({ ok: true, open: false });
          return;
        }
        await loadUiSettings();
        if (message?.tab === "unfollow" || message?.tab === "settings") {
          runtimeState.activeTab = message.tab;
        } else if (message?.source === "action") {
          await ensureMyHandle();
          runtimeState.activeTab = isOwnProfilePage() ? "unfollow" : "settings";
        }
        const res = await renderPanel();
        sendResponse({ ...res, open: true });
      } catch (error) {
        sendResponse({ ok: false, error: String(error?.message || error) });
      }
    })();
    return true;
  }

  if (message?.type === "STOP") {
    runtimeState.stopRequested = true;
    runtimeState.message = "Stop requested.";
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

// ─── Timeline Block ──────────────────────────────────

function getToastStack() {
  let stack = document.querySelector(".xsw-toast-stack");
  if (!stack) {
    stack = document.createElement("div");
    stack.className = `xsw-toast-stack ${detectXTheme()}`;
    document.body.appendChild(stack);
  } else {
    stack.className = `xsw-toast-stack ${detectXTheme()}`;
  }
  return stack;
}

function restoreBlockedTweet(tweetEl) {
  if (!tweetEl) return;
  const s = tweetEl._xswOrigStyle;
  if (s) {
    tweetEl.style.display = s.display || "";
    tweetEl.style.opacity = s.opacity || "";
    tweetEl.style.maxHeight = s.maxHeight || "";
    tweetEl.style.overflow = s.overflow || "";
    tweetEl.style.padding = s.padding || "";
    tweetEl.style.margin = s.margin || "";
    tweetEl.style.transition = s.transition || "";
    delete tweetEl._xswOrigStyle;
  } else {
    tweetEl.style.display = "";
  }
  delete tweetEl.dataset.xswBlockedUser;
  const blockBtn = tweetEl.querySelector(".xsw-block-btn");
  if (blockBtn) {
    blockBtn.disabled = false;
    blockBtn.style.opacity = "";
  }
}

function dismissToast(toast, tweetEl) {
  toast.classList.remove("xsw-show");
  if (tweetEl && tweetEl.dataset.xswBlockedUser) {
    setTimeout(() => {
      if (tweetEl.dataset.xswBlockedUser) {
        tweetEl.style.display = "none";
      }
    }, 300);
  }
  setTimeout(() => toast.remove(), 300);
}

function showErrorToast(message) {
  const stack = getToastStack();
  const toast = document.createElement("div");
  toast.className = "xsw-blocked-toast";
  const label = document.createElement("span");
  label.textContent = message;
  toast.appendChild(label);
  stack.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add("xsw-show"));
  setTimeout(() => {
    toast.classList.remove("xsw-show");
    setTimeout(() => toast.remove(), 300);
  }, 3500);
}

function showBlockedToast(screenName, tweetEl) {
  const stack = getToastStack();
  const toast = document.createElement("div");
  toast.className = "xsw-blocked-toast";
  stack.appendChild(toast);

  const label = document.createElement("span");
  label.textContent = `Blocked @${screenName}`;
  toast.appendChild(label);

  const undoBtn = document.createElement("button");
  undoBtn.className = "xsw-undo-btn";
  undoBtn.textContent = "Undo";
  undoBtn.addEventListener("click", async () => {
    clearTimeout(toast._timer);
    toast._timer = null;
    undoBtn.disabled = true;
    undoBtn.textContent = "...";
    try {
      await unblockUser(screenName);
      if (tweetEl && tweetEl.dataset.xswBlockedUser === screenName.toLowerCase()) {
        const s = tweetEl._xswOrigStyle || {};
        tweetEl.style.display = s.display || "";
        Object.assign(tweetEl.style, { transition: "opacity .3s, max-height .5s", opacity: "0", maxHeight: "0" });
        requestAnimationFrame(() => {
          tweetEl.style.opacity = s.opacity || "";
          tweetEl.style.maxHeight = "";
          tweetEl.style.overflow = s.overflow || "";
          tweetEl.style.padding = s.padding || "";
          tweetEl.style.margin = s.margin || "";
          setTimeout(() => {
            tweetEl.style.transition = s.transition || "";
          }, 500);
        });
        delete tweetEl._xswOrigStyle;
        delete tweetEl.dataset.xswBlockedUser;
        const blockBtn = tweetEl.querySelector(".xsw-block-btn");
        if (blockBtn) { blockBtn.disabled = false; blockBtn.style.opacity = ""; }
      }
      label.textContent = `Unblocked @${screenName}`;
      undoBtn.remove();
      toast._timer = setTimeout(() => { toast.classList.remove("xsw-show"); setTimeout(() => toast.remove(), 300); }, 1500);
    } catch (err) {
      undoBtn.disabled = false;
      undoBtn.textContent = "Undo";
      showErrorToast(`Failed to unblock @${screenName}: ${String(err?.message || err)}`);
      toast._timer = setTimeout(() => dismissToast(toast, tweetEl), 5000);
    }
  });
  toast.appendChild(undoBtn);

  requestAnimationFrame(() => toast.classList.add("xsw-show"));
  toast._timer = setTimeout(() => dismissToast(toast, tweetEl), 5000);
}

let activeListPopover = null;

function closeListPopover() {
  if (!activeListPopover) return;
  activeListPopover.anchor?.classList.remove("xsw-active");
  activeListPopover.el?.remove();
  if (activeListPopover.onDocClick) {
    document.removeEventListener("mousedown", activeListPopover.onDocClick, true);
  }
  if (activeListPopover.onKeyDown) {
    document.removeEventListener("keydown", activeListPopover.onKeyDown, true);
  }
  if (activeListPopover.onScrollOrResize) {
    window.removeEventListener("scroll", activeListPopover.onScrollOrResize, true);
    window.removeEventListener("resize", activeListPopover.onScrollOrResize);
  }
  activeListPopover = null;
}

function detectXTheme() {
  const dataTheme = String(document.documentElement?.getAttribute("data-theme") || "").toLowerCase();
  if (dataTheme === "dark") return "xsw-theme-dark";
  if (dataTheme === "light") return "xsw-theme-light";
  if (dataTheme === "dim") return "xsw-theme-dim";

  const bg = (document.body && getComputedStyle(document.body).backgroundColor) || getComputedStyle(document.documentElement).backgroundColor || "";
  const match = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!match) return "xsw-theme-light";
  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  if (r + g + b > 500) return "xsw-theme-light";
  if (b > r + 10) return "xsw-theme-dim";
  return "xsw-theme-dark";
}

function syncThemeClasses() {
  const themeClass = detectXTheme();
  if (ui.root) ui.root.className = themeClass;
  if (ui.anchor) ui.anchor.className = themeClass;
  if (activeListPopover?.el) activeListPopover.el.className = `xsw-list-popover ${themeClass}`;
  const toastStack = document.querySelector(".xsw-toast-stack");
  if (toastStack) toastStack.className = `xsw-toast-stack ${themeClass}`;
  document.querySelectorAll(".xsw-views-wrap").forEach((el) => {
    el.className = `min-w-0 flex-1 xsw-views-wrap ${themeClass}`;
  });
}

function positionListPopover(popover, anchorBtn) {
  if (!anchorBtn?.isConnected) {
    closeListPopover();
    return false;
  }
  const rect = anchorBtn.getBoundingClientRect();
  if (
    rect.bottom < 0 ||
    rect.top > window.innerHeight ||
    rect.right < 0 ||
    rect.left > window.innerWidth
  ) {
    closeListPopover();
    return false;
  }
  const popWidth = Math.min(304, Math.max(200, window.innerWidth - 16));
  popover.style.width = `${popWidth}px`;
  const popHeight = popover.offsetHeight || 260;
  const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - popWidth - 8));
  let top = rect.bottom + 6;
  if (top + popHeight > window.innerHeight - 8 && rect.top - popHeight - 6 >= 8) {
    top = rect.top - popHeight - 6;
  }
  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(top)}px`;
  return true;
}

async function openListPopover(screenName, anchorBtn) {
  if (activeListPopover?.anchor === anchorBtn) {
    closeListPopover();
    return;
  }
  closeListPopover();
  ensureStyles();

  const popover = document.createElement("div");
  popover.className = `xsw-list-popover ${detectXTheme()}`;
  popover.addEventListener("click", (e) => e.stopPropagation());
  popover.addEventListener("mousedown", (e) => e.stopPropagation());

  anchorBtn.classList.add("xsw-active");
  document.body.appendChild(popover);

  const onDocClick = (e) => {
    if (!popover.contains(e.target) && !anchorBtn.contains(e.target)) {
      closeListPopover();
    }
  };
  const onKeyDown = (e) => {
    if (e.key === "Escape") closeListPopover();
  };
  const onScrollOrResize = (e) => {
    if (e?.type === "scroll" && e.target && popover.contains(e.target)) return;
    if (!isStale()) {
      positionListPopover(popover, anchorBtn);
    }
  };
  document.addEventListener("mousedown", onDocClick, true);
  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("scroll", onScrollOrResize, true);
  window.addEventListener("resize", onScrollOrResize);

  const popoverRecord = { el: popover, anchor: anchorBtn, onDocClick, onKeyDown, onScrollOrResize };
  activeListPopover = popoverRecord;

  const isStale = () => activeListPopover !== popoverRecord || !popover.isConnected;

  const state = {
    loading: true,
    error: "",
    lists: [],
    memberships: new Set(),
    busyIds: new Set()
  };

  const lockSvg = `<svg class="xsw-list-pop-lock" viewBox="0 0 24 24" aria-hidden="true"><path d="M17.5 7H17v-.25c0-2.76-2.24-5-5-5s-5 2.24-5 5V7h-.5C5.12 7 4 8.12 4 9.5v9C4 19.88 5.12 21 6.5 21h11c1.38 0 2.5-1.12 2.5-2.5v-9C20 8.12 18.88 7 17.5 7zM12 3.75c1.66 0 3 1.34 3 3V7H9v-.25c0-1.66 1.34-3 3-3zm1 11.75v2h-2v-2c-.59-.35-1-.98-1-1.72 0-1.1.9-2 2-2s2 .9 2 2c0 .74-.41 1.37-1 1.72z"/></svg>`;
  const listThumbSvg = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4.5C3 3.12 4.12 2 5.5 2h13C19.88 2 21 3.12 21 4.5v15c0 1.38-1.12 2.5-2.5 2.5h-13C4.12 22 3 20.88 3 19.5v-15zM5.5 4c-.28 0-.5.22-.5.5v15c0 .28.22.5.5.5h13c.28 0 .5-.22.5-.5v-15c0-.28-.22-.5-.5-.5h-13zM16 10H8V8h8v2zm-8 2h8v2H8v-2zm5 4H8v2h5v-2z"/></svg>`;
  const checkSvg = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.64 18.952l-5.55-4.861 1.317-1.504 3.951 3.459 8.459-10.948L19.4 6.32 9.64 18.952z"/></svg>`;
  const refreshSvg = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4c-4.42 0-8 3.58-8 8H1l4 4 4-4H6c0-3.31 2.69-6 6-6 1.66 0 3.16.67 4.24 1.76l1.42-1.42C16.21 4.9 14.21 4 12 4zm7 4l-4 4h3c0 3.31-2.69 6-6 6-1.66 0-3.16-.67-4.24-1.76l-1.42 1.42C7.79 19.1 9.79 20 12 20c4.42 0 8-3.58 8-8h3l-4-4z"/></svg>`;
  const closeSvg = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.59 12L4.54 5.96l1.42-1.42L12 10.59l6.04-6.05 1.42 1.42L13.41 12l6.05 6.04-1.42 1.42L12 13.41l-6.04 6.05-1.42-1.42L10.59 12z"/></svg>`;

  const renderPopover = () => {
    if (isStale()) return;
    let bodyHtml = "";
    if (state.loading) {
      bodyHtml = `<div class="xsw-list-pop-msg"><span class="xsw-x-spinner"></span></div>`;
    } else if (!state.lists.length) {
      bodyHtml = `<div class="xsw-list-pop-msg">${state.error ? escapeHtml(state.error) : "No lists yet"}</div>`;
    } else {
      bodyHtml = state.lists.map((list) => {
        const checked = state.memberships.has(list.id);
        const busy = state.busyIds.has(list.id);
        return `
          <button type="button" class="xsw-list-pop-item" data-list-id="${escapeHtml(list.id)}" ${busy ? "disabled" : ""}>
            <span class="xsw-list-pop-thumb">${listThumbSvg}</span>
            <span class="xsw-list-pop-info">
              <span class="xsw-list-pop-name-row">
                <span class="xsw-list-pop-name">${escapeHtml(list.name)}</span>
                ${list.mode === "private" ? lockSvg : ""}
              </span>
              <span class="xsw-list-pop-meta">${escapeHtml(formatCount(list.member_count))} members</span>
            </span>
            <span class="xsw-list-pop-check${checked ? " checked" : ""}">${checkSvg}</span>
          </button>`;
      }).join("");
    }

    popover.innerHTML = `
      <div class="xsw-list-pop-head">
        <div class="xsw-list-pop-titles">
          <div class="xsw-list-pop-title">Add/remove from Lists</div>
          <div class="xsw-list-pop-handle">@${escapeHtml(screenName)}</div>
        </div>
        <div class="xsw-list-pop-actions">
          <button type="button" class="xsw-list-pop-icon" data-pop-refresh="1" title="Refresh lists">${refreshSvg}</button>
          <button type="button" class="xsw-list-pop-icon" data-pop-close="1" title="Close">${closeSvg}</button>
        </div>
      </div>
      <div class="xsw-list-pop-body">${bodyHtml}</div>
      ${state.error && state.lists.length ? `<div class="xsw-list-pop-err">${escapeHtml(state.error)}</div>` : ""}
    `;

    positionListPopover(popover, anchorBtn);

    popover.querySelector("[data-pop-close='1']")?.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeListPopover();
    });

    popover.querySelector("[data-pop-refresh='1']")?.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      loadData(true);
    });

    popover.querySelectorAll("[data-list-id]").forEach((itemBtn) => {
      itemBtn.addEventListener("click", async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (isStale()) return;
        const listId = itemBtn.getAttribute("data-list-id");
        if (!listId || state.busyIds.has(listId)) return;

        const wasMember = state.memberships.has(listId);
        state.busyIds.add(listId);
        state.error = "";
        renderPopover();

        try {
          if (wasMember) {
            await removeUserFromList(listId, screenName);
            if (isStale()) return;
            state.memberships.delete(listId);
          } else {
            await addUserToList(listId, screenName);
            if (isStale()) return;
            state.memberships.add(listId);
          }
          const targetList = state.lists.find((l) => l.id === listId);
          if (targetList) {
            targetList.member_count = Math.max(0, targetList.member_count + (wasMember ? -1 : 1));
          }
        } catch (err) {
          if (isStale()) return;
          state.error = String(err?.message || err || "Failed to update list");
        } finally {
          state.busyIds.delete(listId);
          if (!isStale()) renderPopover();
        }
      });
    });
  };

  const loadData = async (forceRefresh = false) => {
    if (isStale()) return;
    state.loading = true;
    state.error = "";
    renderPopover();
    try {
      await ensureMyHandle();
      const [lists, memberships] = await Promise.all([
        fetchOwnedLists(forceRefresh),
        fetchUserListMemberships(screenName)
      ]);
      if (isStale()) return;
      state.lists = lists;
      state.memberships = memberships;
    } catch (err) {
      if (isStale()) return;
      state.error = String(err?.message || err || "Failed to load lists");
    } finally {
      state.loading = false;
      if (!isStale()) renderPopover();
    }
  };

  await loadData(false);
}

function createListButton(screenName) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "xsw-list-btn";
  btn.title = `Add/remove @${screenName} in Lists`;
  btn.innerHTML = `<svg viewBox="0 0 24 24"><path d="M3 5.5A1.5 1.5 0 014.5 4h11a1.5 1.5 0 010 3h-11A1.5 1.5 0 013 5.5zm0 6A1.5 1.5 0 014.5 10h11a1.5 1.5 0 010 3h-11A1.5 1.5 0 013 11.5zm0 6A1.5 1.5 0 014.5 16h7a1.5 1.5 0 010 3h-7A1.5 1.5 0 013 17.5zm15.25-3.25a.75.75 0 011.5 0v2.5h2.5a.75.75 0 010 1.5h-2.5v2.5a.75.75 0 01-1.5 0v-2.5h-2.5a.75.75 0 010-1.5h2.5v-2.5z"/></svg>`;
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    openListPopover(screenName, btn);
  });
  return btn;
}

function createBlockButton(screenName) {
  const blockBtn = document.createElement("button");
  blockBtn.type = "button";
  blockBtn.className = "xsw-block-btn";
  blockBtn.title = `Block @${screenName}`;
  blockBtn.innerHTML = `<svg viewBox="0 0 24 24"><path d="M12 3.75c-4.56 0-8.25 3.69-8.25 8.25s3.69 8.25 8.25 8.25 8.25-3.69 8.25-8.25S16.56 3.75 12 3.75zM2.25 12c0-5.385 4.365-9.75 9.75-9.75s9.75 4.365 9.75 9.75-4.365 9.75-9.75 9.75S2.25 17.385 2.25 12zm4.396-5.304a.75.75 0 011.06 0l10.598 10.598a.75.75 0 01-1.06 1.06L6.646 7.756a.75.75 0 010-1.06z"/></svg>`;
  blockBtn.addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    blockBtn.disabled = true;
    blockBtn.style.opacity = "0.4";
    try {
      await blockUser(screenName);
      if (setMutualStatus(screenName, false)) {
        scheduleTimelineScan();
      }
      const article = blockBtn.closest('[data-testid="tweet"]')
        || blockBtn.closest('div[role="link"][data-href*="/status/"]')
        || blockBtn.closest("article");
      if (article) {
        article._xswOrigStyle = {
          display: article.style.display,
          transition: article.style.transition,
          opacity: article.style.opacity,
          maxHeight: article.style.maxHeight,
          overflow: article.style.overflow,
          padding: article.style.padding,
          margin: article.style.margin
        };
        article.dataset.xswBlockedUser = screenName.toLowerCase();
        article.style.transition = "opacity .3s, max-height .3s";
        article.style.opacity = "0";
        article.style.maxHeight = article.offsetHeight + "px";
        article.style.overflow = "hidden";
        setTimeout(() => {
          if (article.dataset.xswBlockedUser === screenName.toLowerCase()) {
            article.style.maxHeight = "0";
            article.style.padding = "0";
            article.style.margin = "0";
          }
        }, 300);
      }
      showBlockedToast(screenName, article);
    } catch (error) {
      blockBtn.disabled = false;
      blockBtn.style.opacity = "";
      const reason = String(error?.message || error || "Unknown error");
      showErrorToast(`Failed to block @${screenName}: ${reason}`);
      console.warn("[XSweep] Block failed:", error);
    }
  });
  return blockBtn;
}

function findAvatarHostForTweet(container, isLegacy) {
  const selector = isLegacy ? '[data-testid="Tweet-User-Avatar"]' : '[data-post-avatar="true"]';
  const ownerSelector = isLegacy ? '[data-testid="tweet"]' : "article";
  const candidates = container.querySelectorAll(selector);
  for (const el of candidates) {
    if (el.closest(ownerSelector) !== container) continue;
    if (isLegacy && el.closest('[data-testid="quoteTweet"]')) continue;
    const avatarCol = el.parentElement;
    const tweetRow = avatarCol?.parentElement;
    if (!avatarCol || !tweetRow) continue;
    // Only place below avatar when the avatar column sits beside the tweet body & action bar
    // (skips focal status tweets where body text sits directly below the avatar header).
    const actionGroup = tweetRow.querySelector('[role="group"]');
    if (!actionGroup || actionGroup.closest(ownerSelector) !== container) continue;
    return { avatarSlot: el, avatarCol };
  }
  return null;
}

function getEnabledActionsSignature() {
  return `${uiSettings.showBlockButton ? "b" : ""}${uiSettings.showListButton ? "l" : ""}`;
}

function populateActionButtons(container, screenName) {
  if (uiSettings.showBlockButton) {
    container.appendChild(createBlockButton(screenName));
  }
  if (uiSettings.showListButton) {
    container.appendChild(createListButton(screenName));
  }
}

function clearInlineActions(scopeEl) {
  if (!scopeEl) return;
  scopeEl.querySelectorAll(".xsw-inline-actions").forEach((el) => el.remove());
  // Also clean up any legacy un-wrapped inline buttons
  scopeEl.querySelectorAll(".xsw-block-btn, .xsw-list-btn").forEach((el) => {
    if (!el.closest(".xsw-avatar-actions")) el.remove();
  });
}

function ensureAvatarActions(avatarSlot, avatarCol, screenName) {
  const lower = screenName.toLowerCase();
  const sig = getEnabledActionsSignature();
  const layoutClass = uiSettings.avatarLayout === "column" ? "xsw-layout-column" : "xsw-layout-row";
  const expectedClass = `xsw-avatar-actions ${layoutClass}`;
  const existing = avatarCol.querySelector(":scope > .xsw-avatar-actions");

  if (!sig || (runtimeState.myHandle && lower === runtimeState.myHandle)) {
    if (existing) existing.remove();
    return;
  }

  if (existing) {
    if (existing.dataset.xswUser === lower && existing.dataset.xswSig === sig) {
      if (existing.className !== expectedClass) existing.className = expectedClass;
      if (existing.previousElementSibling !== avatarSlot) {
        avatarCol.insertBefore(existing, avatarSlot.nextSibling);
      }
      return;
    }
    existing.remove();
  }

  const actions = document.createElement("div");
  actions.className = expectedClass;
  actions.dataset.xswUser = lower;
  actions.dataset.xswSig = sig;
  populateActionButtons(actions, screenName);
  // Insert directly after avatarSlot in flex flow so any vertical thread line below is pushed down without overlap
  avatarCol.insertBefore(actions, avatarSlot.nextSibling);
}

function isHorizontalContainer(el) {
  if (!el) return false;
  try {
    const cs = getComputedStyle(el);
    if (cs.display === "inline" || cs.display === "inline-block") return true;
    if (cs.display.includes("flex")) {
      return cs.flexDirection === "row" || cs.flexDirection === "row-reverse";
    }
  } catch {
    return true;
  }
  return false;
}

function hasOnlyAnchorChild(parent, anchorEl) {
  if (!parent || !anchorEl) return false;
  for (const child of parent.children) {
    if (child === anchorEl) continue;
    if (child.classList.contains("xsw-mutual-badge") || child.classList.contains("xsw-inline-actions")) continue;
    return false;
  }
  return true;
}

function resolveHorizontalTarget(anchorLink, allowInsideAnchor = false) {
  const parent = anchorLink?.parentElement;
  if (!parent) return null;
  if (isHorizontalContainer(parent)) {
    return { host: parent, after: anchorLink, fixRow: false };
  }
  if (hasOnlyAnchorChild(parent, anchorLink)) {
    return { host: parent, after: anchorLink, fixRow: true };
  }
  if (allowInsideAnchor) {
    const innerRow = [...anchorLink.querySelectorAll("div, span")].find(isHorizontalContainer);
    if (innerRow) return { host: innerRow, after: null, fixRow: false };
  }
  const grand = parent.parentElement;
  if (grand && isHorizontalContainer(grand)) {
    return { host: grand, after: parent, fixRow: false };
  }
  return { host: parent, after: anchorLink, fixRow: false };
}

function ensureInlineActions(hostParent, insertAfterEl, screenName, fixRow = false) {
  const lower = screenName.toLowerCase();
  const sig = getEnabledActionsSignature();
  const existing = hostParent.querySelector(":scope > .xsw-inline-actions");

  if (!sig || (runtimeState.myHandle && lower === runtimeState.myHandle)) {
    if (existing) existing.remove();
    return;
  }

  if (existing) {
    if (existing.dataset.xswUser === lower && existing.dataset.xswSig === sig) {
      if (fixRow) existing.dataset.xswFixRow = "1";
      else delete existing.dataset.xswFixRow;
      if (insertAfterEl && existing.previousElementSibling !== insertAfterEl) {
        hostParent.insertBefore(existing, insertAfterEl.nextSibling);
      }
      return;
    }
    existing.remove();
  }

  const wrap = document.createElement("span");
  wrap.className = "xsw-inline-actions";
  wrap.dataset.xswUser = lower;
  wrap.dataset.xswSig = sig;
  if (fixRow) wrap.dataset.xswFixRow = "1";
  populateActionButtons(wrap, screenName);
  if (insertAfterEl && insertAfterEl.parentElement === hostParent) {
    hostParent.insertBefore(wrap, insertAfterEl.nextSibling);
  } else {
    hostParent.appendChild(wrap);
  }
}

function findXWebInlineInsertTarget(group, fallbackLink) {
  // Prefer appending right after the timestamp link inside its span so icons sit at the end of the header row
  // without triggering .x-middot-group's middot separator.
  const directChildren = [...group.children];
  for (let i = directChildren.length - 1; i >= 0; i -= 1) {
    const child = directChildren[i];
    if (child.tagName === "SPAN") {
      const timeLink = child.querySelector('a[href*="/status/"]');
      if (timeLink && timeLink.parentElement === child) {
        return { parent: child, after: timeLink };
      }
    }
  }
  return fallbackLink?.parentElement ? { parent: fallbackLink.parentElement, after: fallbackLink } : null;
}

const MAX_MUTUAL_CACHE = 6000;
const MUTUAL_ARROWS_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10h12l-3.5-3.5"/><path d="M17 14H5l3.5 3.5"/></svg>';
const mutualUsersCache = new Map();

function formatMutualLabel() {
  const locale = getViewsLocale();
  if (locale === "zh-TW") return "互相關注";
  if (locale === "zh-CN") return "互关";
  return "Mutual follow";
}

function setMutualStatus(screenName, isMutual) {
  const key = String(screenName || "").trim().replace(/^@+/, "").toLowerCase();
  if (!/^[A-Za-z0-9_]{1,15}$/.test(key)) return false;
  const val = Boolean(isMutual);
  if (mutualUsersCache.get(key) === val) return false;
  mutualUsersCache.set(key, val);
  if (mutualUsersCache.size > MAX_MUTUAL_CACHE) {
    let removed = 0;
    for (const k of mutualUsersCache.keys()) {
      mutualUsersCache.delete(k);
      removed += 1;
      if (removed >= 1000) break;
    }
  }
  return true;
}

function createMutualBadge(screenName) {
  const badge = document.createElement("span");
  badge.className = "xsw-mutual-badge";
  badge.dataset.xswMutualUser = screenName.toLowerCase();
  const label = formatMutualLabel();
  badge.title = label;
  badge.setAttribute("aria-label", label);
  badge.innerHTML = MUTUAL_ARROWS_SVG;
  return badge;
}

function syncMutualBadgeInContainer(scopeEl, insertHost, insertAfterEl, screenName, fixRow = false) {
  const lower = screenName.toLowerCase();
  const existing = scopeEl.querySelector(".xsw-mutual-badge");
  const isMutual =
    uiSettings.showMutualBadge &&
    !(runtimeState.myHandle && lower === runtimeState.myHandle) &&
    mutualUsersCache.get(lower) === true;

  if (!isMutual) {
    if (existing) existing.remove();
    return;
  }

  if (existing) {
    if (existing.dataset.xswMutualUser === lower) {
      if (fixRow) existing.dataset.xswFixRow = "1";
      else delete existing.dataset.xswFixRow;
      return;
    }
    existing.remove();
  }

  if (!insertHost) return;
  const badge = createMutualBadge(screenName);
  if (fixRow) badge.dataset.xswFixRow = "1";
  if (insertAfterEl && insertAfterEl.parentElement === insertHost) {
    insertHost.insertBefore(badge, insertAfterEl.nextSibling);
  } else {
    insertHost.appendChild(badge);
  }
}

function clearHomeTimelineInjections() {
  closeListPopover();
  if (!hasInjectedHomeUi) return;
  document
    .querySelectorAll(
      ".xsw-avatar-actions, .xsw-inline-actions, .xsw-mutual-badge, .xsw-profile-list-btn, .xsw-block-btn, .xsw-list-btn, .xsw-views-wrap"
    )
    .forEach((el) => el.remove());
  hasInjectedHomeUi = false;
}

function injectBlockButtons() {
  ensureStyles();
  if (!shouldInjectHomeTimeline()) {
    clearHomeTimelineInjections();
    return;
  }
  const preferBelowAvatar = uiSettings.actionPosition === "below-avatar";
  const anyTweetAction = uiSettings.showBlockButton || uiSettings.showListButton;
  const sig = getEnabledActionsSignature();
  let hasMissingRelation = false;
  let injectedAny = false;

  // 1a. Legacy tweets ([data-testid="tweet"] + [data-testid="User-Name"])
  const legacyTweets = document.querySelectorAll('[data-testid="tweet"]');
  for (const tweet of legacyTweets) {
    if (tweet.closest('[data-testid="placementTracking"]')) continue;

    const avatarHost = findAvatarHostForTweet(tweet, true);
    const userNameEls = tweet.querySelectorAll('[data-testid="User-Name"]');

    if (!anyTweetAction) {
      avatarHost?.avatarCol.querySelector(":scope > .xsw-avatar-actions")?.remove();
      userNameEls.forEach((el) => clearInlineActions(el));
    }

    let handledMainAvatar = false;
    let mainAuthorChecked = false;
    for (const userNameEl of userNameEls) {
      const profileLinks = [...userNameEl.querySelectorAll('a[href^="/"][role="link"]')].filter((a) => {
        const h = a.getAttribute("href") || "";
        return /^\/([A-Za-z0-9_]{1,15})$/.test(h);
      });
      if (!profileLinks.length) continue;
      const nameLink = profileLinks.find((a) => !textOf(a).startsWith("@")) || profileLinks[0];
      const match = (nameLink.getAttribute("href") || "").match(/^\/([A-Za-z0-9_]{1,15})$/);
      if (!match) continue;
      const screenName = match[1];
      const lower = screenName.toLowerCase();
      const isQuote = Boolean(userNameEl.closest('[data-testid="quoteTweet"]'));

      if (!isQuote && !mainAuthorChecked) {
        mainAuthorChecked = true;
        if (tweet.dataset.xswBlockedUser && tweet.dataset.xswBlockedUser !== lower) {
          restoreBlockedTweet(tweet);
        }
      }

      if (uiSettings.showMutualBadge) {
        if (!mutualUsersCache.has(lower) && lower !== runtimeState.myHandle) {
          hasMissingRelation = true;
        }
        const existingBadge = userNameEl.querySelector(".xsw-mutual-badge");
        const shouldShowMutual =
          !(runtimeState.myHandle && lower === runtimeState.myHandle) &&
          mutualUsersCache.get(lower) === true;
        if (shouldShowMutual) {
          injectedAny = true;
          if (!existingBadge || existingBadge.dataset.xswMutualUser !== lower) {
            const mutualTarget = resolveHorizontalTarget(nameLink, true);
            if (mutualTarget) {
              syncMutualBadgeInContainer(userNameEl, mutualTarget.host, mutualTarget.after, screenName, mutualTarget.fixRow);
            }
          }
        } else if (existingBadge) {
          existingBadge.remove();
        }
      }

      if (!anyTweetAction) continue;
      const isOwnTweet = Boolean(runtimeState.myHandle && lower === runtimeState.myHandle);
      if (!isOwnTweet) injectedAny = true;

      if (!isQuote && avatarHost && preferBelowAvatar && !handledMainAvatar) {
        handledMainAvatar = true;
        const existingAvatar = avatarHost.avatarCol.querySelector(":scope > .xsw-avatar-actions");
        if (
          !isOwnTweet &&
          existingAvatar &&
          existingAvatar.dataset.xswUser === lower &&
          existingAvatar.dataset.xswSig === sig &&
          existingAvatar.previousElementSibling === avatarHost.avatarSlot
        ) {
          const expectedClass = `xsw-avatar-actions ${uiSettings.avatarLayout === "column" ? "xsw-layout-column" : "xsw-layout-row"}`;
          if (existingAvatar.className !== expectedClass) existingAvatar.className = expectedClass;
          continue;
        }
        clearInlineActions(userNameEl);
        ensureAvatarActions(avatarHost.avatarSlot, avatarHost.avatarCol, screenName);
        continue;
      }

      if (!isQuote && avatarHost && !preferBelowAvatar) {
        avatarHost.avatarCol.querySelector(":scope > .xsw-avatar-actions")?.remove();
      }

      const existingInline = userNameEl.querySelector(".xsw-inline-actions");
      if (!isOwnTweet && existingInline && existingInline.dataset.xswUser === lower && existingInline.dataset.xswSig === sig) {
        continue;
      }
      const lastLink = [...userNameEl.querySelectorAll('a[role="link"]')].pop();
      const inlineTarget = lastLink ? resolveHorizontalTarget(lastLink, false) : null;
      if (!inlineTarget) continue;
      ensureInlineActions(inlineTarget.host, inlineTarget.after, screenName, inlineTarget.fixRow);
    }
  }

  // 1b. New x-web tweets (<article> with .x-middot-group author headers)
  const articles = document.querySelectorAll("article");
  for (const article of articles) {
    if (article.closest('[data-testid="tweet"], [data-testid="placementTracking"]')) continue;

    const avatarHost = findAvatarHostForTweet(article, false);
    const headerGroups = [...article.querySelectorAll(".x-middot-group")]
      .filter((g) => g.closest("article") === article);

    if (!anyTweetAction) {
      avatarHost?.avatarCol.querySelector(":scope > .xsw-avatar-actions")?.remove();
      headerGroups.forEach((g) => clearInlineActions(g));
    }

    let handledMainAvatar = false;
    let mainAuthorChecked = false;
    for (const group of headerGroups) {
      const profileLinks = [...group.querySelectorAll('a[href^="/"]')].filter((a) => {
        const h = a.getAttribute("href") || "";
        return /^\/([A-Za-z0-9_]{1,15})$/.test(h) && !a.querySelector("img");
      });
      if (!profileLinks.length) continue;
      const anchorLink = profileLinks.find((a) => textOf(a).startsWith("@")) || profileLinks[profileLinks.length - 1];
      const nameLink = profileLinks.find((a) => !textOf(a).startsWith("@")) || profileLinks[0];
      const match = (anchorLink.getAttribute("href") || "").match(/^\/([A-Za-z0-9_]{1,15})$/);
      if (!match) continue;
      const screenName = match[1];
      const lower = screenName.toLowerCase();

      if (!mainAuthorChecked) {
        mainAuthorChecked = true;
        if (article.dataset.xswBlockedUser && article.dataset.xswBlockedUser !== lower) {
          restoreBlockedTweet(article);
        }
      }

      if (uiSettings.showMutualBadge) {
        if (!mutualUsersCache.has(lower) && lower !== runtimeState.myHandle) {
          hasMissingRelation = true;
        }
        const existingBadge = group.querySelector(".xsw-mutual-badge");
        const shouldShowMutual =
          !(runtimeState.myHandle && lower === runtimeState.myHandle) &&
          mutualUsersCache.get(lower) === true;
        if (shouldShowMutual) {
          injectedAny = true;
          if (!existingBadge || existingBadge.dataset.xswMutualUser !== lower) {
            const nameWrap = nameLink.parentElement;
            if (nameWrap && nameWrap.tagName === "SPAN" && isHorizontalContainer(nameWrap)) {
              syncMutualBadgeInContainer(group, nameWrap, null, screenName, false);
            } else {
              const mutualTarget = resolveHorizontalTarget(nameLink, true);
              if (mutualTarget) {
                syncMutualBadgeInContainer(group, mutualTarget.host, mutualTarget.after, screenName, mutualTarget.fixRow);
              }
            }
          }
        } else if (existingBadge) {
          existingBadge.remove();
        }
      }

      if (!anyTweetAction) continue;
      const isOwnTweet = Boolean(runtimeState.myHandle && lower === runtimeState.myHandle);
      if (!isOwnTweet) injectedAny = true;

      if (avatarHost && preferBelowAvatar && !handledMainAvatar) {
        handledMainAvatar = true;
        const existingAvatar = avatarHost.avatarCol.querySelector(":scope > .xsw-avatar-actions");
        if (
          !isOwnTweet &&
          existingAvatar &&
          existingAvatar.dataset.xswUser === lower &&
          existingAvatar.dataset.xswSig === sig &&
          existingAvatar.previousElementSibling === avatarHost.avatarSlot
        ) {
          const expectedClass = `xsw-avatar-actions ${uiSettings.avatarLayout === "column" ? "xsw-layout-column" : "xsw-layout-row"}`;
          if (existingAvatar.className !== expectedClass) existingAvatar.className = expectedClass;
          continue;
        }
        clearInlineActions(group);
        ensureAvatarActions(avatarHost.avatarSlot, avatarHost.avatarCol, screenName);
        continue;
      }

      if (avatarHost && !preferBelowAvatar) {
        avatarHost.avatarCol.querySelector(":scope > .xsw-avatar-actions")?.remove();
      }

      const existingInline = group.querySelector(".xsw-inline-actions");
      if (!isOwnTweet && existingInline && existingInline.dataset.xswUser === lower && existingInline.dataset.xswSig === sig) {
        continue;
      }
      const target = findXWebInlineInsertTarget(group, anchorLink);
      if (!target) continue;
      const inlineTarget = isHorizontalContainer(target.parent)
        ? { host: target.parent, after: target.after, fixRow: false }
        : resolveHorizontalTarget(target.after, false);
      if (!inlineTarget) continue;
      ensureInlineActions(inlineTarget.host, inlineTarget.after, screenName, inlineTarget.fixRow);
    }
  }

  if (injectedAny) hasInjectedHomeUi = true;
  if (hasMissingRelation) {
    requestViewsProbe([]);
  }
}

// ─── Timeline View Counts ────────────────────────────

const MAX_VIEWS_CACHE = 6000;
const STATUS_HREF_RE = /^\/(?:[^/]+\/status|i\/web\/status)\/(\d{5,25})(?:$|[/?#])/;
const STATUS_SUBPATH_IGNORE_RE = /\/status\/\d+\/(?:photo|video|analytics|quotes|likes|retweets|hidden)/;
const ARIA_VIEWS_BEFORE_RE = /(\d[\d,.\u00a0\s]*)\s*(Tsd\.?|mil|[kKmMbB]|万|萬|亿|億|千)?\s*(?:views?|次观看|次查看|次觀看|次瀏覽|浏览|瀏覽|件の表示|表示|visualizaciones|vues|Mal angezeigt|Aufrufe|visualizações|visualizzazioni|görüntülenme|просмотр(?:ов|а)?)/i;
const ARIA_VIEWS_AFTER_RE = /조회\s*(\d[\d,.\u00a0\s]*)\s*([kKmMbB]|만|억|천)?/i;
const NATIVE_VIEWS_ARIA_RE = /(?:view\s+post\s+analytics|post\s+analytics|\bviews?\b|查看帖子分析|帖子分析|次观看|次查看|次觀看|次瀏覽|件の表示|조회|visualizaciones|Aufrufe|visualizações|görüntülenme)/i;
const BAR_CHART_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.75 21V3h2v18h-2zM18 21V8.5h2V21h-2zM4 21l.004-10h2L6 21H4zm9.248 0v-7h2v7h-2z"></path></svg>';

const tweetViewsCache = new Map();
let cachedViewsLocale = "";
let cachedCompactFormatter = null;
let lastViewsProbeAt = 0;

function getViewsLocale() {
  const raw = String(document.documentElement?.lang || navigator.language || "en").trim();
  const lower = raw.toLowerCase();
  if (lower === "zh" || lower.startsWith("zh-cn") || lower.startsWith("zh-hans") || lower.startsWith("zh-sg")) {
    return "zh-CN";
  }
  if (lower.startsWith("zh-tw") || lower.startsWith("zh-hk") || lower.startsWith("zh-mo") || lower.startsWith("zh-hant")) {
    return "zh-TW";
  }
  return raw || "en";
}

function formatViewsCompact(count) {
  const n = Number(count);
  if (!Number.isFinite(n) || n < 0) return "";
  const locale = getViewsLocale();
  if (locale !== cachedViewsLocale || !cachedCompactFormatter) {
    cachedViewsLocale = locale;
    try {
      cachedCompactFormatter = new Intl.NumberFormat(locale, {
        notation: "compact",
        maximumFractionDigits: 1
      });
    } catch {
      cachedCompactFormatter = new Intl.NumberFormat("en", {
        notation: "compact",
        maximumFractionDigits: 1
      });
    }
  }
  return cachedCompactFormatter.format(n);
}

function formatViewsLabel(count) {
  const n = Number(count);
  const locale = getViewsLocale();
  let formatted;
  try {
    formatted = n.toLocaleString(locale);
  } catch {
    formatted = n.toLocaleString();
  }
  if (locale === "zh-TW") return `${formatted} 次觀看`;
  if (locale === "zh-CN") return `${formatted} 次观看`;
  return `${formatted} ${n === 1 ? "view" : "views"}`;
}

function setTweetViewCount(id, count) {
  const key = String(id || "").trim();
  const num = Number(count);
  if (!/^\d{5,25}$/.test(key) || !Number.isFinite(num) || num < 0) return false;
  const intVal = Math.floor(num);
  if (tweetViewsCache.get(key) === intVal) return false;
  tweetViewsCache.set(key, intVal);
  if (tweetViewsCache.size > MAX_VIEWS_CACHE) {
    let removed = 0;
    for (const k of tweetViewsCache.keys()) {
      tweetViewsCache.delete(k);
      removed += 1;
      if (removed >= 1000) break;
    }
  }
  return true;
}

function parseViewsFromAriaLabel(label) {
  if (!label) return null;
  const match = label.match(ARIA_VIEWS_BEFORE_RE) || label.match(ARIA_VIEWS_AFTER_RE);
  if (!match) return null;
  const suffix = String(match[2] || "").trim().toLowerCase().replace(/\.$/, "");
  const multipliers = {
    k: 1e3,
    tsd: 1e3,
    mil: 1e3,
    m: 1e6,
    b: 1e9,
    千: 1e3,
    천: 1e3,
    万: 1e4,
    萬: 1e4,
    만: 1e4,
    亿: 1e8,
    億: 1e8,
    억: 1e8
  };
  const mult = multipliers[suffix] || 1;
  if (mult > 1) {
    let cleaned = match[1].trim().replace(/[\s\u00a0]/g, "");
    const hasComma = cleaned.includes(",");
    const hasDot = cleaned.includes(".");
    if (hasComma && hasDot) {
      // Whichever separator appears last is the decimal mark
      if (cleaned.lastIndexOf(",") > cleaned.lastIndexOf(".")) {
        cleaned = cleaned.replace(/\./g, "").replace(",", ".");
      } else {
        cleaned = cleaned.replace(/,/g, "");
      }
    } else if (hasComma) {
      // European decimal comma (e.g. "1,5k" -> 1.5 * 1000 = 1500), unless clearly 3-digit grouping ("1,234k")
      if (/^\d{1,3}(?:,\d{3})+$/.test(cleaned)) {
        cleaned = cleaned.replace(/,/g, "");
      } else {
        cleaned = cleaned.replace(",", ".");
      }
    }
    const num = Number(cleaned);
    if (!Number.isFinite(num) || num < 0) return null;
    const scaled = Math.round(num * mult);
    return Number.isSafeInteger(scaled) ? scaled : null;
  }
  // Strip thousands separators (spaces, NBSP, commas, or dots followed by 3-digit groups)
  const digits = match[1].replace(/[\s,\u00a0]/g, "").replace(/\.(?=\d{3}(?!\d))/g, "");
  if (!/^\d+$/.test(digits)) return null;
  const n = Number(digits);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseStatusIdFromHref(href) {
  if (!href) return "";
  let path = String(href).trim();
  if (path.startsWith("http://") || path.startsWith("https://")) {
    try {
      path = new URL(path).pathname;
    } catch {
      return "";
    }
  }
  if (STATUS_SUBPATH_IGNORE_RE.test(path)) return "";
  const match = path.match(STATUS_HREF_RE);
  return match ? match[1] : "";
}

function findActionBarAndLikeSlot(article) {
  const groups = article.querySelectorAll('[role="group"]');
  for (const group of groups) {
    const owner = group.closest('article, [data-testid="tweet"]');
    if (owner && owner !== article) continue;
    const likeEl =
      group.querySelector('[data-engagement-action="like"]') ||
      group.querySelector('[data-testid="like"], [data-testid="unlike"]') ||
      group.querySelector('svg use[href="#icon-heart"], svg use[href="#icon-heart-filled"], svg use[xlink\\:href="#icon-heart"], svg use[xlink\\:href="#icon-heart-filled"]')?.closest("button");
    if (!likeEl) continue;

    let likeSlot = likeEl;
    while (likeSlot && likeSlot.parentElement !== group) {
      likeSlot = likeSlot.parentElement;
    }
    if (likeSlot && likeSlot.parentElement === group) {
      return { actionGroup: group, likeSlot };
    }
  }
  return null;
}

function extractTweetIdFromArticle(article, actionGroup) {
  // 1. New x-web header timestamp link inside first .x-middot-group (always main tweet, never quote)
  const headerGroups = article.querySelectorAll(".x-middot-group");
  for (const headerGroup of headerGroups) {
    const owner = headerGroup.closest('article, [data-testid="tweet"]');
    if (owner && owner !== article) continue;
    const statusLinks = headerGroup.querySelectorAll('a[href*="/status/"]');
    for (const link of statusLinks) {
      const id = parseStatusIdFromHref(link.getAttribute("href"));
      if (id) return id;
    }
  }

  // 2. Legacy X timestamp link (<a href="/user/status/id"><time>...</time></a>)
  const times = article.querySelectorAll("time");
  for (const timeEl of times) {
    const owner = timeEl.closest('article, [data-testid="tweet"]');
    if (owner && owner !== article) continue;
    const link = timeEl.closest('a[href*="/status/"]');
    if (!link) continue;
    const quoteAncestor = link.closest('[data-testid="quoteTweet"]');
    if (quoteAncestor && article.contains(quoteAncestor)) continue;
    const id = parseStatusIdFromHref(link.getAttribute("href"));
    if (id) return id;
  }

  // 3. New x-web card wrapper [data-href*="/status/"] that wraps the action bar (never a quote card)
  const ancestorCard = article.closest('[data-href*="/status/"]');
  if (ancestorCard) {
    const id = parseStatusIdFromHref(ancestorCard.getAttribute("data-href"));
    if (id) return id;
  }
  if (actionGroup) {
    let cur = actionGroup.parentElement;
    while (cur && article.contains(cur)) {
      const dataHref = cur.getAttribute("data-href");
      if (dataHref && dataHref.includes("/status/")) {
        const id = parseStatusIdFromHref(dataHref);
        if (id) return id;
      }
      cur = cur.parentElement;
    }
  }

  // 4. Fallback: first non-quoted status link in the article
  const allLinks = article.querySelectorAll('a[href*="/status/"]');
  for (const link of allLinks) {
    const owner = link.closest('article, [data-testid="tweet"]');
    if (owner && owner !== article) continue;
    const quoteAncestor = link.closest('[data-testid="quoteTweet"]');
    if (quoteAncestor && article.contains(quoteAncestor)) continue;
    const nestedCard = link.closest('[data-href*="/status/"]');
    if (nestedCard && article.contains(nestedCard) && actionGroup && !nestedCard.contains(actionGroup)) {
      continue;
    }
    const id = parseStatusIdFromHref(link.getAttribute("href"));
    if (id) return id;
  }

  return "";
}

function isElementActuallyVisible(el) {
  if (!el || !el.isConnected) return false;
  if (el.hidden || el.style.display === "none" || el.style.visibility === "hidden") return false;
  try {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  } catch {
    return true;
  }
}

function hasNativeViewsButton(actionGroup) {
  const analyticsLink = actionGroup.querySelector('a[href$="/analytics"]');
  if (analyticsLink && !analyticsLink.closest(".xsw-views-wrap") && isElementActuallyVisible(analyticsLink)) {
    return true;
  }

  const barChartUses = actionGroup.querySelectorAll('svg use[href="#icon-bar-chart"], svg use[xlink\\:href="#icon-bar-chart"]');
  for (const useEl of barChartUses) {
    if (useEl.closest(".xsw-views-wrap")) continue;
    const host = useEl.closest("button, a, [data-engagement-action]") || useEl.closest("svg");
    if (isElementActuallyVisible(host)) {
      return true;
    }
  }

  const controls = actionGroup.querySelectorAll("button, a");
  for (const ctrl of controls) {
    if (ctrl.closest(".xsw-views-wrap")) continue;
    if (!isElementActuallyVisible(ctrl)) continue;
    const action = ctrl.getAttribute("data-engagement-action") || ctrl.closest("[data-engagement-action]")?.getAttribute("data-engagement-action") || "";
    if (action === "reply" || action === "retweet" || action === "like" || action === "bookmark" || action === "share") {
      continue;
    }
    const label = ctrl.getAttribute("aria-label") || "";
    if (label && NATIVE_VIEWS_ARIA_RE.test(label)) {
      return true;
    }
  }

  return false;
}

function createViewsSlot(tweetId, count, themeClass) {
  const wrap = document.createElement("div");
  wrap.className = `min-w-0 flex-1 xsw-views-wrap ${themeClass}`;
  wrap.dataset.xswViews = "1";
  wrap.dataset.xswTweetId = tweetId;
  wrap.dataset.xswCount = String(count);

  const label = formatViewsLabel(count);
  const btn = document.createElement("span");
  btn.className = "xsw-views-btn";
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.innerHTML = `${BAR_CHART_SVG}<span class="xsw-views-count" dir="ltr">${escapeHtml(formatViewsCompact(count))}</span>`;

  wrap.appendChild(btn);
  return wrap;
}

function updateViewsSlot(wrap, tweetId, count, themeClass) {
  const expectedClass = `min-w-0 flex-1 xsw-views-wrap ${themeClass}`;
  if (wrap.className !== expectedClass) {
    wrap.className = expectedClass;
  }
  if (wrap.dataset.xswTweetId === tweetId && wrap.dataset.xswCount === String(count)) {
    return;
  }
  wrap.dataset.xswTweetId = tweetId;
  wrap.dataset.xswCount = String(count);
  const label = formatViewsLabel(count);
  const btn = wrap.querySelector(".xsw-views-btn");
  if (btn) {
    btn.title = label;
    btn.setAttribute("aria-label", label);
  }
  const countEl = wrap.querySelector(".xsw-views-count");
  if (countEl) {
    countEl.textContent = formatViewsCompact(count);
  }
}

function requestViewsSnapshot() {
  try {
    window.postMessage({ type: "XSWEEP_VIEWS_REQUEST_SNAPSHOT" }, window.location.origin);
  } catch {
    // Ignore
  }
}

function requestViewsProbe(missingIds) {
  const now = Date.now();
  if (now - lastViewsProbeAt < 600) return;
  lastViewsProbeAt = now;
  try {
    window.postMessage(
      {
        type: "XSWEEP_VIEWS_PROBE_DOM",
        missingIds: Array.isArray(missingIds) ? missingIds.slice(0, 40) : []
      },
      window.location.origin
    );
  } catch {
    // Ignore
  }
}

function injectViewCounts() {
  ensureStyles();
  if (!shouldInjectHomeTimeline() || !uiSettings.showViewCounts) {
    if (hasInjectedHomeUi) {
      document.querySelectorAll(".xsw-views-wrap").forEach((el) => el.remove());
    }
    return;
  }
  const candidates = document.querySelectorAll('article, [data-testid="tweet"], div[role="article"]');
  if (!candidates.length) return;

  const seen = new Set();
  const seenGroups = new Set();
  const themeClass = detectXTheme();
  const missingIds = [];

  for (const node of candidates) {
    if (seen.has(node)) continue;
    seen.add(node);

    const found = findActionBarAndLikeSlot(node);
    if (!found) continue;
    const { actionGroup, likeSlot } = found;
    if (seenGroups.has(actionGroup)) continue;
    seenGroups.add(actionGroup);
    const existing = actionGroup.querySelector(":scope > .xsw-views-wrap");

    const tweetId = extractTweetIdFromArticle(node, actionGroup);
    if (!tweetId) {
      if (existing) existing.remove();
      continue;
    }

    let count = tweetViewsCache.get(tweetId);
    if (count === undefined) {
      const ariaCount = parseViewsFromAriaLabel(actionGroup.getAttribute("aria-label"));
      if (ariaCount !== null) {
        setTweetViewCount(tweetId, ariaCount);
        count = ariaCount;
      }
    }

    // Fast path: skip expensive layout checks when existing slot is already up to date
    // and no native views/analytics control has appeared in the action bar
    if (
      existing &&
      count !== undefined &&
      existing.dataset.xswTweetId === tweetId &&
      existing.dataset.xswCount === String(count) &&
      existing.previousElementSibling === likeSlot &&
      !actionGroup.querySelector('a[href$="/analytics"], svg use[href="#icon-bar-chart"], svg use[xlink\\:href="#icon-bar-chart"]')
    ) {
      const expectedClass = `min-w-0 flex-1 xsw-views-wrap ${themeClass}`;
      if (existing.className !== expectedClass) {
        existing.className = expectedClass;
      }
      hasInjectedHomeUi = true;
      continue;
    }

    if (hasNativeViewsButton(actionGroup)) {
      if (existing) existing.remove();
      continue;
    }

    if (count === undefined) {
      if (existing && existing.dataset.xswTweetId !== tweetId) {
        existing.remove();
      }
      missingIds.push(tweetId);
      continue;
    }

    hasInjectedHomeUi = true;
    if (existing) {
      updateViewsSlot(existing, tweetId, count, themeClass);
      if (existing.previousElementSibling !== likeSlot) {
        actionGroup.insertBefore(existing, likeSlot.nextSibling);
      }
    } else {
      const slot = createViewsSlot(tweetId, count, themeClass);
      actionGroup.insertBefore(slot, likeSlot.nextSibling);
    }
  }

  if (missingIds.length) {
    requestViewsProbe(missingIds);
  }
}

window.addEventListener("message", (event) => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  const type = event.data?.type;
  if (type === "XSWEEP_VIEWS_DATA") {
    const views = event.data.views;
    if (!views || typeof views !== "object") return;
    let changed = false;
    for (const [id, count] of Object.entries(views)) {
      if (setTweetViewCount(id, count)) {
        changed = true;
      }
    }
    if (changed && shouldInjectHomeTimeline()) {
      scheduleTimelineScan();
    }
  } else if (type === "XSWEEP_RELATIONS_DATA") {
    const mutuals = event.data.mutuals;
    if (!mutuals || typeof mutuals !== "object") return;
    let changed = false;
    for (const [handle, isMutual] of Object.entries(mutuals)) {
      if (setMutualStatus(handle, isMutual)) {
        changed = true;
      }
    }
    if (changed && shouldInjectHomeTimeline()) {
      scheduleTimelineScan();
    }
  }
});

function scheduleTimelineScan() {
  if (extensionInvalidated || timelineScanRaf) return;
  timelineScanRaf = requestAnimationFrame(() => {
    timelineScanRaf = 0;
    if (!isExtensionValid()) return;
    try {
      injectBlockButtons();
    } catch {
      // Never let block/list injection block view count rendering
    }
    try {
      injectViewCounts();
    } catch {
      // Ignore transient DOM errors during React hydration
    }
  });
}

function isOwnInjectedNode(node) {
  if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
  if (node.id && (node.id.startsWith("xcleaner-") || node.id.startsWith("xsw-"))) return true;
  if (typeof node.className === "string" && /(?:^|\s)xsw-/.test(node.className)) return true;
  return false;
}

const timelineObserver = new MutationObserver((mutations) => {
  if (extensionInvalidated) return;
  let hasExternalChange = false;
  for (let i = 0; i < mutations.length; i += 1) {
    const m = mutations[i];
    if (m.type !== "childList") {
      hasExternalChange = true;
      break;
    }
    let onlyOwn = true;
    for (let j = 0; j < m.addedNodes.length; j += 1) {
      if (!isOwnInjectedNode(m.addedNodes[j])) {
        onlyOwn = false;
        break;
      }
    }
    if (onlyOwn) {
      for (let j = 0; j < m.removedNodes.length; j += 1) {
        if (!isOwnInjectedNode(m.removedNodes[j])) {
          onlyOwn = false;
          break;
        }
      }
    }
    if (!onlyOwn) {
      hasExternalChange = true;
      break;
    }
  }
  if (hasExternalChange) {
    scheduleTimelineScan();
  }
});
const themeObserver = new MutationObserver(() => {
  if (!extensionInvalidated) syncThemeClasses();
});
function startTimelineObserver() {
  if (!isExtensionValid()) return;
  if (document.documentElement) {
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style", "class"] });
  }
  if (document.body) {
    timelineObserver.observe(document.body, { childList: true, subtree: true });
    scheduleTimelineScan();
  } else {
    document.addEventListener("DOMContentLoaded", () => {
      if (!isExtensionValid()) return;
      timelineObserver.observe(document.body, { childList: true, subtree: true });
      requestViewsSnapshot();
      scheduleTimelineScan();
    }, { once: true });
  }
}
startTimelineObserver();
requestViewsSnapshot();

// ─── Init ────────────────────────────────────────────

try {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (!isExtensionValid() || areaName !== "local" || !changes?.[UI_SETTINGS_KEY]) return;
    const prev = { ...uiSettings };
    uiSettings = normalizeUiSettings(changes[UI_SETTINGS_KEY].newValue);
    applyUiSettingsLive(prev);
    if (ui.root) {
      renderPanel().catch(() => { });
    }
  });
} catch (err) {
  if (isContextInvalidatedError(err)) handleExtensionInvalidated();
}

window.addEventListener("popstate", () => {
  refreshContext().catch(() => {});
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    refreshContext().catch(() => {});
  }
});

(async () => {
  try {
    await loadUiSettings();
    scheduleTimelineScan();
  } catch {
    // Ignore storage read failure on init
  }
})();
loadMyHandle().catch(() => { });
requestAuthHeaders().catch(() => false);
refreshContext().catch(() => {});
refreshIntervalId = setInterval(() => {
  refreshContext().catch(() => {});
}, 1200);
