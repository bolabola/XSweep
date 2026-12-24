(() => {
  if (window.__xsweepViewsInterceptorLoaded) return;
  window.__xsweepViewsInterceptorLoaded = true;

  const MAX_CACHE_ENTRIES = 6000;
  const TRIM_BATCH_SIZE = 1000;
  const ID_RE = /^\d{5,25}$/;
  const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
  const EXCLUDED_TYPENAMES = new Set(["User", "List", "Space", "Community", "Card"]);
  const STATIC_EXT_RE = /\.(?:js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|eot|mp4|m4s|m3u8|webm|mp3|ogg|wasm)(?:$|[?#])/i;

  const viewsCache = new Map();
  const mutualCache = new Map();
  let pendingBatch = Object.create(null);
  let pendingCount = 0;
  let pendingMutuals = Object.create(null);
  let pendingMutualCount = 0;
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

  function recordMutual(rawHandle, isMutual, definitive = true) {
    if (!rawHandle || typeof rawHandle !== "string") return false;
    const handle = rawHandle.trim().replace(/^@+/, "").toLowerCase();
    if (!HANDLE_RE.test(handle)) return false;
    const next = Boolean(isMutual);
    const prev = mutualCache.get(handle);
    if (!definitive && prev === true && !next) return false;
    if (prev === next) return false;
    mutualCache.set(handle, next);

    if (mutualCache.size > MAX_CACHE_ENTRIES) {
      let removed = 0;
      for (const key of mutualCache.keys()) {
        mutualCache.delete(key);
        removed += 1;
        if (removed >= TRIM_BATCH_SIZE) break;
      }
    }

    pendingMutuals[handle] = next;
    pendingMutualCount += 1;
    scheduleFlush();
    return true;
  }

  function flushBatch() {
    flushTimer = null;
    if (pendingCount) {
      const views = pendingBatch;
      pendingBatch = Object.create(null);
      pendingCount = 0;
      try {
        window.postMessage({ type: "XSWEEP_VIEWS_DATA", views }, window.location.origin);
      } catch {
        // Ignore postMessage errors on transient frames
      }
    }
    if (pendingMutualCount) {
      const mutuals = pendingMutuals;
      pendingMutuals = Object.create(null);
      pendingMutualCount = 0;
      try {
        window.postMessage({ type: "XSWEEP_RELATIONS_DATA", mutuals }, window.location.origin);
      } catch {
        // Ignore postMessage errors on transient frames
      }
    }
  }

  function scheduleFlush() {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(flushBatch, 40);
  }

  function sendSnapshot() {
    if (viewsCache.size) {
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
    if (mutualCache.size) {
      const mutuals = Object.create(null);
      for (const [handle, isMutual] of mutualCache.entries()) {
        mutuals[handle] = isMutual;
      }
      try {
        window.postMessage({ type: "XSWEEP_RELATIONS_DATA", mutuals }, window.location.origin);
      } catch {
        // Ignore
      }
    }
  }

  function firstBool(...vals) {
    for (const v of vals) {
      if (typeof v === "boolean") return v;
    }
    return undefined;
  }

  function extractUserRelationFromNode(obj) {
    if (!obj || typeof obj !== "object") return;
    const rawHandle =
      obj.core?.screen_name ??
      obj.core?.screenName ??
      obj.legacy?.screen_name ??
      obj.legacy?.screenName ??
      obj.screen_name ??
      obj.screenName ??
      obj.username ??
      obj.handle;
    if (typeof rawHandle !== "string" || !rawHandle) return;

    const rel =
      obj.relationship_perspectives ||
      obj.relationshipPerspectives ||
      obj.relationship ||
      obj.viewer ||
      null;
    const leg = obj.legacy && typeof obj.legacy === "object" ? obj.legacy : null;

    const following = firstBool(
      rel?.following,
      rel?.is_following,
      rel?.isFollowing,
      leg?.following,
      obj.following,
      obj.is_following,
      obj.isFollowing
    );
    const followedBy = firstBool(
      rel?.followed_by,
      rel?.followedBy,
      rel?.follows_you,
      rel?.followsYou,
      rel?.is_followed_by,
      rel?.isFollowedBy,
      leg?.followed_by,
      leg?.followedBy,
      obj.followed_by,
      obj.followedBy,
      obj.follows_you,
      obj.followsYou,
      obj.is_followed_by,
      obj.isFollowedBy
    );

    if (following === undefined && followedBy === undefined) return;
    if (following === true && followedBy === true) {
      recordMutual(rawHandle, true, true);
    } else if (following === false || followedBy === false) {
      recordMutual(rawHandle, false, true);
    }
    // If only one side was explicitly `true` and the other omitted, do not overwrite cache with `false`
  }

  function getDirectTweetId(obj) {
    if (!obj || typeof obj !== "object") return null;
    const candidates = [
      obj.rest_id,
      obj.restId,
      obj.tweet_id,
      obj.tweetId,
      obj.post_id,
      obj.postId,
      obj.status_id,
      obj.statusId,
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
    // Fallback to obj.id for normalized x-web tweet objects (skip non-tweet objects)
    if (
      obj.id !== undefined &&
      obj.id !== null &&
      !EXCLUDED_TYPENAMES.has(obj.__typename) &&
      !obj.screen_name &&
      !obj.screenName &&
      !obj.media_key &&
      !obj.mediaKey &&
      !obj.video_info &&
      !obj.videoInfo
    ) {
      const s = String(obj.id).trim();
      if (ID_RE.test(s)) return s;
    }
    return null;
  }

  function getDirectViewCount(obj) {
    if (!obj || typeof obj !== "object") return null;
    const candidates = [
      obj.views?.count,
      obj.ext_views?.count,
      obj.extViews?.count,
      obj.view_count_info?.count,
      obj.viewCountInfo?.count,
      obj.views_info?.count,
      obj.viewsInfo?.count,
      obj.legacy?.views?.count,
      obj.legacy?.ext_views?.count,
      obj.legacy?.view_count_info?.count,
      obj.legacy?.viewCountInfo?.count,
      typeof obj.views === "number" || typeof obj.views === "string" ? obj.views : null,
      typeof obj.legacy?.views === "number" || typeof obj.legacy?.views === "string" ? obj.legacy.views : null,
      obj.views_count,
      obj.viewsCount,
      obj.view_count,
      obj.viewCount,
      obj.legacy?.views_count,
      obj.legacy?.view_count,
      obj.impression_count,
      obj.impressionCount,
      obj.public_metrics?.impression_count,
      obj.metrics?.views?.count,
      obj.metrics?.views,
      obj.metrics?.viewCount,
      obj.metrics?.viewsCount,
      obj.metrics?.impression_count,
      obj.metrics?.impressions,
      obj.counts?.views,
      obj.counts?.viewCount,
      obj.counts?.viewsCount,
      obj.engagement?.views,
      obj.engagement?.viewCount,
      obj.engagement?.viewsCount,
      obj.analytics?.views,
      obj.analytics?.impressions,
      obj.analytics?.impressionCount,
      obj.stats?.views,
      obj.stats?.viewCount
    ];
    for (const candidate of candidates) {
      const n = parseNonNegativeInt(candidate);
      if (n !== null) return n;
    }
    return null;
  }

  function extractViewsFromObject(root, maxNodes = 200000) {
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
      extractUserRelationFromNode(node);

      // Handle retweet/repost wrappers whose own views.count is omitted
      const rtRaw =
        node.legacy?.retweeted_status_result?.result ||
        node.retweeted_status_result?.result ||
        node.retweetedStatusResult?.result ||
        node.reposted_post ||
        node.repostedPost ||
        node.retweeted_tweet ||
        node.retweetedTweet;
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

      // Handle TweetWithVisibilityResults / post wrapper
      for (const wrapperKey of ["tweet", "post", "result"]) {
        const inner = node[wrapperKey];
        if (inner && typeof inner === "object") {
          const innerId = getDirectTweetId(inner);
          const innerCount = getDirectViewCount(inner);
          if (innerId && innerCount !== null) {
            recordView(innerId, innerCount);
          } else if (innerId && count !== null) {
            recordView(innerId, count);
          } else if (id && innerCount !== null) {
            recordView(id, innerCount);
          }
        }
      }

      const keys = Object.keys(node);
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        const key = keys[i];
        // Skip huge irrelevant subtrees if we are deep in a massive payload
        if (key === "user_results" && steps > 120000) continue;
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

  function decodeInlineFlightText(raw) {
    let text = raw;
    if (!text.includes('\\"')) return text;

    // Decode Next.js / React Flight inline script string chunks like self.__next_f.push([1,"..."])
    const decodedChunks = [];
    const pushRe = /\.push\(\[\s*\d+\s*,\s*"((?:[^"\\]|\\.)*)"\s*\]\)/g;
    let match;
    while ((match = pushRe.exec(text)) !== null) {
      try {
        decodedChunks.push(JSON.parse(`"${match[1]}"`));
      } catch {
        // Ignore malformed string literal
      }
    }
    if (decodedChunks.length) {
      return decodedChunks.join("\n");
    }

    // Fallback unescape for other inline hydration scripts
    return text.replace(/\\n/g, "\n").replace(/\\"/g, '"');
  }

  function tryParseFlightLine(line) {
    if (!line || line.length < 16) return false;
    const trimmed = line.trim();
    if (!trimmed) return false;

    const candidates = [];
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      candidates.push(trimmed);
    } else {
      // React Flight row format: `<hexId>:<json>` (e.g. `1a:{"..."}` or `1a:["$",...]`)
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx > 0 && colonIdx <= 12) {
        let rest = trimmed.slice(colonIdx + 1).trim();
        // Strip optional Flight type tag prefix before JSON (e.g. `I[...]`, `E{...}`)
        if (rest && !rest.startsWith("{") && !rest.startsWith("[") && rest.length > 2) {
          const second = rest[1];
          if (second === "{" || second === "[") {
            rest = rest.slice(1);
          }
        }
        if (rest.startsWith("{") || rest.startsWith("[")) {
          candidates.push(rest);
        }
      }
      // Generic fallback: earliest `{` or `[`
      const braceIdx = trimmed.indexOf("{");
      const bracketIdx = trimmed.indexOf("[");
      let startIdx = -1;
      if (braceIdx !== -1 && bracketIdx !== -1) {
        startIdx = Math.min(braceIdx, bracketIdx);
      } else {
        startIdx = braceIdx !== -1 ? braceIdx : bracketIdx;
      }
      if (startIdx > 0) {
        candidates.push(trimmed.slice(startIdx).replace(/;+\s*$/, ""));
      }
    }

    for (const candidate of candidates) {
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed === "object") {
          extractViewsFromObject(parsed);
          return true;
        }
      } catch {
        // Try next candidate
      }
    }
    return false;
  }

  function isLikelyUserIdContext(slice, idIndex) {
    const before = slice.slice(Math.max(0, idIndex - 180), idIndex);
    const lastUserType = before.lastIndexOf('"__typename":"User"');
    const lastUserTypeSpaced = before.lastIndexOf('"__typename": "User"');
    const lastUser = Math.max(lastUserType, lastUserTypeSpaced);
    if (lastUser === -1) return false;
    const lastTweetType = before.lastIndexOf('"__typename":"Tweet"');
    const lastTweetTypeSpaced = before.lastIndexOf('"__typename": "Tweet"');
    const lastTweet = Math.max(lastTweetType, lastTweetTypeSpaced);
    return lastUser > lastTweet;
  }

  function extractViewsFromFlightText(text) {
    if (!text || text.length < 20) return;
    const hasMarker =
      text.includes("views") ||
      text.includes("viewCount") ||
      text.includes("viewsCount") ||
      text.includes("view_count") ||
      text.includes("ext_views") ||
      text.includes("extViews") ||
      text.includes("impression_count") ||
      text.includes("impressionCount") ||
      text.includes("followed_by") ||
      text.includes("followedBy") ||
      text.includes("relationship_perspectives") ||
      text.includes("relationshipPerspectives");
    if (!hasMarker) return;

    const normalized = decodeInlineFlightText(text);

    // 1. Try line-by-line JSON / React Flight row parsing (works for both single-line and multi-line)
    const lines = normalized.split("\n");
    let unparsedLines = [];
    if (lines.length < 8000) {
      for (const line of lines) {
        if (
          !line.includes("views") &&
          !line.includes("viewCount") &&
          !line.includes("viewsCount") &&
          !line.includes("view_count") &&
          !line.includes("ext_views") &&
          !line.includes("extViews") &&
          !line.includes("impression_count") &&
          !line.includes("impressionCount") &&
          !line.includes("followed_by") &&
          !line.includes("followedBy") &&
          !line.includes("relationship_perspectives") &&
          !line.includes("relationshipPerspectives")
        ) {
          continue;
        }
        if (!tryParseFlightLine(line)) {
          unparsedLines.push(line);
        }
      }
    } else {
      unparsedLines = [normalized];
    }

    if (!unparsedLines.length) return;
    const fallbackText = unparsedLines.join("\n");

    // 2. Targeted proximity regex for tweet ID + views inside unparsed RSC/hydration chunks
    const viewsRe =
      /"(?:views|ext_views|extViews|view_count_info|viewCountInfo|views_info|viewsInfo)"\s*:\s*\{[^{}]{0,160}"count"\s*:\s*"?(\d+)"?|"(?:views?_?[Cc]ount|impression_?[Cc]ount)"\s*:\s*"?(\d+)"?|"views"\s*:\s*(\d+)/g;
    const tweetTypeIdRe = /"__typename"\s*:\s*"Tweet"\s*,\s*"rest_id"\s*:\s*"(\d{5,25})"/g;
    const idRe = /"(?:rest_id|restId|id_str|idStr|tweet_id|tweetId|post_id|postId)"\s*:\s*"(\d{5,25})"/g;
    const genericIdRe = /"id"\s*:\s*"(\d{5,25})"/g;

    let match;
    let matchesChecked = 0;
    while ((match = viewsRe.exec(fallbackText)) !== null && matchesChecked < 2500) {
      matchesChecked += 1;
      const count = match[1] ?? match[2] ?? match[3];
      if (!count) continue;

      // Wide backward window because core.user_results can sit between tweet rest_id and views
      const windowStart = Math.max(0, match.index - 6000);
      const windowEnd = Math.min(fallbackText.length, match.index + 2500);
      const slice = fallbackText.slice(windowStart, windowEnd);
      const relPos = match.index - windowStart;

      // Priority A: closest preceding `"__typename":"Tweet","rest_id":"..."`
      let bestId = null;
      let bestDist = Infinity;
      tweetTypeIdRe.lastIndex = 0;
      let m;
      while ((m = tweetTypeIdRe.exec(slice)) !== null) {
        const dist = relPos - m.index;
        if (dist >= 0 && dist < bestDist) {
          bestDist = dist;
          bestId = m[1];
        }
      }

      // Priority B: closest non-User tweet ID before or after `views` (e.g. legacy.id_str after views)
      if (!bestId) {
        let bestPrevId = null;
        let bestPrevDist = Infinity;
        let bestNextId = null;
        let bestNextDist = Infinity;
        idRe.lastIndex = 0;
        while ((m = idRe.exec(slice)) !== null) {
          if (isLikelyUserIdContext(slice, m.index)) continue;
          const dist = relPos - m.index;
          if (dist >= 0 && dist < bestPrevDist) {
            bestPrevDist = dist;
            bestPrevId = m[1];
          } else if (dist < 0 && -dist < bestNextDist) {
            // Stop forward scan if a new Tweet object started before this ID
            const between = slice.slice(relPos, m.index);
            if (between.includes('"__typename":"Tweet"') || between.includes('"__typename": "Tweet"')) {
              continue;
            }
            bestNextDist = -dist;
            bestNextId = m[1];
          }
        }
        bestId = (bestPrevDist <= 1200 ? bestPrevId : null) || bestNextId || bestPrevId;
      }

      // Priority C: nearby generic `"id":"<digits>"` for normalized x-web objects
      if (!bestId) {
        const nearStart = Math.max(0, relPos - 800);
        const nearEnd = Math.min(slice.length, relPos + 800);
        const nearSlice = slice.slice(nearStart, nearEnd);
        const nearRel = relPos - nearStart;
        let nearBestDist = Infinity;
        genericIdRe.lastIndex = 0;
        while ((m = genericIdRe.exec(nearSlice)) !== null) {
          if (isLikelyUserIdContext(nearSlice, m.index)) continue;
          const dist = Math.abs(nearRel - m.index);
          if (dist < nearBestDist) {
            nearBestDist = dist;
            bestId = m[1];
          }
        }
      }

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

  const MAX_PAYLOAD_BYTES = 5_000_000;

  async function readTextBounded(response, maxBytes = MAX_PAYLOAD_BYTES) {
    const body = response?.body;
    if (!body || typeof body.getReader !== "function") {
      const text = await response.text();
      return text.length > maxBytes ? null : text;
    }
    const reader = body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let totalBytes = 0;
    const chunks = [];
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value ? value.byteLength : 0;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancel errors
          }
          return null;
        }
        if (value) {
          chunks.push(decoder.decode(value, { stream: true }));
        }
      }
      chunks.push(decoder.decode());
      return chunks.join("");
    } catch {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancel errors
      }
      return null;
    }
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
            if (ct.includes("event-stream")) return;
            if (
              ct &&
              !ct.includes("json") &&
              !ct.includes("text/") &&
              !ct.includes("javascript") &&
              !ct.includes("x-component") &&
              !ct.includes("rsc")
            ) {
              return;
            }
            const clHeader = response.headers?.get("content-length");
            if (clHeader !== null && clHeader !== undefined && clHeader !== "") {
              const contentLength = Number(clHeader);
              if (Number.isFinite(contentLength) && contentLength > MAX_PAYLOAD_BYTES) {
                return;
              }
            }
            const text = await readTextBounded(response.clone(), MAX_PAYLOAD_BYTES);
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
      if (this.__xswLoadHandler) {
        this.removeEventListener("load", this.__xswLoadHandler);
        this.__xswLoadHandler = null;
      }
      return origXhrOpen.apply(this, [method, url, ...rest]);
    };

    XMLHttpRequest.prototype.send = function xsweepXhrSend(...args) {
      if (this.__xswLoadHandler) {
        this.removeEventListener("load", this.__xswLoadHandler);
        this.__xswLoadHandler = null;
      }
      if (shouldInspectUrl(this.__xswUrl)) {
        const handler = function onXhrLoad() {
          try {
            if (this.status < 200 || this.status >= 300) return;
            if (this.responseType === "json" && this.response) {
              extractViewsFromObject(this.response);
            } else if (this.responseType === "" || this.responseType === "text") {
              const text = this.responseText;
              if (text && text.length <= MAX_PAYLOAD_BYTES) {
                processPayloadText(text);
              }
            }
          } catch {
            // Ignore non-text / inaccessible XHR payloads
          }
        };
        this.__xswLoadHandler = handler;
        this.addEventListener("load", handler, { once: true });
      }
      return origXhrSend.apply(this, args);
    };
  }

  // 3. Scan inline SSR/RSC scripts for initial hydrated tweets (handles streaming SSR scripts too)
  const scannedScripts = new WeakMap();
  function scanInitialScripts() {
    const scripts = document.querySelectorAll("script:not([src])");
    for (const script of scripts) {
      const text = script.textContent;
      if (!text || text.length < 40 || text.length > 5_000_000) continue;
      if (scannedScripts.get(script) === text.length) continue;
      scannedScripts.set(script, text.length);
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
  const SKIP_FIBER_KEYS = new Set([
    "children",
    "style",
    "ref",
    "key",
    "_owner",
    "_store",
    "__self",
    "__source",
    "className",
    "dangerouslySetInnerHTML"
  ]);

  function isPlainDataObject(val) {
    if (!val || typeof val !== "object") return false;
    if (val instanceof Node || val === window || val === document) return false;
    // Skip React elements (have $$typeof symbol)
    if (val.$$typeof) return false;
    return true;
  }

  function extractViewsFromFiber(el, visitedFibers) {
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
    while (fiber && depth < 30) {
      if (visitedFibers) {
        if (visitedFibers.has(fiber)) break;
        visitedFibers.add(fiber);
      }

      const props = fiber.memoizedProps;
      if (props && typeof props === "object") {
        const directId = getDirectTweetId(props);
        const directCount = getDirectViewCount(props);
        if (directId && directCount !== null) {
          recordView(directId, directCount);
        }
        extractUserRelationFromNode(props);

        const propKeys = Object.keys(props);
        for (let i = 0; i < propKeys.length; i += 1) {
          const propKey = propKeys[i];
          if (SKIP_FIBER_KEYS.has(propKey)) continue;
          let val;
          try {
            val = props[propKey];
          } catch {
            continue;
          }
          if (isPlainDataObject(val)) {
            extractViewsFromObject(val, 600);
          }
        }
      }

      // Inspect bounded hook states (e.g. query/store/selector hooks on x-web components)
      let hookState = fiber.memoizedState;
      let hookSteps = 0;
      while (hookState && typeof hookState === "object" && hookSteps < 10) {
        const stateVal = hookState.memoizedState;
        if (isPlainDataObject(stateVal)) {
          extractViewsFromObject(stateVal, 400);
        }
        hookState = hookState.next;
        hookSteps += 1;
      }

      fiber = fiber.return;
      depth += 1;
    }
  }

  function probeArticleElement(el, visitedFibers) {
    if (!el) return;
    extractViewsFromFiber(el, visitedFibers);
    const parentCard = el.parentElement?.closest('[role="article"]');
    if (parentCard && parentCard !== el) {
      extractViewsFromFiber(parentCard, visitedFibers);
    }
    const group = el.querySelector('[role="group"]');
    if (group) extractViewsFromFiber(group, visitedFibers);
  }

  function probeDomFibers(missingIds) {
    scanInitialScripts();
    const visitedFibers = new WeakSet();
    const probedEls = new Set();

    // Target specific tweets whose view counts are currently missing (works at any scroll depth)
    if (Array.isArray(missingIds) && missingIds.length) {
      const targetLimit = Math.min(missingIds.length, 40);
      for (let i = 0; i < targetLimit; i += 1) {
        const id = String(missingIds[i] || "").trim();
        if (!ID_RE.test(id) || viewsCache.has(id)) continue;
        const card =
          document.querySelector(`[data-href*="/status/${id}"]`) ||
          document.querySelector(`a[href*="/status/${id}"]`)?.closest('article, [data-testid="tweet"], [role="article"]');
        if (card && !probedEls.has(card)) {
          probedEls.add(card);
          probeArticleElement(card, visitedFibers);
          const innerArticle = card.matches("article") ? null : card.querySelector("article");
          if (innerArticle && !probedEls.has(innerArticle)) {
            probedEls.add(innerArticle);
            probeArticleElement(innerArticle, visitedFibers);
          }
        }
      }
    }

    // Fallback sweep of articles in DOM
    if (probedEls.size < 25) {
      const articles = document.querySelectorAll('article, [data-testid="tweet"], div[role="article"]');
      for (let i = 0; i < articles.length && probedEls.size < 45; i += 1) {
        const el = articles[i];
        if (probedEls.has(el)) continue;
        probedEls.add(el);
        probeArticleElement(el, visitedFibers);
      }
    }

    flushBatch();
  }

  let lastProbeAt = 0;

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const type = event.data?.type;
    if (type === "XSWEEP_VIEWS_REQUEST_SNAPSHOT") {
      scanInitialScripts();
      sendSnapshot();
    } else if (type === "XSWEEP_VIEWS_PROBE_DOM") {
      const now = Date.now();
      if (now - lastProbeAt < 500) return;
      lastProbeAt = now;
      probeDomFibers(event.data?.missingIds);
    }
  });
})();
