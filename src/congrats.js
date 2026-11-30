// Top-10 congratulations: when an admin approves a leaderboard entry (Extra
// set to "yes"), and it is still approved and in the top 10 a few minutes
// later, congratulate the player on the support site's bell and with an app
// push (OneSignal).
//
// Flow:
//   1. adminUpsertEntry sees Extra go from not-"yes" to "yes" on the live
//      board and calls onApproved(): one queue row per entry id, due after
//      CONGRATS_DELAY_MINUTES (default 10), so a mistaken approval can be
//      undone in time.
//   2. A worker (every ~30 s) re-reads each due entry. Nothing is sent
//      (status "cancelled", with the reason) if it was deleted, is no longer
//      approved, is not in the top 10 of the approved entries, or the same
//      player (same display name) already held that place or a better one.
//   3. Bell: a "high_score_approved" event to the support site, ALWAYS (when
//      NOTIFICATIONS_EVENT_SECRET is set). The support site owns the bell: its
//      Notifications admin has the On/Off switch and the title/text template
//      (filled from data.name, score, position, country, link). When its
//      switch is Off it answers "skipped_off": that is normal, not a problem.
//   4. Push: OneSignal (push switch: on | off) to the PUSH_SEGMENT segment. At
//      most the daily limit (default PUSH_DAILY_CAP, 2) real pushes per
//      Europe/London day; over it no push, and one line says so in
//      #depot-alerts.
//   5. One line to #depot-alerts per congratulations that actually went out
//      (bell shown or push sent); failures go to #system-alerts (one alert per
//      problem, then one "fixed").
//   The push settings (switch, text, daily limit) and "Test push" (the
//   PUSH_TEST_SEGMENT segment only) are reached by the support site's
//   Notifications admin over a server-to-server API (Bearer
//   LEADERBOARD_CONGRATS_TOKEN, see app.js). Legacy "test" switch values
//   count as Off.
//
// Names and scores are taken from the packed username "Name-Country-Score",
// exactly as the game shows them. Keys are never logged.

const crypto = require("crypto");
const { compareEntries } = require("./ranking");

const DEFAULT_TEXT = "Congratulations to {name}, {score}, now {position} on the leaderboard!";
const PUSH_HEADING = "SwitchMax leaderboard";
// Most characters in the saved push text (before merging).
const MAX_TEXT_LENGTH = 200;
// Merged texts are cut to 300 characters.
const MERGED_MAX_LENGTH = 300;
const MAX_PUSH_CAP = 20;
const TOP_N = 10;
const MODES = ["off", "on"];
const DEFAULT_PUSH_MODE = "off";
const DEFAULT_GAME_LINK = "https://support.thegoldstandard.com/auvesta/switchmax-game.html";
// Seconds between two test pushes (stops double clicks).
const TEST_THROTTLE_SECONDS = 20;
const DEFAULT_ONESIGNAL_URL = "https://api.onesignal.com/notifications?c=push";
const DEFAULT_PUSH_SEGMENT = "Subscribed Users";
const DEFAULT_PUSH_TEST_SEGMENT = "Test Users";
const PUSH_TIMEOUT_MS = 10000;
const PUSH_MAX_TRIES = 3;
const PUSH_RETRY_DELAYS_MS = [2000, 8000];
const MAX_RETRY_AFTER_MS = 60000;
const LEASE_SECONDS = 120;
const BATCH_SIZE = 10;
const MERGE_TAGS = ["name", "country", "score", "position", "link"];
const MERGE_TAG_INFO = {
  name: "The player's name, as shown on the leaderboard",
  country: "The player's country",
  score: "The score, as shown on the leaderboard",
  position: "The player's new place on the leaderboard",
  link: "Link to the game on the support site"
};
// Made-up fixed namespace for the push idempotency UUIDs (UUID v5 style).
const UUID_NAMESPACE = "6f1c2b8e-3d4a-4c5b-9e7f-0a1b2c3d4e5f";
const BELL_ALERT_KEY = "congrats_bell";
const PUSH_ALERT_KEY = "congrats_push";
const BELL_FIXED = "Leaderboard: fixed. Top-10 congratulations reach the support site's bell again.";
// app_settings keys read here. Older rows (congrats_bell_mode,
// congrats_bell_title, congrats_bell_text, congrats_last_bell_test) are left
// in the table but no longer read: the support site owns the bell.
const SETTING_KEYS = {
  pushMode: "congrats_push_mode",
  pushText: "congrats_push_text",
  pushCap: "congrats_push_cap",
  lastPushTest: "congrats_last_push_test"
};
const SAMPLE = { name: "Test Player", score: "2.25g", position: "3rd", country: "United Kingdom" };

// Approved = the Extra field is "yes" (spaces around it ignored).
function isApproved(extra) {
  return typeof extra === "string" && extra.trim() === "yes";
}

// "Name-Country-Score" -> { name, country, scoreText }. The name is the part
// before the first "-" (as the game shows it), the score the part after the
// last "-", the country everything in between. Missing parts are "".
function parsePackedUsername(username) {
  const text = typeof username === "string" ? username.trim() : "";
  const parts = text.split("-");
  const name = parts[0].trim();
  if (parts.length === 1) {
    return { name, country: "", scoreText: "" };
  }
  const last = parts[parts.length - 1].trim();
  if (parts.length === 2) {
    return isScoreText(last) ? { name, country: "", scoreText: last } : { name, country: last, scoreText: "" };
  }
  return { name, country: parts.slice(1, -1).join("-").trim(), scoreText: last };
}

function isScoreText(value) {
  return /^\d+(\.\d+)?$/.test(value);
}

// "2.25g": the score as the board shows it, else the stored score / 100.
function displayScore(entry) {
  const { scoreText } = parsePackedUsername(entry.username);
  if (isScoreText(scoreText)) {
    return `${scoreText}g`;
  }
  return `${(Number(entry.score) / 100).toFixed(2)}g`;
}

function displayName(username) {
  return parsePackedUsername(username).name;
}

function sameName(a, b) {
  return displayName(a).toLowerCase() === displayName(b).toLowerCase();
}

// 1 -> "1st", 2 -> "2nd", 3 -> "3rd", 4 -> "4th", 11 -> "11th", 22 -> "22nd".
function ordinal(n) {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) {
    return `${n}th`;
  }
  const suffix = { 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th";
  return `${n}${suffix}`;
}

// Approved entries in the game's order (descending), each with its rank.
function approvedRanking(entries) {
  return entries
    .filter((entry) => isApproved(entry.extra))
    .sort((left, right) => compareEntries(left, right, false));
}

// Decides whether `entry` deserves a congratulations. Returns
// { send: true, rank } or { send: false, reason, rank }.
function decide(entries, entry) {
  const ranking = approvedRanking(entries);
  const index = ranking.findIndex((item) => item.id === entry.id);
  if (index < 0) {
    return { send: false, reason: "no longer approved" };
  }
  const rank = index + 1;
  if (rank > TOP_N) {
    return { send: false, reason: `not in the top ${TOP_N} (${ordinal(rank)})`, rank };
  }
  // The same player's best place among their OTHER approved entries, in the
  // ranking without this entry.
  const without = ranking.filter((item) => item.id !== entry.id);
  const previous = without.findIndex((item) => sameName(item.username, entry.username));
  if (previous >= 0 && previous + 1 <= rank) {
    return {
      send: false,
      reason: `same player was already ${ordinal(previous + 1)} (needs a better place)`,
      rank
    };
  }
  return { send: true, rank };
}

// Fills {name} {country} {score} {position} {link}; unknown tags are removed
// (saving refuses them, see unknownTags). Spaces are tidied (line breaks are
// kept) and the text is cut to 300 characters.
function mergeText(template, values, maxLength = MERGED_MAX_LENGTH) {
  const text = String(template || DEFAULT_TEXT).replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, tag) =>
    MERGE_TAGS.includes(tag) && values[tag] !== undefined && values[tag] !== null ? String(values[tag]) : ""
  );
  return text
    .replace(/[ \t]+/g, " ")
    .replace(/ +([,.!?])/g, "$1")
    .replace(/,(\s*,)+/g, ",")
    .trim()
    .slice(0, maxLength);
}

// Every {...} in the text that is not a merge tag, e.g. ["{nme}"].
function unknownTags(text) {
  const found = [];
  for (const match of String(text).matchAll(/\{([^{}]*)\}/g)) {
    if (!MERGE_TAGS.includes(match[1]) && !found.includes(match[0])) {
      found.push(match[0]);
    }
  }
  return found;
}

// Stable UUID (v5 layout: SHA-1 of a fixed namespace + the name) so every
// try for one congratulations carries the same OneSignal idempotency_key.
function stableUuid(name) {
  const namespace = Buffer.from(UUID_NAMESPACE.replace(/-/g, ""), "hex");
  const hash = crypto.createHash("sha1").update(namespace).update(String(name)).digest();
  const bytes = hash.subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// "YYYY-MM-DD" in Europe/London for a unix time in seconds.
function londonDate(unixSeconds) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date(unixSeconds * 1000));
}

// "on" | "off", else null. A legacy stored "test" is not a mode any more:
// getSettings() reads it as "off".
function parseMode(value) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return MODES.includes(text) ? text : null;
}

// A whole number 0..20 (a number or digits), else null.
function parseCap(value) {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 && value <= MAX_PUSH_CAP ? value : null;
  }
  if (typeof value === "string" && /^\s*\d{1,2}\s*$/.test(value)) {
    const number = Number(value.trim());
    return number <= MAX_PUSH_CAP ? number : null;
  }
  return null;
}

class CongratsService {
  constructor({ storage, config, alerter, supportNotifier, livePublicKeys, fetchImpl, now }) {
    const source = (config && config.congrats) || {};
    this.storage = storage;
    this.alerter = alerter;
    this.supportNotifier = supportNotifier;
    this.livePublicKeys = Array.isArray(livePublicKeys) ? livePublicKeys : [];
    this.fetchImpl = fetchImpl || ((...args) => fetch(...args));
    this.now = typeof now === "function" ? now : () => Math.floor(Date.now() / 1000);
    this.delaySeconds = (Number.isInteger(source.delayMinutes) && source.delayMinutes >= 0 ? source.delayMinutes : 10) * 60;
    // Default daily push limit (PUSH_DAILY_CAP); a saved limit
    // (congrats_push_cap) replaces it.
    this.dailyCap = Number.isInteger(source.pushDailyCap) && source.pushDailyCap >= 0
      ? Math.min(source.pushDailyCap, MAX_PUSH_CAP)
      : 2;
    this.gameLink = source.gameLinkUrl || DEFAULT_GAME_LINK;
    // Last test push (this.now() seconds), for the double-click throttle.
    this.lastTestAt = -Infinity;
    this.tickMs = Number.isInteger(source.tickMs) && source.tickMs > 0 ? source.tickMs : 30000;
    this.appId = source.oneSignalAppId || "";
    this.apiKey = source.oneSignalApiKey || "";
    this.oneSignalUrl = source.oneSignalUrl || DEFAULT_ONESIGNAL_URL;
    this.pushSegment = source.pushSegment || DEFAULT_PUSH_SEGMENT;
    this.pushTestSegment = source.pushTestSegment || DEFAULT_PUSH_TEST_SEGMENT;
    this.pushRetryDelaysMs = Array.isArray(source.pushRetryDelaysMs) ? source.pushRetryDelaysMs : PUSH_RETRY_DELAYS_MS;
    this.pushTimeoutMs = Number.isInteger(source.pushTimeoutMs) && source.pushTimeoutMs > 0 ? source.pushTimeoutMs : PUSH_TIMEOUT_MS;
    this.pushOffLogged = false;
    this.timer = null;
    this.running = false;
    this.again = false;
    this.idle = Promise.resolve();
  }

  get pushConfigured() {
    return Boolean(this.appId && this.apiKey);
  }

  describe() {
    const push = this.pushConfigured
      ? `push via OneSignal (segment "${this.pushSegment}", test segment "${this.pushTestSegment}", default limit ${this.dailyCap}/day)`
      : "push off (ONESIGNAL_APP_ID or ONESIGNAL_API_KEY not set)";
    return `Top-10 congratulations: on approval, checked after ${this.delaySeconds / 60} min; ${push}.`;
  }

  start() {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => this.kick(), this.tickMs);
    this.timer.unref();
    this.kick();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    return this.idle;
  }

  // --- Settings ---------------------------------------------------------------

  // Saved push settings with defaults filled in. The switch is "on" | "off"
  // (a legacy "test" or anything unknown reads as "off").
  async getSettings() {
    const keys = ["pushMode", "pushText", "pushCap"];
    const values = await Promise.all(keys.map((key) => this.storage.getSetting(SETTING_KEYS[key])));
    const stored = Object.fromEntries(keys.map((key, index) => [key, values[index]]));
    const cap = parseCap(stored.pushCap);
    return {
      pushMode: parseMode(stored.pushMode) || DEFAULT_PUSH_MODE,
      pushText: typeof stored.pushText === "string" && stored.pushText.trim() ? stored.pushText : DEFAULT_TEXT,
      pushCap: cap === null ? this.dailyCap : cap
    };
  }

  // body: { pushMode?, pushText?, pushCap? } (other keys are ignored).
  // Everything is checked first; nothing is saved if one field is wrong. An
  // empty text means the default.
  async saveSettings(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw httpError(400, "Send a JSON object.");
    }
    const updates = [];
    if (body.pushMode !== undefined) {
      const mode = parseMode(body.pushMode);
      if (!mode) {
        throw httpError(400, 'The push switch must be "on" or "off".');
      }
      updates.push([SETTING_KEYS.pushMode, mode]);
    }
    if (body.pushText !== undefined) {
      if (typeof body.pushText !== "string") {
        throw httpError(400, "The push message must be text.");
      }
      const text = body.pushText.trim();
      if (text.length > MAX_TEXT_LENGTH) {
        throw httpError(400, `The push message can be at most ${MAX_TEXT_LENGTH} characters (it has ${text.length}).`);
      }
      const unknown = unknownTags(text);
      if (unknown.length > 0) {
        throw httpError(400,
          `The push message uses ${unknown.length === 1 ? "a merge tag" : "merge tags"} we don't know: ${unknown.join(" ")}. ` +
          `You can use ${MERGE_TAGS.map((tag) => `{${tag}}`).join(", ")}.`);
      }
      updates.push([SETTING_KEYS.pushText, text]);
    }
    if (body.pushCap !== undefined) {
      const cap = parseCap(body.pushCap);
      if (cap === null) {
        throw httpError(400, `The daily push limit must be a whole number from 0 to ${MAX_PUSH_CAP}.`);
      }
      updates.push([SETTING_KEYS.pushCap, String(cap)]);
    }
    const at = this.now();
    for (const [key, value] of updates) {
      await this.storage.setSetting(key, value, at);
    }
    return this.adminState();
  }

  // What the support site's Notifications admin shows (GET
  // /admin/api/congrats). Never contains a key, a player name or an entry id.
  async adminState() {
    const settings = await this.getSettings();
    const today = londonDate(this.now());
    const [sentToday, recent, lastSent, pushTest] = await Promise.all([
      this.storage.countCongratsPushes(today),
      this.storage.listCongrats(20),
      this.storage.lastCongratsSent(),
      this.storage.getSetting(SETTING_KEYS.lastPushTest)
    ]);
    const sample = this.sampleValues();
    const lastTest = safeJson(pushTest);
    return {
      settings: { pushMode: settings.pushMode, pushText: settings.pushText },
      defaultPushText: DEFAULT_TEXT,
      mergeTags: MERGE_TAGS.map((tag) => ({ tag: `{${tag}}`, meaning: MERGE_TAG_INFO[tag], example: sample[tag] })),
      maxTextLength: MAX_TEXT_LENGTH,
      delayMinutes: this.delaySeconds / 60,
      push: {
        configured: this.pushConfigured,
        segment: this.pushSegment,
        testSegment: this.pushTestSegment,
        sentToday,
        dailyCap: settings.pushCap,
        defaultCap: this.dailyCap,
        lastSent: lastSent && lastSent.push ? { at: isoTime(lastSent.push.at), position: lastSent.push.position } : null,
        lastTest: lastTest && typeof lastTest === "object" ? { at: isoTime(lastTest.at), result: lastTest.result } : null
      },
      recent: recent.map(publicRow)
    };
  }

  sampleValues() {
    return { ...SAMPLE, link: this.gameLink };
  }

  // Merge values of a real entry, as the leaderboard shows them.
  valuesFor(entry, rank) {
    return {
      name: displayName(entry.username),
      score: displayScore(entry),
      position: rank ? ordinal(rank) : "",
      country: parsePackedUsername(entry.username).country,
      link: this.gameLink
    };
  }

  // --- Trigger ------------------------------------------------------------------

  // Called by adminUpsertEntry on approval. Resolves "queued" | "requeued" |
  // "duplicate" | "skipped" (not the live board) | "failed". Never rejects.
  async onApproved({ id, publicKey, userGuid }) {
    if (!this.livePublicKeys.includes(publicKey)) {
      return "skipped";
    }
    const now = this.now();
    try {
      const result = await this.storage.enqueueCongrats({
        entryId: id,
        publicKey,
        userGuid,
        createdAt: now,
        dueAt: now + this.delaySeconds
      });
      console.log(`[congrats] entry ${shortId(id)} approved: ${result}, check in ${this.delaySeconds / 60} min.`);
      return result;
    } catch (error) {
      console.error(`[congrats] could not queue entry ${shortId(id)}: ${String(error && error.message).slice(0, 200)}`);
      this.alerter
        .immediate(
          "congrats_queue_write",
          "Leaderboard: an approved entry could not be queued for its top-10 congratulations (the leaderboard " +
          "database refused the write), so no bell or push will go out for it. Check the leaderboard Postgres " +
          "service and logs.",
          { channel: "system" }
        )
        .catch(() => {});
      return "failed";
    }
  }

  // --- Worker --------------------------------------------------------------------

  kick() {
    if (this.running) {
      this.again = true;
      return this.idle;
    }
    this.running = true;
    this.idle = this.pass()
      .catch((error) => console.error(`[congrats] pass failed: ${String(error && error.message).slice(0, 200)}`))
      .finally(() => {
        this.running = false;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
    return this.idle;
  }

  async pass() {
    for (;;) {
      const rows = await this.storage.claimDueCongrats(this.now(), BATCH_SIZE, LEASE_SECONDS);
      if (rows.length === 0) {
        return;
      }
      for (const row of rows) {
        await this.process(row);
      }
    }
  }

  async process(row) {
    const entry = await this.storage.getEntry(row.publicKey, row.userGuid);
    if (!entry || entry.id !== row.entryId) {
      return this.cancel(row, "entry deleted");
    }
    if (!isApproved(entry.extra)) {
      return this.cancel(row, "no longer approved");
    }
    const entries = await this.storage.listEntries(row.publicKey);
    const verdict = decide(entries, entry);
    const values = this.valuesFor(entry, verdict.rank);
    if (!verdict.send) {
      return this.cancel(row, verdict.reason, values);
    }

    const settings = await this.getSettings();
    const bell = await this.sendBell(row.entryId, row.publicKey, values);
    const push = await this.sendPush(settings.pushMode, settings, `leaderboard-top10:${row.entryId}`, values);

    await this.storage.finishCongrats(row.id, {
      status: "done",
      reason: "",
      name: values.name,
      scoreText: values.score,
      position: values.position,
      country: values.country,
      bellResult: bell,
      pushResult: push,
      pushDate: londonDate(this.now()),
      processedAt: this.now()
    });
    console.log(`[congrats] entry ${shortId(row.entryId)} ${values.position}: bell ${bell}, push ${push}.`);
    await this.report(values, bell, push, settings.pushCap);
    return { bell, push };
  }

  async cancel(row, reason, values = {}) {
    await this.storage.finishCongrats(row.id, {
      status: "cancelled",
      reason,
      name: values.name || "",
      scoreText: values.score || "",
      position: values.position || "",
      country: values.country || "",
      bellResult: "",
      pushResult: "",
      pushDate: "",
      processedAt: this.now()
    });
    console.log(`[congrats] entry ${shortId(row.entryId)} not congratulated: ${reason}.`);
    return { cancelled: reason };
  }

  // "Test push": sample values and the SAVED push text, to the test segment
  // only, whatever the switch and the daily limit say. One test every 20 s
  // (429 otherwise). Resolves { result, text }.
  async sendTestPush() {
    const now = this.now();
    const waited = now - this.lastTestAt;
    if (waited < TEST_THROTTLE_SECONDS) {
      throw httpError(429, `Please wait ${Math.ceil(TEST_THROTTLE_SECONDS - waited)} seconds before the next test push.`);
    }
    this.lastTestAt = now;
    const ref = `test-${crypto.randomUUID()}`;
    const values = this.sampleValues();
    const settings = await this.getSettings();
    const result = await this.sendPush("on", settings, `leaderboard-top10:${ref}`, values, { test: true });
    await this.storage.recordCongratsTest({
      entryId: ref,
      createdAt: now,
      name: values.name,
      scoreText: values.score,
      position: values.position,
      country: values.country,
      bellResult: "",
      pushResult: result,
      pushDate: londonDate(now)
    });
    await this.storage.setSetting(SETTING_KEYS.lastPushTest, JSON.stringify({ at: now, result }), now);
    if (result === "test") {
      await this.teamLine(`TEST: Leaderboard: test app push ("${this.pushTestSegment}" only) sent for ${values.name}, ${values.score}, now ${values.position}`);
    }
    return { result, text: mergeText(settings.pushText, values) };
  }

  // --- Bell (support site) ------------------------------------------------------

  // "sent" | "automation off" (the support site's "New high score" switch is
  // Off: normal, not a problem) | "off" (NOTIFICATIONS_EVENT_SECRET not set) |
  // "failed". Never test_only: the support site does its own bell tests.
  async sendBell(entryId, publicKey, values) {
    if (!this.supportNotifier.configured) {
      // Logs "notifications: off (no secret)" once.
      await this.supportNotifier.send("high_score_approved");
      return "off";
    }
    const key = `leaderboard:top10:${shortId(publicKey)}:${entryId}`;
    // The support site fills its own template from these.
    const data = {
      name: values.name,
      player_name: values.name,
      score: values.score,
      position: values.position,
      country: values.country,
      entry_id: entryId,
      link: values.link
    };
    const result = await this.supportNotifier.send("high_score_approved", key, data);
    if (result === "skipped_off") {
      // Delivered, but the support site's switch is Off. Delivery works, so a
      // past delivery problem counts as fixed.
      await this.problem(BELL_ALERT_KEY, false, () => "", BELL_FIXED);
      return "automation off";
    }
    const ok = result === "sent";
    await this.problem(BELL_ALERT_KEY, !ok, () =>
      `Leaderboard: a top-10 congratulations for ${values.name} could not be put on the support site's bell ` +
      `(${result === "rejected" ? "the support site refused it: check NOTIFICATIONS_EVENT_SECRET on both apps" : "the support site did not answer after 3 tries"}). ` +
      "Check the support site is up and the leaderboard logs ([notify]).",
    BELL_FIXED);
    return ok ? "sent" : "failed";
  }

  // --- Push (OneSignal) ---------------------------------------------------------

  // "off" | "test" (test push to the test segment) | "sent" | "capped" |
  // "none" (no one to send to) | "failed".
  async sendPush(mode, settings, idempotencyName, values, { test = false } = {}) {
    if (mode !== "on") {
      return "off";
    }
    if (!this.pushConfigured) {
      if (!this.pushOffLogged) {
        this.pushOffLogged = true;
        console.log("[congrats] push: off (ONESIGNAL_APP_ID or ONESIGNAL_API_KEY not set).");
      }
      return "off";
    }
    const segment = test ? this.pushTestSegment : this.pushSegment;
    if (!test) {
      const sent = await this.storage.countCongratsPushes(londonDate(this.now()));
      if (sent >= settings.pushCap) {
        console.log(`[congrats] push: daily limit of ${settings.pushCap} reached; no push.`);
        return "capped";
      }
    }
    const body = JSON.stringify({
      app_id: this.appId,
      contents: { en: mergeText(settings.pushText, values) },
      headings: { en: PUSH_HEADING },
      included_segments: [segment],
      idempotency_key: stableUuid(idempotencyName)
    });
    const outcome = await this.pushAttempt(body, 1);
    const failed = outcome.result === "failed";
    await this.problem(PUSH_ALERT_KEY, failed, () =>
      `Leaderboard: a top-10 congratulations app push for ${values.name} failed (${outcome.problem}). ` +
      "Check ONESIGNAL_APP_ID / ONESIGNAL_API_KEY on the leaderboard service and that the segment " +
      `"${segment}" exists in OneSignal. The bell is not affected.`,
    "Leaderboard: fixed. Top-10 congratulations app pushes are going out again.");
    if (outcome.result === "ok") {
      return test ? "test" : "sent";
    }
    return outcome.result;
  }

  async pushAttempt(body, tryNumber) {
    let problem;
    let waitMs = this.pushRetryDelaysMs[tryNumber - 1] || 0;
    try {
      const response = await this.fetchImpl(this.oneSignalUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Key ${this.apiKey}`
        },
        body,
        signal: AbortSignal.timeout(this.pushTimeoutMs)
      });
      const text = await response.text().catch(() => "");
      if (response.ok) {
        const json = safeJson(text);
        if (json && json.id) {
          return { result: "ok" };
        }
        // 200 with no id: OneSignal created nothing (e.g. nobody in the segment).
        const errors = json && json.errors ? JSON.stringify(json.errors).slice(0, 200) : "no id";
        console.warn(`[congrats] push: OneSignal sent nothing (${errors}).`);
        return { result: "none" };
      }
      problem = `OneSignal HTTP ${response.status}${describeErrors(text)}`;
      if (response.status !== 429 && response.status < 500) {
        console.error(`[congrats] push refused: ${problem}; not retried.`);
        return { result: "failed", problem };
      }
      const retryAfter = Number.parseInt(response.headers.get("retry-after"), 10);
      if (Number.isFinite(retryAfter) && retryAfter >= 0) {
        waitMs = Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS);
      }
    } catch (error) {
      problem = error && error.name === "TimeoutError"
        ? `timeout after ${this.pushTimeoutMs} ms`
        : String((error && error.message) || error).slice(0, 200);
    }
    if (tryNumber >= PUSH_MAX_TRIES) {
      console.error(`[congrats] push: gave up after ${tryNumber} tries (${problem}).`);
      return { result: "failed", problem };
    }
    console.warn(`[congrats] push: try ${tryNumber} failed (${problem}); retrying.`);
    await sleep(waitMs);
    return this.pushAttempt(body, tryNumber + 1);
  }

  // --- Slack ----------------------------------------------------------------------

  async problem(key, active, problem, fixed) {
    try {
      await this.alerter.update(key, active, { minSeconds: 0, channel: "system", problem, fixed });
    } catch (error) {
      console.error(`[congrats] alert state failed: ${String(error && error.message).slice(0, 200)}`);
    }
  }

  // At most one line to #depot-alerts (team channel) per real
  // congratulations: the daily-limit line when the push was skipped by the
  // limit, else a line only when something actually went out (bell shown or
  // push sent). Bell switched off on the support site + push Off = no line.
  async report(values, bell, push, cap) {
    if (push === "capped") {
      return this.teamLine(cappedLine(values, bell, cap));
    }
    if (bell !== "sent" && push !== "sent") {
      return false;
    }
    const bellLabel = BELL_LABELS[bell] || bell;
    return this.teamLine(`Leaderboard: congratulations sent for ${values.name}, ${values.score}, now ${values.position} ` +
      `(bell: ${bellLabel}, push: ${push})`);
  }

  async teamLine(text) {
    try {
      return await this.alerter.send(text, "team");
    } catch (_error) {
      return false;
    }
  }
}

// Bell results as the team line shows them.
const BELL_LABELS = { sent: "on", "automation off": "off", off: "not connected" };

// "Top-10 push skipped for Ann (3rd): today's limit of 2 app pushes is used
// up. The support-site bell still went out."
function cappedLine(values, bell, cap) {
  const bellPart = {
    sent: "The support-site bell still went out.",
    off: "The support-site bell is not connected (NOTIFICATIONS_EVENT_SECRET is not set), so nothing went out.",
    "automation off": "The support-site bell is switched off (support site Notifications admin), so nothing went out.",
    failed: "The support-site bell failed too (see #system-alerts)."
  }[bell] || `Support-site bell: ${bell}.`;
  return `Top-10 push skipped for ${values.name} (${values.position}): today's limit of ${cap} app ` +
    `push${cap === 1 ? " is" : "es is"} used up. ${bellPart}`;
}

// Times are stored as Unix seconds; the support site's admin reads ISO strings.
function isoTime(t) {
  if (t == null || t === "") return null;
  const n = typeof t === "number" ? t : Number(t);
  const ms = Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(String(t));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// One row of the recent list for the support site's admin: counts and
// places only, never a player name, score or entry id.
function publicRow(row) {
  return {
    at: isoTime(row.processedAt || row.createdAt),
    isTest: row.isTest,
    status: row.status,
    reason: row.reason,
    position: row.position,
    bell: row.bellResult,
    push: row.pushResult
  };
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

function shortId(value) {
  return typeof value === "string" ? value.slice(0, 8) : "";
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

module.exports = {
  CongratsService,
  isApproved,
  parsePackedUsername,
  displayScore,
  displayName,
  ordinal,
  decide,
  mergeText,
  stableUuid,
  londonDate,
  parseMode,
  DEFAULT_TEXT,
  DEFAULT_PUSH_SEGMENT,
  DEFAULT_PUSH_TEST_SEGMENT,
  DEFAULT_ONESIGNAL_URL,
  BELL_ALERT_KEY,
  PUSH_ALERT_KEY,
  SAMPLE,
  unknownTags,
  parseCap,
  cappedLine,
  DEFAULT_GAME_LINK,
  MERGE_TAGS,
  MAX_TEXT_LENGTH
};
