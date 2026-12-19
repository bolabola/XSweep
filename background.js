const authState = {
  authToken: "",
  csrfToken: "",
  capturedAt: 0,
  graphqlQueries: {}
};

function captureHeaders(details) {
  const url = String(details?.url || "");
  const gqlMatch = url.match(/\/i\/api\/graphql\/([^/]+)\/([^/?]+)/);
  if (gqlMatch) {
    authState.graphqlQueries[gqlMatch[2]] = gqlMatch[1];
  }

  const headers = Array.isArray(details?.requestHeaders) ? details.requestHeaders : [];
  let changed = false;

  for (const header of headers) {
    const name = String(header?.name || "").toLowerCase();
    const value = String(header?.value || "");
    if (!value) continue;

    if (name === "authorization" && value !== authState.authToken) {
      authState.authToken = value;
      changed = true;
    }

    if (name === "x-csrf-token" && value !== authState.csrfToken) {
      authState.csrfToken = value;
      changed = true;
    }
  }

  if (changed) {
    authState.capturedAt = Date.now();
  }
}

chrome.webRequest.onBeforeSendHeaders.addListener(
  captureHeaders,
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

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.requestingAuthHeaders) {
    sendResponse({
      authToken: authState.authToken ? { value: authState.authToken } : null,
      csrfToken: authState.csrfToken ? { value: authState.csrfToken } : null,
      capturedAt: authState.capturedAt,
      graphqlQueries: authState.graphqlQueries
    });
    return false;
  }

  if (message?.type === "GET_AUTH_STATE") {
    sendResponse({ ok: true, state: authState });
    return false;
  }

  if (message?.type === "OPEN_TAB" && message.url) {
    chrome.tabs.create({ url: message.url, active: false });
    return false;
  }

  return false;
});

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id) return;
  try {
    const res = await chrome.tabs.sendMessage(tab.id, {
      type: "TOGGLE_PANEL",
      source: "action"
    });
    if (res?.ok) return;
  } catch {
    // Active tab is not an X page or content script is not injected yet
  }
  const url = String(tab.url || "");
  if (!/^https:\/\/(x|twitter)\.com\//i.test(url)) {
    await chrome.tabs.create({ url: "https://x.com/home" });
  }
});
