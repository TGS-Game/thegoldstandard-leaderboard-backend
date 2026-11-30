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
//   3. Bell: a "high_score_approved" event to the support site (bell switch:
//      on | off). The title and message are written on the admin page
//      (/admin/congrats) and sent fully merged as data.title / data.message.
//   4. Push: OneSignal (push switch: on | off) to the PUSH_SEGMENT segment. At
//      most the daily limit (admin page; default PUSH_DAILY_CAP, 2) real
//      pushes per Europe/London day; over it only the bell goes out, and one
//      line says so in #depot-alerts.
//   5. One line to #depot-alerts per congratulations that went out; failures
//      go to #system-alerts (one alert per problem, then one "fixed").
//   Tests (admin page): "Test bell" = test_only bell (the support site's test
//   depots only); "Test push" = the PUSH_TEST_SEGMENT segment only. Both
//   ignore the switches and the daily limit and use the saved texts.
//   Legacy "test" switch values (from before the admin page) count as Off.
//
// Names and scores are taken from the packed username "Name-Country-Score",
// exactly as the game shows them. Keys are never logged.

const crypto = require("crypto");
const { compareEntries } = require("./ranking");

const DEFAULT_TEXT = "Congratulations to {name}, {score}, now {position} on the leaderboard!";
const DEFAULT_BELL_TITLE = "New SwitchMax high score!";
const DEFAULT_BELL_TEXT = DEFAULT_TEXT;
const PUSH_HEADING = "SwitchMax leaderboard";
const PUSH_APP_NAME = "SWITCHMAX";
const BELL_BUTTON_LABEL = "Play SwitchMax";
// Most characters per saved text (before merging), per field.
const LIMITS = { bellTitle: 120, bellText: 280, pushText: 200 };
const MAX_TEXT_LENGTH = LIMITS.pushText;
// The support site keeps at most 300 characters of each value it is sent, so
// every merged text is cut there too.
const MERGED_MAX_LENGTH = 300;
const MAX_PUSH_CAP = 20;
const TOP_N = 10;
const MODES = ["off", "on"];
const DEFAULT_BELL_MODE = "off";
const DEFAULT_PUSH_MODE = "off";
const DEFAULT_GAME_LINK = "https://support.thegoldstandard.com/auvesta/switchmax-game.html";
// Seconds between two tests of the same kind (stops double clicks).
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
const SETTING_KEYS = {
  bellMode: "congrats_bell_mode",
  pushMode: "congrats_push_mode",
  bellTitle: "congrats_bell_title",
  bellText: "congrats_bell_text",
  pushText: "congrats_push_text",
  pushCap: "congrats_push_cap",
  lastBellTest: "congrats_last_bell_test",
  lastPushTest: "congrats_last_push_test"
};
const TEXT_FIELDS = {
  bellTitle: { label: "The bell title", fallback: DEFAULT_BELL_TITLE },
  bellText: { label: "The bell message", fallback: DEFAULT_BELL_TEXT },
  pushText: { label: "The push message", fallback: DEFAULT_TEXT }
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

function modeLabel(mode) {
  return { off: "Off", on: "On" }[mode] || mode;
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
    // Default daily push limit (PUSH_DAILY_CAP); a limit saved on the admin
    // page replaces it.
    this.dailyCap = Number.isInteger(source.pushDailyCap) && source.pushDailyCap >= 0
      ? Math.min(source.pushDailyCap, MAX_PUSH_CAP)
      : 2;
    this.gameLink = source.gameLinkUrl || DEFAULT_GAME_LINK;
    // Last test per kind (this.now() seconds), for the double-click throttle.
    this.lastTestAt = { bell: -Infinity, push: -Infinity };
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

  // Saved settings with defaults filled in. Switches are "on" | "off" (a
  // legacy "test" or anything unknown reads as "off").
  async getSettings() {
    const keys = ["bellMode", "pushMode", "bellTitle", "bellText", "pushText", "pushCap"];
    const values = await Promise.all(keys.map((key) => this.storage.getSetting(SETTING_KEYS[key])));
    const stored = Object.fromEntries(keys.map((key, index) => [key, values[index]]));
    const text = (field) => {
      const value = stored[field];
      return typeof value === "string" && value.trim() ? value : TEXT_FIELDS[field].fallback;
    };
    const cap = parseCap(stored.pushCap);
    return {
      bellMode: parseMode(stored.bellMode) || DEFAULT_BELL_MODE,
      pushMode: parseMode(stored.pushMode) || DEFAULT_PUSH_MODE,
      bellTitle: text("bellTitle"),
      bellText: text("bellText"),
      pushText: text("pushText"),
      pushCap: cap === null ? this.dailyCap : cap
    };
  }

  // body: { bellMode?, pushMode?, bellTitle?, bellText?, pushText?, pushCap? }.
  // Everything is checked first; nothing is saved if one field is wrong. An
  // empty text means the default.
  async saveSettings(body) {
    const updates = [];
    for (const field of ["bellMode", "pushMode"]) {
      if (body[field] === undefined) {
        continue;
      }
      const mode = parseMode(body[field]);
      if (!mode) {
        throw httpError(400, `${field === "bellMode" ? "The bell" : "The push"} switch must be "on" or "off".`);
      }
      updates.push([SETTING_KEYS[field], mode]);
    }
    for (const field of Object.keys(TEXT_FIELDS)) {
      if (body[field] === undefined) {
        continue;
      }
      const { label } = TEXT_FIELDS[field];
      if (typeof body[field] !== "string") {
        throw httpError(400, `${label} must be text.`);
      }
      const text = body[field].trim();
      if (text.length > LIMITS[field]) {
        throw httpError(400, `${label} can be at most ${LIMITS[field]} characters (it has ${text.length}).`);
      }
      const unknown = unknownTags(text);
      if (unknown.length > 0) {
        throw httpError(400,
          `${label} uses ${unknown.length === 1 ? "a merge tag" : "merge tags"} we don't know: ${unknown.join(" ")}. ` +
          `You can use ${MERGE_TAGS.map((tag) => `{${tag}}`).join(", ")}.`);
      }
      updates.push([SETTING_KEYS[field], text]);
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

  // Everything the /admin/congrats page shows. Never contains a key.
  async adminState() {
    const settings = await this.getSettings();
    const today = londonDate(this.now());
    const [sentToday, recent, lastSent, bellTest, pushTest] = await Promise.all([
      this.storage.countCongratsPushes(today),
      this.storage.listCongrats(20),
      this.storage.lastCongratsSent(),
      this.storage.getSetting(SETTING_KEYS.lastBellTest),
      this.storage.getSetting(SETTING_KEYS.lastPushTest)
    ]);
    const sample = this.sampleValues();
    const state = {
      settings,
      defaults: {
        bellTitle: DEFAULT_BELL_TITLE,
        bellText: DEFAULT_BELL_TEXT,
        pushText: DEFAULT_TEXT,
        pushCap: this.dailyCap
      },
      limits: { ...LIMITS, merged: MERGED_MAX_LENGTH, pushCapMax: MAX_PUSH_CAP },
      mergeTags: MERGE_TAGS.map((tag) => ({ tag: `{${tag}}`, meaning: MERGE_TAG_INFO[tag], example: sample[tag] })),
      sample,
      delayMinutes: this.delaySeconds / 60,
      testThrottleSeconds: TEST_THROTTLE_SECONDS,
      bell: {
        configured: this.supportNotifier.configured,
        mode: settings.bellMode,
        buttonLabel: BELL_BUTTON_LABEL,
        preview: {
          title: mergeText(settings.bellTitle, sample),
          message: mergeText(settings.bellText, sample)
        },
        lastSent: lastSent.bell,
        lastTest: safeJson(bellTest)
      },
      push: {
        configured: this.pushConfigured,
        mode: settings.pushMode,
        heading: PUSH_HEADING,
        appName: PUSH_APP_NAME,
        segment: this.pushSegment,
        testSegment: this.pushTestSegment,
        sentToday,
        dailyCap: settings.pushCap,
        preview: mergeText(settings.pushText, sample),
        lastSent: lastSent.push,
        lastTest: safeJson(pushTest)
      },
      recent: recent.map(publicRow)
    };
    state.summary = summarise(state);
    return state;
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
    const bell = await this.sendBell(settings.bellMode, settings, row.entryId, row.publicKey, values);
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

  // "Test bell" / "Test push" on the admin page: sample values, the SAVED
  // texts, whatever the switches say (and, for the push, the daily limit).
  // channel: "bell" (test_only: the support site's test depots) or "push"
  // (the test segment). One test per kind per 20 s (429 otherwise).
  async sendTest(channel) {
    if (!["bell", "push"].includes(channel)) {
      throw httpError(404, "Unknown test.");
    }
    const now = this.now();
    const waited = now - this.lastTestAt[channel];
    if (waited < TEST_THROTTLE_SECONDS) {
      throw httpError(429, `Please wait ${Math.ceil(TEST_THROTTLE_SECONDS - waited)} seconds before the next test ${channel}.`);
    }
    this.lastTestAt[channel] = now;
    const ref = `test-${crypto.randomUUID()}`;
    const values = this.sampleValues();
    const settings = await this.getSettings();
    let bell = "";
    let push = "";
    if (channel === "bell") {
      bell = await this.sendBell("on", settings, ref, "", values, { test: true });
    } else {
      push = await this.sendPush("on", settings, `leaderboard-top10:${ref}`, values, { test: true });
    }
    const result = channel === "bell" ? bell : push;
    await this.storage.recordCongratsTest({
      entryId: ref,
      createdAt: now,
      name: values.name,
      scoreText: values.score,
      position: values.position,
      country: values.country,
      bellResult: bell,
      pushResult: push,
      pushDate: londonDate(now)
    });
    await this.storage.setSetting(
      channel === "bell" ? SETTING_KEYS.lastBellTest : SETTING_KEYS.lastPushTest,
      JSON.stringify({ at: now, result }),
      now
    );
    if (result === "test") {
      const where = channel === "bell" ? "bell (depot 5000 only)" : `app push ("${this.pushTestSegment}" only)`;
      await this.teamLine(`TEST: Leaderboard: test ${where} sent for ${values.name}, ${values.score}, now ${values.position}`);
    }
    const sent = channel === "bell"
      ? { title: mergeText(settings.bellTitle, values), message: mergeText(settings.bellText, values) }
      : { heading: PUSH_HEADING, message: mergeText(settings.pushText, values) };
    return { channel, result, sent };
  }

  // --- Bell (support site) ------------------------------------------------------

  // "off" | "test" (test bell: delivered to the test depots only) | "sent" |
  // "automation off" (the support site's "New high score" automation is
  // switched off) | "failed".
  async sendBell(mode, settings, entryId, publicKey, values, { test = false } = {}) {
    if (mode !== "on") {
      return "off";
    }
    if (!this.supportNotifier.configured) {
      // Logs "notifications: off (no secret)" once.
      await this.supportNotifier.send("high_score_approved");
      return "off";
    }
    const key = test
      ? `leaderboard:top10-test:${entryId}`
      : `leaderboard:top10:${shortId(publicKey)}:${entryId}`;
    // title / message: fully merged, so the support site's template can be
    // just "{title}" and "{message}".
    const data = {
      player_name: values.name,
      name: values.name,
      score: values.score,
      position: values.position,
      country: values.country,
      entry_id: entryId,
      title: mergeText(settings.bellTitle, values),
      message: mergeText(settings.bellText, values)
    };
    const result = await this.supportNotifier.send("high_score_approved", key, data, { testOnly: test });
    if (result === "skipped_off") {
      // Delivered, but the support site's "New high score" automation is off.
      await this.problem(BELL_ALERT_KEY, false, () => "", BELL_FIXED);
      return "automation off";
    }
    const ok = result === "sent";
    await this.problem(BELL_ALERT_KEY, !ok, () =>
      `Leaderboard: a top-10 congratulations for ${values.name} could not be put on the support site's bell ` +
      `(${result === "rejected" ? "the support site refused it: check NOTIFICATIONS_EVENT_SECRET on both apps" : "the support site did not answer after 3 tries"}). ` +
      "Check the support site is up and the leaderboard logs ([notify]).",
    BELL_FIXED);
    if (!ok) {
      return "failed";
    }
    return test ? "test" : "sent";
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
        console.log(`[congrats] push: daily limit of ${settings.pushCap} reached; bell only.`);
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

  // One line to #depot-alerts (team channel) per real congratulations: the
  // daily-limit line when the push was skipped by the limit, else a line when
  // something went out.
  async report(values, bell, push, cap) {
    if (push === "capped") {
      return this.teamLine(cappedLine(values, bell, cap));
    }
    if (bell !== "sent" && push !== "sent") {
      return false;
    }
    const bellLabel = { sent: "on", off: "off" }[bell] || bell;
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

// "Top-10 push skipped for Ann (3rd): today's limit of 2 app pushes is used
// up. The support-site bell still went out."
function cappedLine(values, bell, cap) {
  const bellPart = {
    sent: "The support-site bell still went out.",
    off: "The support-site bell is switched off, so nothing went out.",
    "automation off": "The support-site bell did not show either (the support site's \"New high score\" automation is off).",
    failed: "The support-site bell failed too (see #system-alerts)."
  }[bell] || `Support-site bell: ${bell}.`;
  return `Top-10 push skipped for ${values.name} (${values.position}): today's limit of ${cap} app ` +
    `push${cap === 1 ? " is" : "es is"} used up. ${bellPart}`;
}

// The plain-English summary at the top of the admin page.
function summarise(state) {
  const bellOn = state.settings.bellMode === "on";
  const pushOn = state.settings.pushMode === "on";
  const cap = state.settings.pushCap;
  const how = `When an entry you approve puts someone in the top 10, we wait ${state.delayMinutes} minutes, ` +
    "check they're still in the top 10 (and that the same player hasn't already been congratulated for an equal " +
    "or better place), then send: a bell on the support site to every customer who logs in there, and a push to " +
    `all app users (the "${state.push.segment}" segment), at most ${cap} push${cap === 1 ? "" : "es"} a day; ` +
    "after that, only the bell.";
  let now;
  if (!bellOn && !pushOn) {
    now = "Right now: bell Off, push Off, so nothing is sent.";
  } else if (bellOn && pushOn) {
    now = "Right now: bell On, push On.";
  } else if (bellOn) {
    now = "Right now: bell On, push Off, so only the bell is sent.";
  } else {
    now = "Right now: bell Off, push On, so only the app push is sent.";
  }
  const gaps = [];
  if (bellOn && !state.bell.configured) {
    gaps.push("the bell is not connected (NOTIFICATIONS_EVENT_SECRET is not set), so no bell reaches the support site");
  }
  if (pushOn && !state.push.configured) {
    gaps.push("app pushes are not connected (ONESIGNAL_APP_ID or ONESIGNAL_API_KEY is not set), so no push goes out");
  }
  return { how, now: gaps.length ? `${now} But ${gaps.join("; and ")}.` : now };
}

function publicRow(row) {
  return {
    entryRef: row.isTest ? "test" : shortId(row.entryId),
    isTest: row.isTest,
    status: row.status,
    reason: row.reason,
    name: row.name,
    score: row.scoreText,
    position: row.position,
    bell: row.bellResult,
    push: row.pushResult,
    createdAt: row.createdAt,
    dueAt: row.dueAt,
    processedAt: row.processedAt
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
  modeLabel,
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
  DEFAULT_BELL_TITLE,
  DEFAULT_BELL_TEXT,
  DEFAULT_GAME_LINK,
  MERGE_TAGS
};
