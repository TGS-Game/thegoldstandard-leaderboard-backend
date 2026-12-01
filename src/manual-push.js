// Manual and scheduled app pushes from the support site's Notifications admin
// (server to server, Bearer LEADERBOARD_CONGRATS_TOKEN; routes in app.js).
//
//   summary      how many phones a push to everyone reaches (OneSignal
//                GET /apps/{id} -> messageable_players, cached 5 min), pushes
//                to everyone today (Europe/London) and the Top-10 daily limit
//                (display only).
//   test phones  our own list of OneSignal subscription IDs with a name.
//                OneSignal has no API that lists test subscriptions or a
//                segment's members, so phones are added by pasting a
//                subscription ID; it is checked with read-only GETs
//                (subscription -> user -> that subscription's type, and the
//                user's last_active). Removing a phone never touches OneSignal.
//   send         target "all" = the PUSH_SEGMENT segment (as Top-10);
//                target "test" = include_subscription_ids with ONLY the
//                chosen phones, never a segment. One row per idempotency key:
//                the same key never sends twice (and the OneSignal
//                idempotency_key, derived from it, guards retries).
//                Manual pushes never count toward the Top-10 daily limit.
//
// Names live only in the database; send rows and history carry counts only.

const { postNotification, getJson, platformOf } = require("./onesignal");
const { stableUuid, londonDate, DEFAULT_PUSH_SEGMENT, DEFAULT_ONESIGNAL_URL } = require("./congrats");

const MAX_TITLE = 60;
const MAX_TEXT = 200;
const MAX_NAME = 60;
const MAX_TEST_PHONES = 25;
const MAX_KEY = 200;
const KEY_PATTERN = /^[A-Za-z0-9:_.\-]+$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COUNT_CACHE_SECONDS = 5 * 60;
// A phone's platform / last seen is read again from OneSignal at most this often.
const PHONE_REFRESH_SECONDS = 10 * 60;
// The list answers within this, refreshed or not (the support site waits 5 s).
const PHONE_REFRESH_BUDGET_MS = 2500;
const GET_TIMEOUT_MS = 3000;
// A send still "sending" after this long (e.g. a restart mid-send) may be
// tried again; the OneSignal idempotency_key stops a double delivery.
const STALE_SENDING_SECONDS = 5 * 60;
// Segments that reach every subscribed phone, so the app's
// messageable_players is exactly how many a push to them reaches.
const WHOLE_APP_SEGMENTS = ["total subscriptions", "subscribed users"];
const HOW_TO =
  "OneSignal can't list test phones automatically. On the phone, open the SwitchMax app and allow notifications. " +
  "Then in OneSignal go to Audience > Subscriptions, find the phone (newest Last Session, right platform), " +
  "copy its Subscription ID and paste it here.";

class ManualPushService {
  constructor({ storage, config, congrats, fetchImpl, now }) {
    const source = (config && config.congrats) || {};
    this.storage = storage;
    this.congrats = congrats || null;
    this.fetchImpl = fetchImpl || ((...args) => fetch(...args));
    this.now = typeof now === "function" ? now : () => Math.floor(Date.now() / 1000);
    this.appId = source.oneSignalAppId || "";
    this.apiKey = source.oneSignalApiKey || "";
    this.oneSignalUrl = source.oneSignalUrl || DEFAULT_ONESIGNAL_URL;
    this.apiBase = new URL(this.oneSignalUrl).origin;
    this.pushSegment = source.pushSegment || DEFAULT_PUSH_SEGMENT;
    this.retryDelaysMs = Array.isArray(source.pushRetryDelaysMs) ? source.pushRetryDelaysMs : undefined;
    this.countCache = null; // { phones, at }
  }

  get configured() {
    return Boolean(this.appId && this.apiKey);
  }

  requireConfigured() {
    if (!this.configured) {
      throw httpError(503, "App push is not set up on the leaderboard (ONESIGNAL_APP_ID / ONESIGNAL_API_KEY).");
    }
  }

  async get(path) {
    return getJson({ fetchImpl: this.fetchImpl, url: `${this.apiBase}${path}`, apiKey: this.apiKey, timeoutMs: GET_TIMEOUT_MS });
  }

  // --- Summary ----------------------------------------------------------------

  // { phones: N | null, at } for a push to PUSH_SEGMENT. Only whole-app
  // segments can be counted (OneSignal has no segment-size API).
  async countPhones() {
    const now = this.now();
    if (!this.configured || !WHOLE_APP_SEGMENTS.includes(this.pushSegment.trim().toLowerCase())) {
      return { phones: null, at: now };
    }
    if (this.countCache && now - this.countCache.at < COUNT_CACHE_SECONDS) {
      return this.countCache;
    }
    const answer = await this.get(`/apps/${encodeURIComponent(this.appId)}`);
    const count = answer.json && answer.json.messageable_players;
    if (answer.status === 200 && Number.isInteger(count) && count >= 0) {
      this.countCache = { phones: count, at: now };
      return this.countCache;
    }
    console.warn(`[push] phone count: OneSignal answered ${answer.status || answer.problem}; shown as unknown.`);
    return { phones: null, at: now };
  }

  async summary() {
    const today = londonDate(this.now());
    const [count, sentAllToday, cap] = await Promise.all([
      this.countPhones(),
      this.storage.countPushSends(today, "all"),
      this.congratsCap(today)
    ]);
    return {
      linked: this.configured,
      audience: {
        segment: this.pushSegment,
        phones: count.phones,
        counted_at: new Date(count.at * 1000).toISOString(),
        method: count.phones === null ? "unknown" : "onesignal_app_messageable_players"
      },
      sent_all_today: sentAllToday,
      congrats_cap: cap
    };
  }

  async congratsCap(today) {
    if (!this.congrats) {
      return null;
    }
    const [used, settings] = await Promise.all([
      this.storage.countCongratsPushes(today),
      this.congrats.getSettings()
    ]);
    return { used, cap: settings.pushCap };
  }

  // --- Test phones --------------------------------------------------------------

  // Reads one subscription from OneSignal (read-only): { found: false } or
  // { found: true, platform, lastSeen, subscribed }; null if OneSignal did
  // not answer.
  async lookupSubscription(subscriptionId) {
    const app = encodeURIComponent(this.appId);
    const identity = await this.get(`/apps/${app}/subscriptions/${encodeURIComponent(subscriptionId)}/user/identity`);
    if (identity.status === 404) {
      return { found: false };
    }
    const onesignalId = identity.json && identity.json.identity && identity.json.identity.onesignal_id;
    if (identity.status !== 200 || !onesignalId) {
      return null;
    }
    const user = await this.get(`/apps/${app}/users/by/onesignal_id/${encodeURIComponent(onesignalId)}`);
    if (user.status !== 200 || !user.json) {
      return null;
    }
    const subscriptions = Array.isArray(user.json.subscriptions) ? user.json.subscriptions : [];
    const subscription = subscriptions.find((item) => item && item.id === subscriptionId);
    if (!subscription) {
      return { found: false };
    }
    const lastActive = user.json.properties && user.json.properties.last_active;
    return {
      found: true,
      platform: platformOf(subscription.type),
      lastSeen: Number.isFinite(lastActive) && lastActive > 0 ? lastActive : null,
      subscribed: subscription.enabled === true && !(Number(subscription.notification_types) < 0)
    };
  }

  async listTestPhones() {
    let phones = await this.storage.listTestPhones();
    if (this.configured) {
      const due = phones.filter((phone) => this.now() - phone.checkedAt >= PHONE_REFRESH_SECONDS);
      if (due.length > 0) {
        const refresh = Promise.all(due.map((phone) => this.refreshPhone(phone)));
        await Promise.race([refresh, sleep(PHONE_REFRESH_BUDGET_MS)]);
        phones = await this.storage.listTestPhones();
      }
    }
    return {
      phones: phones.map(publicPhone),
      auto_import: "unsupported",
      how_to: HOW_TO
    };
  }

  async refreshPhone(phone) {
    try {
      const found = await this.lookupSubscription(phone.subscriptionId);
      if (!found) {
        return;
      }
      await this.storage.updateTestPhoneStatus(phone.id, found.found
        ? { platform: found.platform, lastSeen: found.lastSeen, subscribed: found.subscribed, checkedAt: this.now() }
        : { platform: phone.platform, lastSeen: phone.lastSeen, subscribed: false, checkedAt: this.now() });
    } catch (error) {
      console.warn(`[push] test phone ${phone.id}: refresh failed (${String(error && error.message).slice(0, 120)}).`);
    }
  }

  async addTestPhone(body) {
    this.requireConfigured();
    const input = body && typeof body === "object" ? body : {};
    const subscriptionId = typeof input.subscription_id === "string" ? input.subscription_id.trim().toLowerCase() : "";
    if (!UUID_PATTERN.test(subscriptionId)) {
      throw httpError(400, "Paste the phone's OneSignal Subscription ID (it looks like 1a2b3c4d-....).");
    }
    const name = cleanName(input.name);
    const existing = await this.storage.listTestPhones();
    if (existing.some((phone) => phone.subscriptionId === subscriptionId)) {
      throw httpError(409, "That phone is already on the list.");
    }
    if (existing.length >= MAX_TEST_PHONES) {
      throw httpError(400, `At most ${MAX_TEST_PHONES} test phones.`);
    }
    const found = await this.lookupSubscription(subscriptionId);
    if (!found) {
      throw httpError(502, "OneSignal did not answer. Try again in a minute.");
    }
    if (!found.found) {
      throw httpError(400, "OneSignal doesn't know that Subscription ID in this app. Check you copied the whole ID.");
    }
    const row = await this.storage.addTestPhone({
      subscriptionId,
      name,
      platform: found.platform,
      lastSeen: found.lastSeen,
      subscribed: found.subscribed,
      source: "manual",
      at: this.now()
    });
    if (!row) {
      throw httpError(409, "That phone is already on the list.");
    }
    return { phone: publicPhone(row) };
  }

  async renameTestPhone(id, body) {
    const phoneId = parseId(id);
    const name = cleanName(body && body.name);
    const row = phoneId === null ? null : await this.storage.renameTestPhone(phoneId, name, this.now());
    if (!row) {
      throw httpError(404, "No such test phone.");
    }
    return { phone: publicPhone(row) };
  }

  async removeTestPhone(id) {
    const phoneId = parseId(id);
    if (phoneId === null || !(await this.storage.deleteTestPhone(phoneId))) {
      throw httpError(404, "No such test phone.");
    }
    return { ok: true };
  }

  // --- Send ---------------------------------------------------------------------

  async send(body) {
    const input = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const key = typeof input.idempotency_key === "string" ? input.idempotency_key.trim() : "";
    if (!key || key.length > MAX_KEY || !KEY_PATTERN.test(key)) {
      throw httpError(400, "idempotency_key is required (letters, digits and : _ . - only).");
    }
    const target = input.target;
    if (target !== "test" && target !== "all") {
      throw httpError(400, 'target must be "test" or "all".');
    }
    const title = input.title === undefined || input.title === null ? "" : input.title;
    if (typeof title !== "string" || title.trim().length > MAX_TITLE) {
      throw httpError(400, `The title can be at most ${MAX_TITLE} characters.`);
    }
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text) {
      throw httpError(400, "The push text is required.");
    }
    if (text.length > MAX_TEXT) {
      throw httpError(400, `The push text can be at most ${MAX_TEXT} characters (it has ${text.length}).`);
    }
    let expectedPhones = null;
    if (input.expected_phones !== undefined && input.expected_phones !== null) {
      if (!Number.isInteger(input.expected_phones) || input.expected_phones < 0) {
        throw httpError(400, "expected_phones must be a whole number.");
      }
      expectedPhones = input.expected_phones;
    }
    const source = input.source === "scheduled" ? "scheduled" : "manual";

    // Test sends: ONLY the chosen phones' subscription IDs. Never a segment.
    let subscriptionIds = null;
    if (target === "test") {
      subscriptionIds = await this.testSubscriptionIds(input.test_phone_ids);
    } else if (input.test_phone_ids !== undefined && !(Array.isArray(input.test_phone_ids) && input.test_phone_ids.length === 0)) {
      throw httpError(400, 'test_phone_ids only goes with target "test".');
    }
    this.requireConfigured();

    const now = this.now();
    const today = londonDate(now);
    const claim = await this.storage.claimPushSend({
      key,
      target,
      source,
      expectedPhones,
      pushDate: today,
      at: now,
      staleBefore: now - STALE_SENDING_SECONDS
    });
    if (!claim.claimed) {
      const row = claim.row;
      if (row && row.target !== target) {
        throw httpError(409, "That idempotency_key was already used for a different target.");
      }
      if (row && row.status === "sending") {
        throw httpError(409, "This push is being sent right now.");
      }
      return duplicateReply(row);
    }

    const payload = {
      app_id: this.appId,
      contents: { en: text },
      idempotency_key: stableUuid(`manual-push:${key}`)
    };
    if (title.trim()) {
      payload.headings = { en: title.trim() };
    }
    if (target === "test") {
      payload.include_subscription_ids = subscriptionIds;
    } else {
      payload.included_segments = [this.pushSegment];
    }
    const outcome = await postNotification({
      fetchImpl: this.fetchImpl,
      url: this.oneSignalUrl,
      apiKey: this.apiKey,
      body: JSON.stringify(payload),
      retryDelaysMs: this.retryDelaysMs,
      logPrefix: "[push] manual"
    });
    const finishedAt = this.now();
    if (outcome.result === "ok") {
      const recipients = await this.recipientsFor(outcome.json, target, subscriptionIds, expectedPhones);
      await this.storage.finishPushSend(claim.row.id, {
        status: "sent",
        recipients,
        onesignalId: outcome.id,
        problem: "",
        pushDate: londonDate(finishedAt),
        at: finishedAt
      });
      console.log(`[push] ${source} push to ${target === "test" ? `${subscriptionIds.length} test phone(s)` : `"${this.pushSegment}"`}: sent (${recipients === null ? "?" : recipients} phones).`);
      return { status: "sent", recipients, onesignal_id: outcome.id };
    }
    const problem = outcome.result === "none"
      ? "OneSignal sent nothing (no subscribed phone to send to)"
      : outcome.problem || "OneSignal failed";
    await this.storage.finishPushSend(claim.row.id, {
      status: "failed",
      recipients: null,
      onesignalId: "",
      problem,
      pushDate: londonDate(finishedAt),
      at: finishedAt
    });
    throw httpError(502, `The push was not sent: ${problem}.`);
  }

  // The chosen phones' subscription IDs. 400 unless every id is on our list.
  async testSubscriptionIds(ids) {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw httpError(400, "Choose at least one test phone.");
    }
    if (ids.length > MAX_TEST_PHONES) {
      throw httpError(400, `At most ${MAX_TEST_PHONES} test phones.`);
    }
    const wanted = [];
    for (const id of ids) {
      const parsed = parseId(id);
      if (parsed === null) {
        throw httpError(400, "test_phone_ids must be test phone ids.");
      }
      if (!wanted.includes(parsed)) {
        wanted.push(parsed);
      }
    }
    const phones = await this.storage.listTestPhones();
    const result = [];
    for (const id of wanted) {
      const phone = phones.find((item) => item.id === id);
      if (!phone || !UUID_PATTERN.test(phone.subscriptionId)) {
        throw httpError(400, `Test phone ${id} is not on the list.`);
      }
      result.push(phone.subscriptionId);
    }
    return result;
  }

  // How many phones it went to: OneSignal's own number when it gives one,
  // else the number of test phones, else the summary's phone count (cached
  // 5 min, so normally the confirm box's number), else expected_phones.
  async recipientsFor(json, target, subscriptionIds, expectedPhones) {
    if (json && Number.isInteger(json.recipients)) {
      return json.recipients;
    }
    if (target === "test") {
      return subscriptionIds.length;
    }
    const count = (await this.countPhones()).phones;
    if (Number.isInteger(count)) {
      return count;
    }
    return expectedPhones;
  }

  // --- History ------------------------------------------------------------------

  async history(limitValue) {
    const parsed = Number.parseInt(limitValue, 10);
    const limit = Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, 200) : 50;
    const rows = await this.storage.listPushHistory(limit);
    return {
      rows: rows.map((row) => ({
        at: new Date(row.at * 1000).toISOString(),
        target: row.target === "test" ? "test" : "all",
        recipients: row.recipients,
        status: row.status,
        source: row.source
      }))
    };
  }
}

function duplicateReply(row) {
  const reply = { status: "duplicate", recipients: row ? row.recipients : null };
  if (row && row.onesignalId) {
    reply.onesignal_id = row.onesignalId;
  }
  return reply;
}

function publicPhone(row) {
  return {
    id: row.id,
    subscription_id: row.subscriptionId,
    name: row.name,
    platform: ["iPhone", "Android"].includes(row.platform) ? row.platform : "Other",
    last_seen: Number.isFinite(row.lastSeen) && row.lastSeen > 0 ? new Date(row.lastSeen * 1000).toISOString() : null,
    subscribed: row.subscribed === null || row.subscribed === undefined ? null : Boolean(row.subscribed),
    source: row.source === "onesignal" ? "onesignal" : "manual"
  };
}

function cleanName(value) {
  const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!name) {
    throw httpError(400, "Give the phone a name.");
  }
  if (name.length > MAX_NAME) {
    throw httpError(400, `The name can be at most ${MAX_NAME} characters.`);
  }
  return name;
}

function parseId(value) {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^\d{1,15}$/.test(text)) {
    return null;
  }
  const id = Number(text);
  return id > 0 ? id : null;
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer.unref) {
      timer.unref();
    }
  });
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

module.exports = {
  ManualPushService,
  HOW_TO,
  WHOLE_APP_SEGMENTS,
  MAX_TEST_PHONES
};
