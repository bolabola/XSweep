const SESSION_AUTH_KEY = "xsweep_auth_session_v1";
const X_URL_RE = /^https:\/\/(x|twitter)\.com\//i;
const BEARER_RE = /^Bearer\s+\S+/i;
const MAX_BY_TAB_ENTRIES = 50;

const authState = {
  shared: { authToken: "", csrfToken: "", capturedAt: 0 },
  byTab: Object.create(null),
  graphqlQueries: Object.create(null)
};

function pruneByTab() {
  const keys = Object.keys(authState.byTab);
  if (keys.length <= MAX_BY_TAB_ENTRIES) return;
  keys.sort((a, b) => Number(authState.byTab[a]?.capturedAt || 0) - Number(authState.byTab[b]?.capturedAt || 0));
  const removeCount = keys.length - MAX_BY_TAB_ENTRIES;
  for (let i = 0; i < removeCount; i += 1) {
    delete authState.byTab[keys[i]];
  }
}

let sessionLoaded = false;
let sessionLoadPromise = null;
let persistTimer = null;

function ensureSessionLoaded() {
  if (sessionLoaded) return Promise.resolve();
  if (sessionLoadPromise) return sessionLoadPromise;

  sessionLoadPromise = (async () => {
    try {
      if (chrome.storage?.session) {
        const stored = await chrome.storage.session.get(SESSION_AUTH_KEY);
        const saved = stored?.[SESSION_AUTH_KEY];
        if (saved && typeof saved === "object") {
          if (saved.shared && typeof saved.shared === "object") {
            authState.shared = {
              authToken: typeof saved.shared.authToken === "string" && BEARER_RE.test(saved.shared.authToken) ? saved.shared.authToken : "",
              csrfToken: typeof saved.shared.csrfToken === "string" ? saved.shared.csrfToken : "",
              capturedAt: Number(saved.shared.capturedAt || 0)
            };
          }
          if (saved.byTab && typeof saved.byTab === "object") {
            for (const [k, v] of Object.entries(saved.byTab)) {
              if (!v || typeof v !== "object") continue;
              authState.byTab[k] = {
                authToken: typeof v.authToken === "string" && BEARER_RE.test(v.authToken) ? v.authToken : "",
                csrfToken: typeof v.csrfToken === "string" ? v.csrfToken : "",
                capturedAt: Number(v.capturedAt || 0),
                incognito: Boolean(v.incognito)
              };
            }
            pruneByTab();
          }
          if (saved.graphqlQueries && typeof saved.graphqlQueries === "object") {
            for (const [k, v] of Object.entries(saved.graphqlQueries)) {
              if (typeof v === "string") authState.graphqlQueries[k] = v;
            }
          }
        }
      }
    } catch {
      // Ignore session storage errors
    } finally {
      sessionLoaded = true;
    }
  })();

  return sessionLoadPromise;
}

function schedulePersistSession() {
  if (!chrome.storage?.session) return;
  if (persistTimer !== null) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    chrome.storage.session
      .set({
        [SESSION_AUTH_KEY]: {
          shared: authState.shared,
          byTab: authState.byTab,
          graphqlQueries: authState.graphqlQueries
        }
      })
      .catch(() => {});
  }, 100);
}

const tabIncognitoCache = new Map();

async function getTabIncognito(tabId) {
  if (typeof tabId !== "number" || tabId < 0) return null;
  if (tabIncognitoCache.has(tabId)) return tabIncognitoCache.get(tabId);
  try {
    const tab = await chrome.tabs.get(tabId);
    const isIncognito = Boolean(tab?.incognito);
    tabIncognitoCache.set(tabId, isIncognito);
    return isIncognito;
  } catch {
    return null;
  }
}

async function captureHeaders(details) {
  await ensureSessionLoaded();

  const url = String(details?.url || "");
  let changed = false;

  const gqlMatch = url.match(/\/i\/api\/graphql\/([^/]+)\/([^/?]+)/);
  if (gqlMatch && authState.graphqlQueries[gqlMatch[2]] !== gqlMatch[1]) {
    authState.graphqlQueries[gqlMatch[2]] = gqlMatch[1];
    changed = true;
  }

  const headers = Array.isArray(details?.requestHeaders) ? details.requestHeaders : [];
  let authToken = "";
  let csrfToken = "";

  for (const header of headers) {
    const name = String(header?.name || "").toLowerCase();
    const value = String(header?.value || "").trim();
    if (!value) continue;

    if (name === "authorization" && BEARER_RE.test(value)) {
      authToken = value;
    } else if (name === "x-csrf-token") {
      csrfToken = value;
    }
  }

  if (authToken || csrfToken) {
    const tabId = typeof details?.tabId === "number" ? details.tabId : -1;
    const isIncognito = await getTabIncognito(tabId);
    if (isIncognito !== null) {
      const key = String(tabId);
      const prev = authState.byTab[key] || {
        authToken: "",
        csrfToken: "",
        capturedAt: 0,
        incognito: isIncognito
      };
      if (prev.incognito !== isIncognito) {
        prev.authToken = "";
        prev.csrfToken = "";
        prev.incognito = isIncognito;
      }

      let tabChanged = false;
      if (authToken && authToken !== prev.authToken) {
        prev.authToken = authToken;
        tabChanged = true;
      }
      if (csrfToken && csrfToken !== prev.csrfToken) {
        prev.csrfToken = csrfToken;
        tabChanged = true;
      }
      if (tabChanged) {
        prev.capturedAt = Date.now();
        authState.byTab[key] = prev;
        pruneByTab();
        changed = true;
      }

      // Only populate shared fallback from verified non-incognito tabs
      if (!isIncognito) {
        let sharedChanged = false;
        if (authToken && authToken !== authState.shared.authToken) {
          authState.shared.authToken = authToken;
          sharedChanged = true;
        }
        if (csrfToken && csrfToken !== authState.shared.csrfToken) {
          authState.shared.csrfToken = csrfToken;
          sharedChanged = true;
        }
        if (sharedChanged) {
          authState.shared.capturedAt = Date.now();
          changed = true;
        }
      }
    }
  }

  if (changed) {
    schedulePersistSession();
  }
}

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    captureHeaders(details).catch(() => {});
  },
  {
    urls: [
      "https://x.com/*",
      "https://twitter.com/*",
      "https://api.x.com/*",
      "https://api.twitter.com/*"
    ]
  },
  ["requestHeaders", "extraHeaders"]
);

chrome.tabs.onCreated.addListener((tab) => {
  if (typeof tab?.id === "number") {
    tabIncognitoCache.set(tab.id, Boolean(tab.incognito));
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  tabIncognitoCache.delete(tabId);
  await ensureSessionLoaded();
  const key = String(tabId);
  if (Object.prototype.hasOwnProperty.call(authState.byTab, key)) {
    delete authState.byTab[key];
    schedulePersistSession();
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender?.id !== chrome.runtime.id || !sender?.tab) {
    return false;
  }
  const senderUrl = String(sender?.url || sender?.tab?.url || "");
  if (!X_URL_RE.test(senderUrl)) {
    return false;
  }

  if (message?.requestingAuthHeaders) {
    (async () => {
      await ensureSessionLoaded();
      const tabId = typeof sender?.tab?.id === "number" ? sender.tab.id : -1;
      const isIncognito = Boolean(sender?.tab?.incognito);
      if (tabId >= 0) {
        tabIncognitoCache.set(tabId, isIncognito);
      }

      const tabEntry = tabId >= 0 ? authState.byTab[String(tabId)] : null;
      const validTabEntry = tabEntry && tabEntry.incognito === isIncognito ? tabEntry : null;

      // Never leak non-incognito shared headers into incognito tabs
      const authToken = validTabEntry?.authToken || (!isIncognito ? authState.shared.authToken : "");
      const csrfToken = validTabEntry?.csrfToken || (!isIncognito ? authState.shared.csrfToken : "");
      const capturedAt = Math.max(
        validTabEntry?.capturedAt || 0,
        !isIncognito ? authState.shared.capturedAt : 0
      );

      sendResponse({
        authToken: authToken ? { value: authToken } : null,
        csrfToken: csrfToken ? { value: csrfToken } : null,
        capturedAt,
        graphqlQueries: authState.graphqlQueries
      });
    })();
    return true;
  }

  return false;
});

async function clearActionHint(tabId) {
  try {
    await chrome.action.setBadgeText({ tabId, text: "" });
    await chrome.action.setTitle({ tabId, title: "XSweep" });
  } catch {
    // Ignore if tab closed
  }
}

async function showReloadHint(tabId) {
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: "#f4212e" });
    await chrome.action.setBadgeText({ tabId, text: "!" });
    await chrome.action.setTitle({ tabId, title: "Reload this X tab to activate XSweep" });
  } catch {
    // Ignore if tab closed
  }
}

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id) return;
  try {
    const res = await chrome.tabs.sendMessage(tab.id, {
      type: "TOGGLE_PANEL",
      source: "action"
    });
    if (res?.ok) {
      await clearActionHint(tab.id);
      return;
    }
  } catch {
    // Active tab is not an X page or content script is not injected yet
  }
  const url = String(tab.url || "");
  if (X_URL_RE.test(url)) {
    await showReloadHint(tab.id);
  } else {
    await chrome.tabs.create({ url: "https://x.com/home" });
  }
});

ensureSessionLoaded();
