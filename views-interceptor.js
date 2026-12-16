(() => {
  if (window.__xsweepViewsInterceptorLoaded) return;
  window.__xsweepViewsInterceptorLoaded = true;

  const MAX_CACHE_ENTRIES = 6000;
  const TRIM_BATCH_SIZE = 1000;
  const ID_RE = /^\d{5,25}$/;
  const STATIC_EXT_RE = /\.(?:js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|eot|mp4|m4s|m3u8|webm|mp3|ogg|wasm)(?:$|[?#])/i;

  const viewsCache = new Map();
  let pendingBatch = Object.create(null);
  let pendingCount = 0;
  let flushTimer = null;

  function parseNonNegativeInt(raw) {
    if (raw === null || raw === undefined || raw === "") return null;
    if (typeof raw === "number") {
      return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : null;
    }
    if (typeof raw === "string") {
      const cleaned = raw.trim().replace(/,/g, "");
      if (!/^\d+$/.test(cleaned)) return null;
      const n = Number(cleaned);
      return Number.isSafeInteger(n) && n >= 0 ? n : null;
    }
    return null;
  }

  function recordView(rawId, rawCount) {
    if (rawId === null || rawId === undefined) return false;
    const id = String(rawId).trim();
    if (!ID_RE.test(id)) return false;

    const count = parseNonNegativeInt(rawCount);
    if (count === null) return false;

    const prev = viewsCache.get(id);
    if (prev === count) return false;
    // If we already have a higher count from a fresher payload, still allow updates (views only grow or refresh)
    viewsCache.set(id, count);

    if (viewsCache.size > MAX_CACHE_ENTRIES) {
      let removed = 0;
      for (const key of viewsCache.keys()) {
        viewsCache.delete(key);
        removed += 1;
        if (removed >= TRIM_BATCH_SIZE) break;
      }
    }

    pendingBatch[id] = count;
    pendingCount += 1;
    scheduleFlush();
    return true;
  }

  function flushBatch() {
    flushTimer = null;
    if (!pendingCount) return;
    const views = pendingBatch;
    pendingBatch = Object.create(null);
    pendingCount = 0;
    try {
      window.postMessage({ type: "XSWEEP_VIEWS_DATA", views }, window.location.origin);
    } catch {
      // Ignore postMessage errors on transient frames
    }
  }

  function scheduleFlush() {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(flushBatch, 40);
  }

  function sendSnapshot() {
    if (!viewsCache.size) return;
    const views = Object.create(null);
    for (const [id, count] of viewsCache.entries()) {
      views[id] = count;
    }
    try {
      window.postMessage({ type: "XSWEEP_VIEWS_DATA", views }, window.location.origin);
    } catch {
      // Ignore
    }
  }

  function getDirectTweetId(obj) {
    if (!obj || typeof obj !== "object") return null;
    const candidates = [
      obj.rest_id,
      obj.restId,
      obj.tweet_id,
      obj.tweetId,
      obj.id_str,
      obj.idStr,
      obj.legacy?.id_str,
      obj.legacy?.idStr,
      obj.core?.rest_id
    ];
    for (const candidate of candidates) {
      if (candidate !== undefined && candidate !== null) {
        const s = String(candidate).trim();
        if (ID_RE.test(s)) return s;
      }
    }
    return null;
  }

  function getDirectViewCount(obj) {
    if (!obj || typeof obj !== "object") return null;
    const candidates = [
      obj.views?.count,
      obj.ext_views?.count,
      obj.extViews?.count,
      obj.legacy?.views?.count,
      obj.legacy?.ext_views?.count,
      obj.views_count,
      obj.viewsCount,
      obj.view_count,
      obj.viewCount,
      obj.impression_count,
      obj.impressionCount,
      obj.public_metrics?.impression_count,
      obj.metrics?.views,
      obj.metrics?.viewCount
    ];
    for (const candidate of candidates) {
      const n = parseNonNegativeInt(candidate);
      if (n !== null) return n;
    }
    return null;
  }

  function extractViewsFromObject(root, maxNodes = 60000) {
    if (!root || typeof root !== "object") return;
    const visited = new WeakSet();
    const stack = [root];
    let steps = 0;

    while (stack.length && steps < maxNodes) {
      const node = stack.pop();
      if (!node || typeof node !== "object") continue;
      if (node instanceof Node || node === window) continue;
      if (visited.has(node)) continue;
      visited.add(node);
      steps += 1;

      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i -= 1) {
          const item = node[i];
          if (item && typeof item === "object") stack.push(item);
        }
        continue;
      }

      const id = getDirectTweetId(node);
      const count = getDirectViewCount(node);
      if (id && count !== null) {
        recordView(id, count);
      }

      // Handle retweet/repost wrappers whose own views.count is omitted
      const rtRaw =
        node.legacy?.retweeted_status_result?.result ||
        node.retweeted_status_result?.result ||
        node.retweetedStatusResult?.result;
      if (rtRaw && typeof rtRaw === "object") {
        const orig = rtRaw.tweet && typeof rtRaw.tweet === "object" ? rtRaw.tweet : rtRaw;
        const origId = getDirectTweetId(orig);
        const origCount = getDirectViewCount(orig);
        if (origId && origCount !== null) {
          recordView(origId, origCount);
          if (id && count === null) {
            recordView(id, origCount);
          }
        }
      }

      // Handle TweetWithVisibilityResults wrapper
      if (node.tweet && typeof node.tweet === "object") {
        const innerId = getDirectTweetId(node.tweet);
        const innerCount = getDirectViewCount(node.tweet);
        if (innerId && innerCount !== null) {
          recordView(innerId, innerCount);
        }
      }

      const keys = Object.keys(node);
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        const key = keys[i];
        // Skip huge irrelevant subtrees if present
        if (key === "user_results" && steps > 40000) continue;
        let val;
        try {
          val = node[key];
        } catch {
          continue;
        }
        if (val && typeof val === "object") {
          stack.push(val);
        }
      }
    }
  }

  function extractViewsFromFlightText(text) {
    if (!text || text.length < 20) return;
    const hasMarker =
      text.includes("views") ||
      text.includes("viewCount") ||
      text.includes("viewsCount") ||
      text.includes("view_count") ||
      text.includes("ext_views");
    if (!hasMarker) return;

    // Normalize escaped quotes from Next.js/RSC inline script payloads when present
    const normalized = text.includes('\\"') ? text.replace(/\\"/g, '"') : text;

    // 1. Try NDJSON / line-framed JSON chunks (e.g. React Flight rows like `1a:{...}`)
    const lines = normalized.split("\n");
    if (lines.length > 1 && lines.length < 4000) {
      for (const line of lines) {
        if (
          !line.includes("views") &&
          !line.includes("viewCount") &&
          !line.includes("viewsCount") &&
          !line.includes("view_count")
        ) {
          continue;
        }
        const jsonStart = line.indexOf("{");
        if (jsonStart === -1) continue;
        try {
          const parsed = JSON.parse(line.slice(jsonStart));
          extractViewsFromObject(parsed);
        } catch {
          // Fall through to regex extraction below
        }
      }
    }

    // 2. Targeted proximity regex for rest_id / id_str + views.count inside raw RSC chunks
    const viewsRe = /"(?:views|ext_views|extViews)"\s*:\s*\{[^{}]{0,120}"count"\s*:\s*"?(\d+)"?|"view(?:s)?_?[Cc]ount"\s*:\s*"?(\d+)"?/g;
    const idRe = /"(?:rest_id|restId|id_str|idStr|tweet_id|tweetId)"\s*:\s*"(\d{5,25})"/g;

    let match;
    let matchesChecked = 0;
    while ((match = viewsRe.exec(normalized)) !== null && matchesChecked < 2000) {
      matchesChecked += 1;
      const count = match[1] ?? match[2];
      if (!count) continue;
      const windowStart = Math.max(0, match.index - 1200);
      const windowEnd = Math.min(normalized.length, match.index + 300);
      const slice = normalized.slice(windowStart, windowEnd);
      const relPos = match.index - windowStart;

      // Pick the closest preceding tweet ID, or nearest following ID if none precedes
      let bestPrevId = null;
      let bestPrevDist = Infinity;
      let bestNextId = null;
      let bestNextDist = Infinity;
      idRe.lastIndex = 0;
      let idMatch;
      while ((idMatch = idRe.exec(slice)) !== null) {
        const dist = relPos - idMatch.index;
        if (dist >= 0 && dist < bestPrevDist) {
          bestPrevDist = dist;
          bestPrevId = idMatch[1];
        } else if (dist < 0 && -dist < bestNextDist) {
          bestNextDist = -dist;
          bestNextId = idMatch[1];
        }
      }
      const bestId = bestPrevId || bestNextId;
      if (bestId) {
        recordView(bestId, count);
      }
    }
  }

  function processPayloadText(text) {
    if (!text || typeof text !== "string" || text.length < 16) return;
    const trimmed = text.trimStart();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        extractViewsFromObject(parsed);
        return;
      } catch {
        // Not pure JSON; try NDJSON / RSC extraction
      }
    }
    extractViewsFromFlightText(text);
  }

  function shouldInspectUrl(rawUrl) {
    if (!rawUrl) return false;
    let url;
    try {
      url = new URL(String(rawUrl), window.location.href);
    } catch {
      return false;
    }
    const host = url.hostname.toLowerCase();
    const isXHost =
      host === "x.com" ||
      host === "twitter.com" ||
      host.endsWith(".x.com") ||
      host.endsWith(".twitter.com");
    if (!isXHost) return false;
    if (host.startsWith("abs.") || host.startsWith("pbs.") || host.startsWith("video.")) {
      return false;
    }
    const path = url.pathname;
    if (STATIC_EXT_RE.test(path)) return false;
    if (
      path.includes("/i/api/") ||
      path.includes("/graphql/") ||
      path.includes("/1.1/") ||
      path.includes("/2/") ||
      host.startsWith("api.")
    ) {
      return true;
    }
    // Also inspect same-origin SPA/RSC data requests (exclude analytics/logging beacons)
    if (path.includes("/client_event") || path.includes("/jot/") || path.includes("/ces/")) {
      return false;
    }
    return url.origin === window.location.origin;
  }

  // 1. Intercept window.fetch
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function xsweepFetch(...args) {
      const req = args[0];
      const url = typeof req === "string" ? req : (req && typeof req === "object" ? req.url : "");
      const result = origFetch.apply(this, args);

      if (shouldInspectUrl(url)) {
        (async () => {
          try {
            const response = await result;
            if (!response || !response.ok) return;
            const ct = String(response.headers?.get("content-type") || "").toLowerCase();
            if (
              ct &&
              !ct.includes("json") &&
              !ct.includes("text/") &&
              !ct.includes("javascript") &&
              !ct.includes("octet-stream")
            ) {
              return;
            }
            const text = await response.clone().text();
            if (text) processPayloadText(text);
          } catch {
            // Ignore aborted or opaque responses
          }
        })();
      }

      return result;
    };
  }

  // 2. Intercept XMLHttpRequest
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;
  if (typeof origXhrOpen === "function" && typeof origXhrSend === "function") {
    XMLHttpRequest.prototype.open = function xsweepXhrOpen(method, url, ...rest) {
      this.__xswUrl = url;
      return origXhrOpen.apply(this, [method, url, ...rest]);
    };

    XMLHttpRequest.prototype.send = function xsweepXhrSend(...args) {
      if (shouldInspectUrl(this.__xswUrl)) {
        this.addEventListener(
          "load",
          function onXhrLoad() {
            try {
              if (this.status < 200 || this.status >= 300) return;
              if (this.responseType === "json" && this.response) {
                extractViewsFromObject(this.response);
              } else if (this.responseType === "" || this.responseType === "text") {
                if (this.responseText) processPayloadText(this.responseText);
              }
            } catch {
              // Ignore non-text / inaccessible XHR payloads
            }
          },
          { once: true }
        );
      }
      return origXhrSend.apply(this, args);
    };
  }

  // 3. Scan inline SSR/RSC scripts for initial hydrated tweets
  function scanInitialScripts() {
    const scripts = document.querySelectorAll("script:not([src])");
    for (const script of scripts) {
      const text = script.textContent;
      if (!text || text.length < 40 || text.length > 5_000_000) continue;
      extractViewsFromFlightText(text);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener(
      "DOMContentLoaded",
      () => {
        scanInitialScripts();
        setTimeout(scanInitialScripts, 1200);
      },
      { once: true }
    );
  } else {
    scanInitialScripts();
  }

  // 4. Bounded React fiber probe for SSR/cached tweets whose network response wasn't seen
  function extractViewsFromFiber(el) {
    if (!el || typeof el !== "object") return;
    let fiberKey = "";
    for (const key of Object.keys(el)) {
      if (key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$")) {
        fiberKey = key;
        break;
      }
    }
    if (!fiberKey) return;

    let fiber = el[fiberKey];
    let depth = 0;
    while (fiber && depth < 14) {
      const props = fiber.memoizedProps;
      if (props && typeof props === "object") {
        // Check common tweet prop containers without walking the full React tree
        for (const propKey of ["tweet", "post", "item", "data", "entry", "status", "tweetResult"]) {
          if (props[propKey] && typeof props[propKey] === "object") {
            extractViewsFromObject(props[propKey], 400);
          }
        }
        const id = getDirectTweetId(props);
        const count = getDirectViewCount(props);
        if (id && count !== null) {
          recordView(id, count);
        }
      }
      fiber = fiber.return;
      depth += 1;
    }
  }

  function probeDomFibers() {
    const articles = document.querySelectorAll('article, [data-testid="tweet"]');
    const limit = Math.min(articles.length, 40);
    for (let i = 0; i < limit; i += 1) {
      const article = articles[i];
      extractViewsFromFiber(article);
      const group = article.querySelector('[role="group"]');
      if (group) extractViewsFromFiber(group);
    }
    flushBatch();
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const type = event.data?.type;
    if (type === "XSWEEP_VIEWS_REQUEST_SNAPSHOT") {
      scanInitialScripts();
      sendSnapshot();
    } else if (type === "XSWEEP_VIEWS_PROBE_DOM") {
      probeDomFibers();
    }
  });
})();
