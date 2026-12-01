// Shared OneSignal calls (Top-10 congratulations and manual pushes).
//
// postNotification(): POST a notification, retried on 429 / 5xx / network
// errors (the same body, so the same idempotency_key, on every try).
// getJson(): one read-only GET (no retries). Keys are never logged.

const DEFAULT_TIMEOUT_MS = 10000;
const MAX_TRIES = 3;
const DEFAULT_RETRY_DELAYS_MS = [2000, 8000];
const MAX_RETRY_AFTER_MS = 60000;

function authHeaders(apiKey) {
  return {
    Accept: "application/json",
    Authorization: `Key ${apiKey}`
  };
}

// Resolves { result: "ok", id, json } | { result: "none", json } (200 but
// OneSignal created nothing, e.g. nobody to send to) | { result: "failed",
// problem }. Never rejects.
async function postNotification({
  fetchImpl,
  url,
  apiKey,
  body,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  logPrefix = "[onesignal]"
}, tryNumber = 1) {
  let problem;
  let waitMs = retryDelaysMs[tryNumber - 1] || 0;
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { ...authHeaders(apiKey), "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await response.text().catch(() => "");
    if (response.ok) {
      const json = safeJson(text);
      if (json && json.id) {
        return { result: "ok", id: String(json.id), json };
      }
      const errors = json && json.errors ? JSON.stringify(json.errors).slice(0, 200) : "no id";
      console.warn(`${logPrefix}: OneSignal sent nothing (${errors}).`);
      return { result: "none", json };
    }
    problem = `OneSignal HTTP ${response.status}${describeErrors(text)}`;
    if (response.status !== 429 && response.status < 500) {
      console.error(`${logPrefix} refused: ${problem}; not retried.`);
      return { result: "failed", problem };
    }
    const retryAfter = Number.parseInt(response.headers.get("retry-after"), 10);
    if (Number.isFinite(retryAfter) && retryAfter >= 0) {
      waitMs = Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS);
    }
  } catch (error) {
    problem = error && error.name === "TimeoutError"
      ? `timeout after ${timeoutMs} ms`
      : String((error && error.message) || error).slice(0, 200);
  }
  if (tryNumber >= MAX_TRIES) {
    console.error(`${logPrefix}: gave up after ${tryNumber} tries (${problem}).`);
    return { result: "failed", problem };
  }
  console.warn(`${logPrefix}: try ${tryNumber} failed (${problem}); retrying.`);
  await sleep(waitMs);
  return postNotification({ fetchImpl, url, apiKey, body, timeoutMs, retryDelaysMs, logPrefix }, tryNumber + 1);
}

// One read-only GET. Resolves { status, json } (status 0 = no answer, with
// `problem`). Never rejects.
async function getJson({ fetchImpl, url, apiKey, timeoutMs = 5000 }) {
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: authHeaders(apiKey),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await response.text().catch(() => "");
    return { status: response.status, json: safeJson(text) };
  } catch (error) {
    const problem = error && error.name === "TimeoutError"
      ? `timeout after ${timeoutMs} ms`
      : String((error && error.message) || error).slice(0, 200);
    return { status: 0, json: null, problem };
  }
}

// OneSignal subscription type -> what the admin shows.
function platformOf(type) {
  if (type === "iOSPush") {
    return "iPhone";
  }
  if (type === "AndroidPush" || type === "HuaweiPush") {
    return "Android";
  }
  return "Other";
}

function describeErrors(text) {
  const json = safeJson(text);
  if (json && json.errors) {
    return `: ${JSON.stringify(json.errors).slice(0, 200)}`;
  }
  return "";
}

function safeJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch (_error) {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer.unref) {
      timer.unref();
    }
  });
}

module.exports = {
  postNotification,
  getJson,
  platformOf,
  safeJson,
  DEFAULT_TIMEOUT_MS
};
