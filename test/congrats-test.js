// Top-10 congratulations (bell + OneSignal app push) on approval. Uses the
// in-memory FakeStorage, a controllable clock, stubbed fetch for the support
// site and OneSignal, and two local mock Slack webhooks (team and system).
// No database, no network.
// Run: node test/congrats-test.js

const { LeaderboardService } = require("../src/service");
const { createApp } = require("../src/app");
const c = require("../src/congrats");
const { FakeStorage } = require("./fake-storage");
const h = require("./helpers");

const check = h.check;
const KEY = "536aec42d31fa4ec5c486c219f9821f6a145562fcb069c6f19f40786fdc38678";
const OTHER_KEY = "someotherboardkey";
const ADMIN_TOKEN = "test-admin-token";
const SECRET = "test-notify-secret";
const APP_ID = "00000000-0000-4000-8000-000000000001";
const API_KEY = "test-onesignal-key";
const AUTH = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const CONGRATS_TOKEN = "test-congrats-token-for-the-support-site";
const HUB = { Authorization: `Bearer ${CONGRATS_TOKEN}` };
const T0 = Date.UTC(2026, 10, 30, 12, 0, 0) / 1000; // 30 Nov 2026 12:00 UTC

const logs = [];
const capture = (...args) => logs.push(args.map(String).join(" "));
const printLine = console.log;
console.log = (...args) => {
  const line = args.map(String).join(" ");
  logs.push(line);
  if (/^\s+(PASS|FAIL)|^\n?===|RESULTS|ALL GREEN|Failures|^\s+- /.test(line)) {
    printLine(line);
  }
};
console.warn = capture;
console.error = capture;

const okJson = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  text: async () => JSON.stringify(body)
});

// One app with stubs. bell/push: arrays of answers (last one repeats).
async function setup({
  secret = SECRET,
  oneSignal = true,
  cap = 2,
  delay = 10,
  bellAnswers = [{ status: 202, body: { status: "scheduled" } }],
  pushAnswers = [{ status: 200, body: { id: "push-id-1" } }],
  storage,
  congratsToken = CONGRATS_TOKEN,
  adminToken = ADMIN_TOKEN
} = {}) {
  const slackTeam = await h.startMockServer(() => ({ status: 200, body: "ok" }));
  const slackSystem = await h.startMockServer(() => ({ status: 200, body: "ok" }));
  const config = {
    corsOrigin: "*",
    allowedPublicKeys: [],
    adminToken,
    congratsToken,
    sessionSecret: "test-session-secret",
    maxUsernameLength: 127,
    maxExtraLength: 100,
    observe: { enabled: false },
    slackWebhookUrl: `${slackTeam.url}/team`,
    slackSystemWebhookUrl: `${slackSystem.url}/system`,
    notifications: { eventSecret: secret, url: "https://support.example.test/api/notifications/events", retryDelaysMs: [5, 5] },
    congrats: {
      delayMinutes: delay,
      pushDailyCap: cap,
      oneSignalAppId: oneSignal ? APP_ID : "",
      oneSignalApiKey: oneSignal ? API_KEY : "",
      oneSignalUrl: "https://onesignal.example.test/notifications?c=push",
      pushRetryDelaysMs: [5, 5]
    }
  };
  const store = storage || new FakeStorage();
  const service = new LeaderboardService(store, config);
  const app = await h.listen(createApp(service, config));
  const bell = [];
  const push = [];
  if (service.congrats) {
    let clock = T0;
    service.congrats.now = () => clock;
    service.setClock = (value) => { clock = value; };
    service.advance = (seconds) => { clock += seconds; };
    service.supportNotifier.fetchImpl = async (url, options) => {
      bell.push({ url, headers: options.headers, json: JSON.parse(options.body) });
      const a = bellAnswers[Math.min(bell.length - 1, bellAnswers.length - 1)];
      if (a === "throw") throw new Error("connect ECONNREFUSED");
      return okJson(a.status, a.body);
    };
    service.congrats.fetchImpl = async (url, options) => {
      push.push({ url, headers: options.headers, json: JSON.parse(options.body), at: Date.now() });
      const a = pushAnswers[Math.min(push.length - 1, pushAnswers.length - 1)];
      if (a === "throw") throw new Error("connect ECONNREFUSED");
      return okJson(a.status, a.body, a.headers);
    };
  }
  const close = async () => {
    await app.close();
    await slackTeam.close();
    await slackSystem.close();
  };
  return { service, app, base: app.base, bell, push, slackTeam, slackSystem, close, storage: service.storage };
}

let guidCounter = 0;
// Saves an entry through the admin API (POST), like the admin page.
async function save(ctx, { guid, name, score, extra = "", key = KEY }) {
  const userGuid = guid || `guid-${++guidCounter}`;
  const res = await h.request(ctx.base, {
    method: "POST",
    path: "/admin/api/entries",
    headers: AUTH,
    body: { publicKey: key, userGuid, username: name, score, extra }
  });
  return { ...res, guid: userGuid, json: safeJson(res.body) };
}

async function put(ctx, guid, body, key = KEY) {
  const res = await h.request(ctx.base, {
    method: "PUT",
    path: `/admin/api/entries/${key}/${encodeURIComponent(guid)}`,
    headers: AUTH,
    body
  });
  return { ...res, json: safeJson(res.body) };
}

// Puts an entry straight into storage (no trigger), with a chosen updatedAt.
let seedCounter = 0;
async function seed(storage, { name, score, extra = "yes", updatedAt = 1000, key = KEY, id }) {
  const n = ++seedCounter;
  const entry = { id: id || `seed-${String(n).padStart(4, "0")}`, publicKey: key, userGuid: `seed-guid-${n}`, username: name, score, extra, createdAt: updatedAt, updatedAt };
  await storage.upsertEntry(entry);
  return entry;
}

const rows = (ctx) => ctx.storage.congrats;
const lastRow = (ctx) => rows(ctx)[rows(ctx).length - 1];
async function runDue(ctx) {
  ctx.service.advance(10 * 60);
  await ctx.service.congrats.kick();
  await h.sleep(60); // Slack posts are real HTTP to the local mocks
}
const teamTexts = (ctx) => ctx.slackTeam.requests.map((r) => JSON.parse(r.body).text);
const systemTexts = (ctx) => ctx.slackSystem.requests.map((r) => JSON.parse(r.body).text);
async function setModes(ctx, settings) {
  return h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/settings", headers: AUTH, body: settings });
}

async function testPush(ctx, headers = AUTH) {
  return h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/test-push", headers, body: {} });
}
async function getState(ctx, headers = AUTH) {
  return JSON.parse((await h.request(ctx.base, { path: "/admin/api/congrats", headers })).body);
}

function safeJson(text) {
  try { return JSON.parse(text); } catch (_e) { return null; }
}

async function main() {
  console.log("\n=== helpers: name, country, score parsing ===");
  {
    const p = c.parsePackedUsername("Test Player-United Kingdom-2.25");
    check("name with spaces, country with spaces, score", p.name === "Test Player" && p.country === "United Kingdom" && p.scoreText === "2.25", JSON.stringify(p));
    const d = c.parsePackedUsername("Bo-Guinea-Bissau-1.50");
    check("country with a dash keeps it", d.name === "Bo" && d.country === "Guinea-Bissau" && d.scoreText === "1.50", JSON.stringify(d));
    check("name only", JSON.stringify(c.parsePackedUsername("Solo")) === JSON.stringify({ name: "Solo", country: "", scoreText: "" }));
    check("name-score (no country)", JSON.stringify(c.parsePackedUsername("Ann-3.10")) === JSON.stringify({ name: "Ann", country: "", scoreText: "3.10" }));
    check("name-country (no score)", JSON.stringify(c.parsePackedUsername("Ann-GB")) === JSON.stringify({ name: "Ann", country: "GB", scoreText: "" }));
    check("display score from the username", c.displayScore({ username: "Ann-GB-2.25", score: 225 }) === "2.25g");
    check("display score fallback: score/100", c.displayScore({ username: "Solo", score: 1234 }) === "12.34g");
    check("display score fallback when last part is not a number", c.displayScore({ username: "Ann-GB-abc", score: 50 }) === "0.50g");
  }

  console.log("\n=== helpers: ordinal, merge text, uuid, London date ===");
  {
    const want = { 1: "1st", 2: "2nd", 3: "3rd", 4: "4th", 5: "5th", 9: "9th", 10: "10th", 11: "11th", 12: "12th", 13: "13th", 21: "21st", 22: "22nd", 23: "23rd", 111: "111th" };
    check("ordinals 1st..10th and teens", Object.entries(want).every(([n, s]) => c.ordinal(Number(n)) === s));
    const v = { name: "Test Player", score: "2.25g", position: "3rd", country: "United Kingdom" };
    check("default text merged", c.mergeText(c.DEFAULT_TEXT, v) === "Congratulations to Test Player, 2.25g, now 3rd on the leaderboard!", c.mergeText(c.DEFAULT_TEXT, v));
    check("country tag", c.mergeText("{name} from {country}", v) === "Test Player from United Kingdom");
    check("unknown tags removed", c.mergeText("Hi {name}{unknown} {foo}!", v) === "Hi Test Player!", c.mergeText("Hi {name}{unknown} {foo}!", v));
    check("merged text cut to 300 characters", c.mergeText("x".repeat(400), v).length === 300);
    check("{link} tag", c.mergeText("Play: {link}", { ...v, link: c.DEFAULT_GAME_LINK }) === "Play: https://support.thegoldstandard.com/auvesta/switchmax-game.html");
    check("line breaks kept", c.mergeText("Hi {name}\nWell done!", v) === "Hi Test Player\nWell done!");
    check("unknownTags: none for the five tags", c.unknownTags("{name} {country} {score} {position} {link}").length === 0);
    check("unknownTags: finds typos and odd ones, once each", JSON.stringify(c.unknownTags("{nme} {Name} {} {nme} { name }")) === JSON.stringify(["{nme}", "{Name}", "{}", "{ name }"]), JSON.stringify(c.unknownTags("{nme} {Name} {} {nme} { name }")));
    check("parseCap: 0..20 numbers and digit strings", c.parseCap(0) === 0 && c.parseCap(20) === 20 && c.parseCap("7") === 7 && c.parseCap(" 3 ") === 3);
    check("parseCap: refuses 21, -1, 1.5, '', 'abc', null", [21, -1, 1.5, "", "abc", null, "21", "1e1"].every((x) => c.parseCap(x) === null));
    check("parseMode: on/off only, legacy test refused", c.parseMode("on") === "on" && c.parseMode(" OFF ") === "off" && c.parseMode("test") === null);
    const u1 = c.stableUuid("leaderboard-top10:entry-1");
    check("stable UUID: same input, same UUID", u1 === c.stableUuid("leaderboard-top10:entry-1"));
    check("stable UUID: other input, other UUID", u1 !== c.stableUuid("leaderboard-top10:entry-2"));
    check("stable UUID: RFC 9562 v5 layout", /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(u1), u1);
    check("London date in winter (= UTC)", c.londonDate(Date.UTC(2026, 10, 30, 23, 59) / 1000) === "2026-11-30");
    check("London date in summer (UTC+1)", c.londonDate(Date.UTC(2026, 6, 1, 23, 30) / 1000) === "2026-07-02");
  }

  console.log("\n=== game uploads never fire any more ===");
  {
    const ctx = await setup();
    await h.request(ctx.base, { method: "POST", path: "/entry/upload", body: { publicKey: KEY, userGuid: "g-a", username: "Ann-GB-1.00", score: "100", extra: "yes" } });
    await h.request(ctx.base, { method: "POST", path: "/entry/upload", body: { publicKey: KEY, userGuid: "g-b", username: "Ben-GB-9.00", score: "900", extra: "yes" } });
    await ctx.service.congrats.kick();
    ctx.service.advance(3600);
    await ctx.service.congrats.kick();
    await h.sleep(50);
    check("upload of a new #1: no queue row", rows(ctx).length === 0, `${rows(ctx).length}`);
    check("upload of a new #1: no bell, no push", ctx.bell.length === 0 && ctx.push.length === 0);
    check("old trigger is gone from the service", typeof ctx.service.notifyIfNewTopScore === "undefined");
    await ctx.close();
  }

  console.log("\n=== approval trigger (POST and PUT, incl. manual entries) ===");
  {
    const ctx = await setup();
    const manual = await save(ctx, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    check("manual entry saved with yes: queued", manual.status === 200 && manual.json.congrats === "queued", manual.body);
    const row = lastRow(ctx);
    check("queue row due 10 minutes later", row && row.dueAt === T0 + 600 && row.status === "pending", JSON.stringify(row));
    const entry = await ctx.storage.getEntry(KEY, manual.guid);
    check("queue row is keyed by the entry id", row.entryId === entry.id);

    const plain = await save(ctx, { name: "Ben-GB-1.00", score: 100, extra: "" });
    check("saved without yes: nothing queued", plain.json.congrats === "none" && rows(ctx).length === 1);
    const approve = await put(ctx, plain.guid, { username: "Ben-GB-1.00", score: 100, extra: " yes " });
    check("PUT not-yes -> yes (spaces ignored): queued", approve.status === 200 && approve.json.congrats === "queued" && rows(ctx).length === 2, approve.body);
    const again = await put(ctx, plain.guid, { username: "Ben-GB-1.00", score: 100, extra: "yes" });
    check("yes -> yes again: nothing new", again.json.congrats === "none" && rows(ctx).length === 2);
    const noAgain = await save(ctx, { guid: plain.guid, name: "Ben-GB-1.00", score: 100, extra: "no" });
    const reApprove = await save(ctx, { guid: plain.guid, name: "Ben-GB-1.00", score: 100, extra: "yes" });
    check("approved, un-approved, approved before it ran: one row (idempotent per entry)", noAgain.json.congrats === "none" && reApprove.json.congrats === "duplicate" && rows(ctx).length === 2, reApprove.body);
    const other = await save(ctx, { name: "Cy-GB-5.00", score: 500, extra: "yes", key: OTHER_KEY });
    check("another board: skipped, nothing queued", other.json.congrats === "skipped" && rows(ctx).length === 2, other.body);
    const caseYes = await save(ctx, { name: "Di-GB-5.00", score: 500, extra: "YES" });
    check("\"YES\" is not the approval value", caseYes.json.congrats === "none");
    await ctx.close();
  }

  console.log("\n=== a failing queue write never fails the save; system alert ===");
  {
    const ctx = await setup({ storage: new FakeStorage({ failCongrats: true }) });
    const res = await save(ctx, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    await h.sleep(80);
    check("save still 200, congrats failed", res.status === 200 && res.json.congrats === "failed", res.body);
    check("system alert about the queue", systemTexts(ctx).some((t) => t.includes("could not be queued")), JSON.stringify(systemTexts(ctx)));
    check("nothing to the team channel", teamTexts(ctx).length === 0);
    await ctx.close();
  }

  console.log("\n=== delay, then re-check ===");
  {
    const ctx = await setup();
    await save(ctx, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    ctx.service.advance(9 * 60);
    await ctx.service.congrats.kick();
    check("before the 10 minutes: nothing sent", ctx.bell.length === 0 && lastRow(ctx).status === "pending");
    ctx.service.advance(60);
    await ctx.service.congrats.kick();
    check("at 10 minutes: bell sent", ctx.bell.length === 1 && lastRow(ctx).status === "done", JSON.stringify(lastRow(ctx)));
    await ctx.service.congrats.kick();
    check("a later pass sends nothing more", ctx.bell.length === 1);
    await ctx.close();
  }

  console.log("\n=== cancellations ===");
  {
    const ctx = await setup();
    const del = await save(ctx, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    await h.request(ctx.base, { method: "DELETE", path: `/admin/api/entries/${KEY}/${del.guid}`, headers: AUTH });
    await runDue(ctx);
    check("deleted: cancelled, nothing sent", lastRow(ctx).status === "cancelled" && lastRow(ctx).reason === "entry deleted" && ctx.bell.length === 0, JSON.stringify(lastRow(ctx)));

    const undo = await save(ctx, { name: "Ben-GB-2.25", score: 225, extra: "yes" });
    await save(ctx, { guid: undo.guid, name: "Ben-GB-2.25", score: 225, extra: "" });
    await runDue(ctx);
    check("approval undone: cancelled", lastRow(ctx).status === "cancelled" && lastRow(ctx).reason === "no longer approved" && ctx.bell.length === 0, JSON.stringify(lastRow(ctx)));
    const re = await save(ctx, { guid: undo.guid, name: "Ben-GB-2.25", score: 225, extra: "yes" });
    check("approved again after a cancel: requeued", re.json.congrats === "requeued", re.body);
    await runDue(ctx);
    check("requeued row is sent", ctx.bell.length === 1 && ctx.bell[0].json.data.name === "Ben");
    await ctx.close();
  }

  console.log("\n=== rank: top 10 among approved entries only ===");
  {
    const ctx = await setup();
    for (let i = 0; i < 10; i++) {
      await seed(ctx.storage, { name: `P${i}-GB-9.00`, score: 900 + i });
    }
    const eleventh = await save(ctx, { name: "Late-GB-1.00", score: 100, extra: "yes" });
    await runDue(ctx);
    check("11th among approved: cancelled", lastRow(ctx).status === "cancelled" && /top 10 \(11th\)/.test(lastRow(ctx).reason) && ctx.bell.length === 0, lastRow(ctx).reason);
    check("cancelled row keeps the entry", lastRow(ctx).entryId === (await ctx.storage.getEntry(KEY, eleventh.guid)).id);
    await ctx.close();

    const ctx2 = await setup();
    for (let i = 0; i < 12; i++) {
      await seed(ctx2.storage, { name: `U${i}-GB-9.00`, score: 900 + i, extra: "" });
    }
    await seed(ctx2.storage, { name: "Top-GB-5.00", score: 500 });
    await save(ctx2, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    await runDue(ctx2);
    check("12 higher but unapproved entries do not count: 2nd", ctx2.bell.length === 1 && ctx2.bell[0].json.data.position === "2nd", JSON.stringify(ctx2.bell[0] && ctx2.bell[0].json.data));
    await ctx2.close();

    const ctx3 = await setup();
    for (let i = 0; i < 9; i++) {
      await seed(ctx3.storage, { name: `P${i}-GB-9.00`, score: 900 + i });
    }
    await save(ctx3, { name: "Tenth-GB-1.00", score: 100, extra: "yes" });
    await runDue(ctx3);
    check("exactly 10th: sent with \"10th\"", ctx3.bell.length === 1 && ctx3.bell[0].json.data.position === "10th");
    await ctx3.close();
  }

  console.log("\n=== tie order as the game (same score: earlier update first) ===");
  {
    const ctx = await setup();
    await seed(ctx.storage, { name: "Early-GB-2.25", score: 225, updatedAt: 1000 });
    await save(ctx, { name: "Late-GB-2.25", score: 225, extra: "yes" }); // updatedAt = now (later)
    await runDue(ctx);
    check("tie: the later one is 2nd", ctx.bell[0] && ctx.bell[0].json.data.position === "2nd", JSON.stringify(ctx.bell[0] && ctx.bell[0].json.data));
    await ctx.close();
  }

  console.log("\n=== same player: only when they move to a better place ===");
  {
    const ctx = await setup();
    await seed(ctx.storage, { name: "Top-GB-9.00", score: 900 });
    await seed(ctx.storage, { name: "Ann-GB-5.00", score: 500 }); // Ann is 2nd
    await save(ctx, { name: " ann -FR-3.00", score: 300, extra: "yes" }); // would be 3rd
    await runDue(ctx);
    check("same name (case/space-insensitive), worse place: cancelled", lastRow(ctx).status === "cancelled" && /already 2nd/.test(lastRow(ctx).reason) && ctx.bell.length === 0, lastRow(ctx).reason);
    await save(ctx, { name: "ANN-GB-6.00", score: 600, extra: "yes" }); // 2nd, Ann's old one drops to 3rd
    await runDue(ctx);
    check("same player, same place (2nd -> 2nd): cancelled", lastRow(ctx).status === "cancelled" && ctx.bell.length === 0, lastRow(ctx).reason);
    await save(ctx, { name: "Ann-GB-9.50", score: 950, extra: "yes" }); // 1st
    await runDue(ctx);
    check("same player, better place: sent as 1st", ctx.bell.length === 1 && ctx.bell[0].json.data.position === "1st" && ctx.bell[0].json.data.name === "Ann");
    await save(ctx, { name: "Bea-GB-4.00", score: 400, extra: "yes" });
    await runDue(ctx);
    check("another player with no earlier entry: sent", ctx.bell.length === 2 && ctx.bell[1].json.data.name === "Bea");
    await ctx.close();
  }

  console.log("\n=== bell payload: always sent, the support site owns switch + template ===");
  {
    const ctx = await setup();
    const s = await save(ctx, { name: "Test Player-United Kingdom-2.25", score: 225, extra: "yes" });
    const entry = await ctx.storage.getEntry(KEY, s.guid);
    await runDue(ctx);
    const b = ctx.bell[0] || { json: {}, headers: {} };
    check("bell: sent with nothing saved (no bell switch here any more)", ctx.bell.length === 1);
    check("bell: type high_score_approved", b.json.type === "high_score_approved");
    check("bell: data = name, player_name, score, position, country, entry_id, link (no title/message)",
      JSON.stringify(b.json.data) === JSON.stringify({
        name: "Test Player", player_name: "Test Player", score: "2.25g", position: "1st", country: "United Kingdom", entry_id: entry.id,
        link: c.DEFAULT_GAME_LINK
      }),
      JSON.stringify(b.json.data));
    check("bell: key leaderboard:top10:<masked key>:<entry id>", b.json.idempotency_key === `leaderboard:top10:${KEY.slice(0, 8)}:${entry.id}`, b.json.idempotency_key);
    check("bell: a real approval is never test_only", !("test_only" in b.json) && !("test_only" in b.json.data));
    check("bell: Bearer secret", b.headers.Authorization === `Bearer ${SECRET}`);
    check("bell: the real GUID is never sent", !JSON.stringify(b.json).includes(s.guid));
    check("row: bell sent, push off (default)", lastRow(ctx).bellResult === "sent" && lastRow(ctx).pushResult === "off");

    const ignored = await setModes(ctx, { bellMode: "off", bellTitle: "x", bellText: "y" });
    check("old bell fields in a settings save are ignored (200, not stored)", ignored.status === 200 && !ctx.storage.settings.has("congrats_bell_title"), `${ignored.status} ${ignored.body}`);
    await save(ctx, { name: "Ben-DE-3.00", score: 300, extra: "yes" });
    await runDue(ctx);
    check("bell still sent after a bellMode:off save", ctx.bell.length === 2 && lastRow(ctx).bellResult === "sent");
    await ctx.close();

    const legacy = new FakeStorage();
    legacy.settings.set("congrats_bell_mode", "off");
    legacy.settings.set("congrats_bell_title", "Old title {name}");
    legacy.settings.set("congrats_bell_text", "Old text {name}");
    legacy.settings.set("congrats_push_mode", "test");
    const old = await setup({ storage: legacy });
    await save(old, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    await runDue(old);
    check("old stored bell Off / title / text: no longer read (bell sent, no title/message)", old.bell.length === 1 && !("title" in old.bell[0].json.data) && !("message" in old.bell[0].json.data) && lastRow(old).bellResult === "sent");
    check("old rows left untouched in app_settings", legacy.settings.get("congrats_bell_mode") === "off" && legacy.settings.get("congrats_bell_title") === "Old title {name}");
    check("legacy push \"test\": read as Off, no push", old.push.length === 0 && lastRow(old).pushResult === "off");
    const oldState = await getState(old);
    check("legacy \"test\": state shows push Off", oldState.settings.pushMode === "off");
    await old.close();

    const custom = await setup({ });
    custom.service.congrats.gameLink = "https://example.test/game";
    await save(custom, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    await runDue(custom);
    check("data.link follows the configured game link (GAME_LINK_URL)", custom.bell[0] && custom.bell[0].json.data.link === "https://example.test/game");
    await custom.close();
  }

  console.log("\n=== bell: support site switch Off (skipped_off), missing secret ===");
  {
    const ctx = await setup({ bellAnswers: [{ status: 202, body: { status: "skipped_off" } }] });
    await save(ctx, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    await runDue(ctx);
    check("skipped_off: recorded as automation off", lastRow(ctx).bellResult === "automation off");
    check("skipped_off + push Off: no #system-alerts and no #depot-alerts line", systemTexts(ctx).length === 0 && teamTexts(ctx).length === 0, JSON.stringify([systemTexts(ctx), teamTexts(ctx)]));
    await setModes(ctx, { pushMode: "on" });
    await save(ctx, { name: "Ben-GB-3.00", score: 300, extra: "yes" });
    await runDue(ctx);
    check("skipped_off + push sent: one team line, bell shown as off", JSON.stringify(teamTexts(ctx)) === JSON.stringify(["Leaderboard: congratulations sent for Ben, 3.00g, now 1st (bell: off, push: sent)"]) && systemTexts(ctx).length === 0, JSON.stringify(teamTexts(ctx)));
    await ctx.close();

    const recover = await setup({ bellAnswers: [{ status: 503, body: {} }] });
    await save(recover, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    await runDue(recover);
    recover.service.supportNotifier.fetchImpl = async () => okJson(202, { status: "skipped_off" });
    await save(recover, { name: "Ben-GB-3.00", score: 300, extra: "yes" });
    await runDue(recover);
    check("failed, then skipped_off: one problem, then one fixed (delivery works again)", systemTexts(recover).length === 2 && systemTexts(recover)[1].includes("fixed"), JSON.stringify(systemTexts(recover)));
    check("failed / skipped_off: no team line", teamTexts(recover).length === 0);
    await recover.close();

    logs.length = 0;
    const ctx2 = await setup({ secret: "" });
    await save(ctx2, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    await runDue(ctx2);
    check("no secret: bell off, nothing sent", ctx2.bell.length === 0 && lastRow(ctx2).bellResult === "off");
    await ctx2.close();
  }

  console.log("\n=== push payload and segment ===");
  {
    const ctx = await setup();
    await setModes(ctx, { pushMode: "on" });
    const s = await save(ctx, { name: "Test Player-United Kingdom-2.25", score: 225, extra: "yes" });
    const entry = await ctx.storage.getEntry(KEY, s.guid);
    await runDue(ctx);
    const p = ctx.push[0] || { json: {}, headers: {} };
    check("push: OneSignal URL", p.url === "https://onesignal.example.test/notifications?c=push");
    check("push: Authorization Key <api key>", p.headers.Authorization === `Key ${API_KEY}`);
    check("push: app_id", p.json.app_id === APP_ID);
    check("push: text merged", p.json.contents && p.json.contents.en === "Congratulations to Test Player, 2.25g, now 1st on the leaderboard!", JSON.stringify(p.json.contents));
    check("push: heading", p.json.headings && p.json.headings.en === "SwitchMax leaderboard");
    check("push On: segment Subscribed Users", JSON.stringify(p.json.included_segments) === "[\"Subscribed Users\"]");
    check("push: stable idempotency_key from the entry id", p.json.idempotency_key === c.stableUuid(`leaderboard-top10:${entry.id}`));
    check("push: no url / link field", !("url" in p.json) && !("app_url" in p.json) && !("web_url" in p.json));
    check("row: push sent", lastRow(ctx).pushResult === "sent");

    await setModes(ctx, { pushText: "Well done {name} ({country}) - {position} with {score}" });
    await save(ctx, { name: "Ben-DE-3.00", score: 300, extra: "yes" });
    await runDue(ctx);
    const p2 = ctx.push[1] || { json: {} };
    check("push: edited text with tags", p2.json.contents && p2.json.contents.en === "Well done Ben (DE) - 1st with 3.00g", JSON.stringify(p2.json.contents));

    await setModes(ctx, { pushMode: "off" });
    await save(ctx, { name: "Cy-GB-4.00", score: 400, extra: "yes" });
    await runDue(ctx);
    check("push Off: no request", ctx.push.length === 2 && lastRow(ctx).pushResult === "off");
    await ctx.close();
  }

  console.log("\n=== push daily limit: saved on the admin page, London day, tests not counted ===");
  {
    const ctx = await setup();
    await setModes(ctx, { pushMode: "on" });
    ctx.service.setClock(Date.UTC(2026, 10, 30, 23, 0) / 1000); // London 30 Nov 23:00
    let score = 1000;
    const approveOne = async () => {
      await save(ctx, { name: `P${score}-GB-${(score / 100).toFixed(2)}`, score: score++, extra: "yes" });
    };
    await approveOne(); await approveOne(); // due 23:10, 23:10
    await runDue(ctx); // 23:10
    check("first two On pushes sent (default limit 2)", rows(ctx).filter((r) => r.pushResult === "sent").length === 2);
    const teamBefore = teamTexts(ctx).length;
    await approveOne();
    await runDue(ctx); // 23:20
    check("third the same London day: capped", lastRow(ctx).pushResult === "capped" && ctx.push.length === 2, lastRow(ctx).pushResult);
    check("capped: the bell still goes", lastRow(ctx).bellResult === "sent");
    const capLines = teamTexts(ctx).slice(teamBefore);
    check("capped: exactly ONE #depot-alerts line, saying the push was skipped and the bell went out",
      capLines.length === 1 && capLines[0] === `Top-10 push skipped for P1002 (1st): today's limit of 2 app pushes is used up. The support-site bell still went out.`,
      JSON.stringify(capLines));
    check("capped line went to the team webhook", ctx.slackTeam.requests.every((r) => r.url === "/team"));
    const state = JSON.parse((await h.request(ctx.base, { path: "/admin/api/congrats", headers: AUTH })).body);
    check("admin: pushes sent today 2 of 2", state.push.sentToday === 2 && state.push.dailyCap === 2 && state.push.defaultCap === 2);

    ctx.service.advance(60);
    const t = await testPush(ctx);
    check("Test push also works over the limit", t.status === 200 && JSON.parse(t.body).result === "test", t.body);

    await setModes(ctx, { pushCap: 3 });
    await approveOne();
    await runDue(ctx); // 23:30
    check("limit raised to 3 on the admin page: sent again the same day", lastRow(ctx).pushResult === "sent" && ctx.push.length === 4, lastRow(ctx).pushResult);

    await setModes(ctx, { pushCap: 0 });
    const keepFetch = ctx.service.supportNotifier.fetchImpl;
    ctx.service.supportNotifier.fetchImpl = async () => okJson(202, { status: "skipped_off" });
    await approveOne();
    await runDue(ctx); // 23:40
    ctx.service.supportNotifier.fetchImpl = keepFetch;
    const offLine = teamTexts(ctx)[teamTexts(ctx).length - 1];
    check("limit 0 + support-site bell switched off: capped line still posted, says the bell is off", lastRow(ctx).pushResult === "capped" && lastRow(ctx).bellResult === "automation off" && offLine === "Top-10 push skipped for P1004 (1st): today's limit of 0 app pushes is used up. The support-site bell is switched off (support site Notifications admin), so nothing went out.", offLine);
    check("capped + skipped_off: no #system-alerts", systemTexts(ctx).length === 0, JSON.stringify(systemTexts(ctx)));

    await setModes(ctx, { pushCap: 2 });
    ctx.service.setClock(Date.UTC(2026, 11, 1, 0, 0) / 1000 - 5 * 60); // 23:55
    await approveOne();
    await runDue(ctx); // 00:05 London, 1 Dec
    check("after London midnight: sent again", lastRow(ctx).pushResult === "sent" && lastRow(ctx).pushDate === "2026-12-01", `${lastRow(ctx).pushResult} ${lastRow(ctx).pushDate}`);
    await ctx.close();

    const env = await setup({ cap: 1 });
    const envState = JSON.parse((await h.request(env.base, { path: "/admin/api/congrats", headers: AUTH })).body);
    check("nothing saved: the limit is PUSH_DAILY_CAP (here 1)", envState.push.dailyCap === 1 && envState.push.defaultCap === 1);
    await setModes(env, { pushMode: "on" });
    env.service.setClock(Date.UTC(2026, 6, 1, 22, 40) / 1000); // London 23:40 BST
    await save(env, { name: "A-GB-1.00", score: 100, extra: "yes" });
    await runDue(env); // 22:50 UTC = 23:50 London, 1 Jul
    await save(env, { name: "B-GB-2.00", score: 200, extra: "yes" });
    env.service.advance(5 * 60); // due 23:10 UTC = 00:10 London, 2 Jul
    await runDue(env);
    check("summer time: 23:10 UTC is the next London day (limit 1 not reached)", rows(env).map((r) => r.pushResult).join(",") === "sent,sent" && lastRow(env).pushDate === "2026-07-02", rows(env).map((r) => `${r.pushResult}@${r.pushDate}`).join(","));
    await env.close();
  }

  console.log("\n=== push: missing OneSignal keys ===");
  {
    logs.length = 0;
    const ctx = await setup({ oneSignal: false });
    await setModes(ctx, { pushMode: "on" });
    await save(ctx, { name: "A-GB-1.00", score: 100, extra: "yes" });
    await save(ctx, { name: "B-GB-2.00", score: 200, extra: "yes" });
    await runDue(ctx);
    check("no keys: push off, no request", ctx.push.length === 0 && rows(ctx).every((r) => r.pushResult === "off"));
    check("no keys: bell still goes", ctx.bell.length === 2);
    check("no keys: logged once", logs.filter((l) => l.includes("push: off (ONESIGNAL_APP_ID or ONESIGNAL_API_KEY not set)")).length === 1);
    check("no keys: describe says off", ctx.service.describeNotifications().includes("push off"));
    const state = JSON.parse((await h.request(ctx.base, { path: "/admin/api/congrats", headers: AUTH })).body);
    check("no keys: state says push not configured", state.push.configured === false && state.settings.pushMode === "on");
    await ctx.close();
  }

  console.log("\n=== push: retries, refusals, nobody subscribed ===");
  {
    const ctx = await setup({ pushAnswers: [{ status: 503, body: {} }, { status: 429, body: {}, headers: { "retry-after": "0" } }, { status: 200, body: { id: "x" } }] });
    await setModes(ctx, { pushMode: "on" });
    await save(ctx, { name: "A-GB-1.00", score: 100, extra: "yes" });
    await runDue(ctx);
    check("503, 429, 200: three tries, sent", ctx.push.length === 3 && lastRow(ctx).pushResult === "sent", `${ctx.push.length} ${lastRow(ctx).pushResult}`);
    check("every try has the same idempotency_key", new Set(ctx.push.map((p) => p.json.idempotency_key)).size === 1);
    await ctx.close();

    const ra = await setup({ pushAnswers: [{ status: 429, body: {}, headers: { "retry-after": "1" } }, { status: 200, body: { id: "x" } }] });
    await setModes(ra, { pushMode: "on" });
    await save(ra, { name: "A-GB-1.00", score: 100, extra: "yes" });
    await runDue(ra);
    check("429 Retry-After: 1 is respected", ra.push.length === 2 && ra.push[1].at - ra.push[0].at >= 950, `${ra.push.length} ${ra.push[1] && ra.push[1].at - ra.push[0].at} ms`);
    await ra.close();

    const down = await setup({ pushAnswers: [{ status: 500, body: {} }] });
    await setModes(down, { pushMode: "on" });
    await save(down, { name: "A-GB-1.00", score: 100, extra: "yes" });
    await runDue(down);
    check("5xx forever: gives up after 3 tries, failed", down.push.length === 3 && lastRow(down).pushResult === "failed");
    check("push failure: one #system-alerts message", systemTexts(down).length === 1 && systemTexts(down)[0].includes("app push for A failed"), JSON.stringify(systemTexts(down)));
    check("push failure: no key in the alert", !systemTexts(down)[0].includes(API_KEY));
    await save(down, { name: "B-GB-2.00", score: 200, extra: "yes" });
    await runDue(down);
    check("still failing: no second alert", systemTexts(down).length === 1, JSON.stringify(systemTexts(down)));
    down.service.congrats.fetchImpl = async () => okJson(200, { id: "ok" });
    await save(down, { name: "C-GB-3.00", score: 300, extra: "yes" });
    await runDue(down);
    check("works again: one \"fixed\"", systemTexts(down).length === 2 && systemTexts(down)[1].startsWith("Leaderboard: fixed. Top-10 congratulations app pushes"), JSON.stringify(systemTexts(down)));
    await down.close();

    const bad = await setup({ pushAnswers: [{ status: 400, body: { errors: ["Segment Test Users not found"] } }] });
    const r = await testPush(bad);
    check("400 on a test push: one try, failed, alert names the problem and the test segment", bad.push.length === 1 && JSON.parse(r.body).result === "failed" && systemTexts(bad).some((t) => t.includes("not found") && t.includes("\"Test Users\"")), JSON.stringify(systemTexts(bad)));
    await bad.close();

    const none = await setup({ pushAnswers: [{ status: 200, body: { id: "", errors: ["All included players are not subscribed"] } }] });
    await setModes(none, { pushMode: "on" });
    await save(none, { name: "A-GB-1.00", score: 100, extra: "yes" });
    await runDue(none);
    check("200 without id: recorded as none, no alert", lastRow(none).pushResult === "none" && systemTexts(none).length === 0);
    await none.close();
  }

  console.log("\n=== Slack: team line per congratulations, failures to system ===");
  {
    const ctx = await setup();
    await setModes(ctx, { pushMode: "on" });
    await save(ctx, { name: "Test Player-United Kingdom-2.25", score: 225, extra: "yes" });
    await runDue(ctx);
    check("team line, exact text", JSON.stringify(teamTexts(ctx)) === JSON.stringify(["Leaderboard: congratulations sent for Test Player, 2.25g, now 1st (bell: on, push: sent)"]), JSON.stringify(teamTexts(ctx)));
    check("team line went to SLACK_WEBHOOK_URL (#depot-alerts), not the system webhook", ctx.slackTeam.requests.every((r) => r.url === "/team") && systemTexts(ctx).length === 0);

    await setModes(ctx, { pushMode: "off" });
    await save(ctx, { name: "Ben-GB-3.00", score: 300, extra: "yes" });
    await runDue(ctx);
    check("bell only: line says push off", teamTexts(ctx)[1] === "Leaderboard: congratulations sent for Ben, 3.00g, now 1st (bell: on, push: off)", teamTexts(ctx)[1]);

    const keepFetch = ctx.service.supportNotifier.fetchImpl;
    ctx.service.supportNotifier.fetchImpl = async () => okJson(202, { status: "skipped_off" });
    await save(ctx, { name: "Di-GB-5.00", score: 500, extra: "yes" });
    await runDue(ctx);
    check("support-site bell switched off + push off: no Slack line at all", teamTexts(ctx).length === 2 && systemTexts(ctx).length === 0);
    ctx.service.supportNotifier.fetchImpl = keepFetch;

    await seed(ctx.storage, { name: "Zed-GB-99.00", score: 9900 });
    for (let i = 0; i < 10; i++) await seed(ctx.storage, { name: `Q${i}-GB-50.00`, score: 5000 + i });
    await save(ctx, { name: "Low-GB-0.10", score: 10, extra: "yes" });
    await runDue(ctx);
    check("cancelled: no Slack line", teamTexts(ctx).length === 2 && systemTexts(ctx).length === 0);
    await ctx.close();

    const failing = await setup({ bellAnswers: [{ status: 503, body: {} }] });
    await save(failing, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    await runDue(failing);
    check("bell gave up: failed, one system alert, no team line", lastRow(failing).bellResult === "failed" && systemTexts(failing).length === 1 && teamTexts(failing).length === 0, JSON.stringify([systemTexts(failing), teamTexts(failing)]));
    check("bell gave up after 3 tries", failing.bell.length === 3);
    failing.service.supportNotifier.fetchImpl = async () => okJson(202, { status: "scheduled" });
    await save(failing, { name: "Ben-GB-3.00", score: 300, extra: "yes" });
    await runDue(failing);
    check("bell works again: one fixed to system", systemTexts(failing).length === 2 && systemTexts(failing)[1].includes("fixed") && systemTexts(failing)[1].includes("bell"), JSON.stringify(systemTexts(failing)));
    await failing.close();

    const refused = await setup({ bellAnswers: [{ status: 401, body: {} }] });
    await save(refused, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    await runDue(refused);
    check("bell 401: failed after one try, alert mentions the secret", refused.bell.length === 1 && systemTexts(refused).some((t) => t.includes("NOTIFICATIONS_EVENT_SECRET")) && !systemTexts(refused).some((t) => t.includes(SECRET)));
    await refused.close();

    check("cappedLine wording when the bell failed / automation off",
      c.cappedLine({ name: "A", position: "2nd" }, "failed", 1) === "Top-10 push skipped for A (2nd): today's limit of 1 app push is used up. The support-site bell failed too (see #system-alerts)." &&
      c.cappedLine({ name: "A", position: "2nd" }, "automation off", 2).includes("switched off (support site Notifications admin)") &&
      c.cappedLine({ name: "A", position: "2nd" }, "off", 2).includes("not connected"));

    const noSecret = await setup({ secret: "" });
    await save(noSecret, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    await runDue(noSecret);
    check("no event secret + push off: nothing out, no Slack at all", noSecret.bell.length === 0 && teamTexts(noSecret).length === 0 && systemTexts(noSecret).length === 0);
    await noSecret.close();
  }

  console.log("\n=== admin API: state and settings ===");
  {
    const ctx = await setup();
    const unauth = await h.request(ctx.base, { path: "/admin/api/congrats" });
    check("no auth: 401 JSON { error }", unauth.status === 401 && JSON.parse(unauth.body).error === "Unauthorized.", unauth.body);
    const state = await getState(ctx);
    check("state: exactly the documented top-level keys",
      JSON.stringify(Object.keys(state).sort()) === JSON.stringify(["defaultPushText", "delayMinutes", "maxTextLength", "mergeTags", "push", "recent", "settings"]), JSON.stringify(Object.keys(state)));
    check("state: settings = { pushMode, pushText } (defaults: Off, default text)",
      JSON.stringify(state.settings) === JSON.stringify({ pushMode: "off", pushText: c.DEFAULT_TEXT }), JSON.stringify(state.settings));
    check("state: defaultPushText, maxTextLength 200, delay 10", state.defaultPushText === c.DEFAULT_TEXT && state.maxTextLength === 200 && state.delayMinutes === 10);
    check("state: five merge tags {tag, meaning, example}", state.mergeTags.map((t) => t.tag).join(" ") === "{name} {country} {score} {position} {link}" && state.mergeTags.every((t) => t.meaning && t.example && Object.keys(t).length === 3) && state.mergeTags[4].example === c.DEFAULT_GAME_LINK);
    check("state: push block", JSON.stringify(Object.keys(state.push).sort()) === JSON.stringify(["configured", "dailyCap", "defaultCap", "lastSent", "lastTest", "segment", "sentToday", "testSegment"]) &&
      state.push.configured === true && state.push.segment === "Subscribed Users" && state.push.testSegment === "Test Users" && state.push.sentToday === 0 && state.push.dailyCap === 2 && state.push.defaultCap === 2 && state.push.lastSent === null && state.push.lastTest === null, JSON.stringify(state.push));
    check("state: no bell block, no summary, no old fields", !("bell" in state) && !("summary" in state) && !("defaults" in state) && !("limits" in state));
    check("state: never contains the OneSignal key or app id or the event secret", !JSON.stringify(state).includes(API_KEY) && !JSON.stringify(state).includes(APP_ID) && !JSON.stringify(state).includes(SECRET));

    const form = await h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/settings", headers: { ...AUTH, "Content-Type": "application/x-www-form-urlencoded" }, body: "pushMode=on" });
    check("settings: form post refused (415)", form.status === 415);
    const bad = async (body, pattern, name) => {
      const res = await setModes(ctx, body);
      const json = safeJson(res.body);
      check(`settings: ${name} -> 400 { error }`, res.status === 400 && json && typeof json.error === "string" && (!pattern || pattern.test(json.error)), `${res.status} ${res.body}`);
    };
    await bad({ pushMode: "test" }, /must be "on" or "off"/, "push mode \"test\" (not allowed)");
    await bad({ pushMode: "maybe" }, /must be "on" or "off"/, "unknown push mode");
    await bad({ pushText: "x".repeat(201) }, /at most 200/, "push text over 200");
    await bad({ pushText: "Hi {nme}, {score}" }, /merge tag we don't know: \{nme\}\. You can use \{name\}, \{country\}, \{score\}, \{position\}, \{link\}\./, "unknown merge tag (friendly)");
    await bad({ pushText: "{Name} {foo}" }, /merge tags we don't know: \{Name\} \{foo\}/, "two unknown merge tags");
    await bad({ pushText: 5 }, /must be text/, "text not text");
    await bad({ pushCap: 21 }, /0 to 20/, "limit 21");
    await bad({ pushCap: -1 }, /0 to 20/, "limit -1");
    await bad({ pushCap: "2.5" }, /0 to 20/, "limit 2.5");
    await bad({ pushMode: "on", pushText: "{oops}" }, null, "one bad field");
    await bad([1, 2], /JSON object/, "an array");
    const afterBad = await getState(ctx);
    check("nothing saved when one field is wrong (push still Off)", afterBad.settings.pushMode === "off");
    const broken = await h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/settings", headers: { ...AUTH, "Content-Type": "application/json" }, body: "{not json" });
    check("settings: broken JSON -> 400 { error }", broken.status === 400 && safeJson(broken.body) && typeof safeJson(broken.body).error === "string", `${broken.status} ${broken.body}`);

    const saved = await setModes(ctx, { pushMode: "on", pushText: " Nice one {name}! {link} ", pushCap: "5" });
    const sj = JSON.parse(saved.body);
    check("settings saved (trimmed), limit 5, answer = state", saved.status === 200 && sj.settings.pushMode === "on" && sj.settings.pushText === "Nice one {name}! {link}" && sj.push.dailyCap === 5 && sj.push.defaultCap === 2 && Array.isArray(sj.recent), saved.body);
    check("stored under the documented keys", ctx.storage.settings.get("congrats_push_mode") === "on" && ctx.storage.settings.get("congrats_push_text") === "Nice one {name}! {link}" && ctx.storage.settings.get("congrats_push_cap") === "5");
    const reset = JSON.parse((await setModes(ctx, { pushText: "  " })).body);
    check("empty text: back to the default", reset.settings.pushText === c.DEFAULT_TEXT);
    const capZero = JSON.parse((await setModes(ctx, { pushCap: 0 })).body);
    check("limit 0 is allowed", capZero.push.dailyCap === 0);
    const off = JSON.parse((await setModes(ctx, { pushMode: "off" })).body);
    check("push switched back Off", off.settings.pushMode === "off" && ctx.storage.settings.get("congrats_push_mode") === "off");
    const bellRoute = await h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/test-bell", headers: AUTH, body: {} });
    check("test-bell route is gone (404), nothing sent", bellRoute.status === 404 && ctx.bell.length === 0);
    const oldRoute = await h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/test", headers: AUTH, body: {} });
    check("old combined /test route is gone (404)", oldRoute.status === 404 && ctx.push.length === 0);
    await ctx.close();
  }

  console.log("\n=== admin API: Test push ===");
  {
    const ctx = await setup();
    await setModes(ctx, { pushText: "Push for {name} at {position}" });

    const formTest = await h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/test-push", headers: { ...AUTH, "Content-Type": "text/plain" }, body: "x" });
    check("test push: non-JSON refused (415), nothing sent", formTest.status === 415 && ctx.push.length === 0);
    const noAuth = await h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/test-push", body: {} });
    check("test push: no auth 401", noAuth.status === 401 && ctx.push.length === 0);

    const tp = await testPush(ctx);
    await h.sleep(60);
    const tpj = JSON.parse(tp.body);
    check("test push: 200 { result, text } while the push switch is Off", tp.status === 200 && JSON.stringify(tpj) === JSON.stringify({ result: "test", text: "Push for Test Player at 3rd" }), tp.body);
    check("test push: ONLY a push (no bell)", ctx.push.length === 1 && ctx.bell.length === 0);
    const p = ctx.push[0] || { json: {} };
    check("test push: Test Users segment only, saved text with sample values", JSON.stringify(p.json.included_segments) === "[\"Test Users\"]" && p.json.contents.en === "Push for Test Player at 3rd" && p.json.headings.en === "SwitchMax leaderboard", JSON.stringify(p.json));
    check("test push: TEST: line on #depot-alerts", teamTexts(ctx).length === 1 && teamTexts(ctx)[0] === "TEST: Leaderboard: test app push (\"Test Users\" only) sent for Test Player, 2.25g, now 3rd", JSON.stringify(teamTexts(ctx)));
    const again = await testPush(ctx);
    check("test push twice within 20 s: 429 { error }, nothing sent", again.status === 429 && /wait/.test(JSON.parse(again.body).error) && ctx.push.length === 1, `${again.status} ${again.body}`);

    const after = await getState(ctx);
    check("last test: time + result", after.push.lastTest && after.push.lastTest.result === "test" && after.push.lastTest.at === new Date(T0 * 1000).toISOString(), JSON.stringify(after.push.lastTest));
    check("test listed in recent (push row), not counted, not 'last sent'",
      after.recent.length === 1 && after.recent[0].isTest === true && after.recent[0].push === "test" && after.recent[0].bell === "" &&
      after.push.sentToday === 0 && after.push.lastSent === null, JSON.stringify(after.recent));

    ctx.service.advance(21);
    const tp2 = await testPush(ctx);
    check("after 20 s: test push allowed again", tp2.status === 200 && ctx.push.length === 2);

    await setModes(ctx, { pushMode: "on" });
    ctx.service.setClock(T0 + 3600);
    await save(ctx, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    await runDue(ctx);
    const st = await getState(ctx);
    check("last sent: the real one, time + position only (no name)",
      JSON.stringify(st.push.lastSent) === JSON.stringify({ at: new Date((T0 + 3600 + 600) * 1000).toISOString(), position: "1st" }), JSON.stringify(st.push.lastSent));
    const r0 = st.recent[0];
    check("recent: newest first, exactly {at, isTest, status, reason, position, bell, push}",
      JSON.stringify(Object.keys(r0).sort()) === JSON.stringify(["at", "bell", "isTest", "position", "push", "reason", "status"]) &&
      r0.position === "1st" && r0.bell === "sent" && r0.push === "sent" && r0.isTest === false && r0.status === "done" && r0.at === new Date((T0 + 3600 + 600) * 1000).toISOString(), JSON.stringify(r0));
    const entry = (await ctx.storage.listEntries(KEY))[0];
    const recentText = JSON.stringify(st.recent);
    check("recent: no player names, scores, entry ids or GUIDs", !recentText.includes("Ann") && !recentText.includes("Test Player") && !recentText.includes("2.25") && !recentText.includes(entry.id) && !recentText.includes(entry.id.slice(0, 8)) && !recentText.includes("guid-"), recentText);
    check("recent: at most 20 rows", st.recent.length <= 20);
    await ctx.close();

    const failing = await setup({ pushAnswers: [{ status: 503, body: {} }] });
    const fp = await testPush(failing);
    const fpj = JSON.parse(fp.body);
    check("test push that fails: result failed, no TEST: team line", fpj.result === "failed" && teamTexts(failing).length === 0, fp.body);
    const fstate = await getState(failing);
    check("failed test is recorded as the last test", fstate.push.lastTest && fstate.push.lastTest.result === "failed");
    await failing.close();
  }

  console.log("\n=== server-to-server Bearer (LEADERBOARD_CONGRATS_TOKEN) ===");
  {
    logs.length = 0;
    const ctx = await setup();
    const ok = await h.request(ctx.base, { path: "/admin/api/congrats", headers: HUB });
    check("GET state with the congrats token: 200", ok.status === 200 && JSON.parse(ok.body).settings.pushMode === "off", `${ok.status}`);
    const saved = await setModes(ctx, { pushText: "Hi {name}", pushCap: 3 });
    const viaHub = await h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/settings", headers: HUB, body: { pushMode: "off", pushText: "From hub {name}" } });
    check("POST settings with the congrats token: 200, saved", saved.status === 200 && viaHub.status === 200 && JSON.parse(viaHub.body).settings.pushText === "From hub {name}", viaHub.body);
    const badHub = await h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/settings", headers: HUB, body: { pushText: "{oops}" } });
    check("POST settings bad input via token: 400 { error }", badHub.status === 400 && /merge tag/.test(JSON.parse(badHub.body).error));
    const formHub = await h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/settings", headers: { ...HUB, "Content-Type": "text/plain" }, body: "pushMode=on" });
    check("POST with the token still needs JSON (415)", formHub.status === 415 && ctx.storage.settings.get("congrats_push_mode") === "off");
    const otherOrigin = await h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/settings", headers: { ...HUB, Origin: "https://support.example.test" }, body: { pushCap: 4 } });
    check("POST with the token and a foreign Origin header: allowed (server-to-server)", otherOrigin.status === 200 && JSON.parse(otherOrigin.body).push.dailyCap === 4);
    const tp = await testPush(ctx, HUB);
    check("POST test-push with the congrats token: 200 { result, text }", tp.status === 200 && JSON.parse(tp.body).result === "test" && JSON.parse(tp.body).text === "From hub Test Player", tp.body);

    const wrong = await h.request(ctx.base, { path: "/admin/api/congrats", headers: { Authorization: "Bearer not-the-token" } });
    check("wrong token: 401", wrong.status === 401);
    const prefix = await h.request(ctx.base, { path: "/admin/api/congrats", headers: { Authorization: `Bearer ${CONGRATS_TOKEN.slice(0, -1)}` } });
    check("token minus one char: 401", prefix.status === 401);
    const basic = await h.request(ctx.base, { path: "/admin/api/congrats", headers: { Authorization: `Basic ${CONGRATS_TOKEN}` } });
    check("not a Bearer: 401", basic.status === 401);
    const asAdminToken = await h.request(ctx.base, { path: "/admin/api/congrats", headers: { "X-Admin-Token": CONGRATS_TOKEN } });
    check("congrats token in X-Admin-Token: 401", asAdminToken.status === 401);
    const missing = await h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/test-push", body: {} });
    check("missing token on test-push: 401", missing.status === 401);

    const others = [
      ["GET", "/admin/api/entries"], ["GET", "/admin/api/public-keys"], ["GET", "/admin/api/player-profiles"],
      ["GET", "/admin/api/entry-history"], ["GET", "/admin/api/observations"], ["GET", "/admin/api/onboarding-outbox"],
      ["POST", "/admin/api/entries"], ["DELETE", `/admin/api/entries/${KEY}/some-guid`],
      ["POST", "/admin/api/congrats/test-bell"], ["POST", "/admin/api/onboarding-outbox/retry"]
    ];
    const refused = [];
    for (const [method, path] of others) {
      const r = await h.request(ctx.base, { method, path, headers: HUB, body: method === "GET" ? undefined : {} });
      if (r.status !== 401) refused.push(`${method} ${path}=${r.status}`);
    }
    check("every other admin API route refuses the congrats token (401)", refused.length === 0, refused.join(" "));
    const page = await h.request(ctx.base, { path: "/admin", headers: HUB });
    check("/admin page refuses the congrats token", page.status !== 200 || !/<html/i.test(page.body), `${page.status}`);
    const entryWrite = await h.request(ctx.base, { method: "POST", path: "/entry/delete", headers: HUB, body: { publicKey: KEY, userGuid: "x" } });
    check("/entry/delete refuses the congrats token (403)", entryWrite.status === 403);
    check("admin token still works on the congrats routes", (await h.request(ctx.base, { path: "/admin/api/congrats", headers: AUTH })).status === 200);
    check("the congrats token is never logged", !logs.some((l) => l.includes(CONGRATS_TOKEN)));
    await ctx.close();

    const limited = await setup();
    let lastStatus = 0;
    let firstLimited = 0;
    for (let i = 1; i <= 61; i++) {
      const r = await h.request(limited.base, { path: "/admin/api/congrats", headers: HUB });
      lastStatus = r.status;
      if (r.status === 429 && !firstLimited) firstLimited = i;
    }
    check("token calls rate-limited: 61st call in a minute -> 429", firstLimited === 61 && lastStatus === 429, `first 429 at ${firstLimited}`);
    const stillAdmin = await h.request(limited.base, { path: "/admin/api/congrats", headers: AUTH });
    check("the limit does not block admin sessions/token", stillAdmin.status === 200);
    let badLimited = 0;
    for (let i = 1; i <= 21; i++) {
      const r = await h.request(limited.base, { path: "/admin/api/congrats", headers: { Authorization: `Bearer wrong-${i}` } });
      if (r.status === 429 && !badLimited) badLimited = i;
    }
    check("wrong tokens rate-limited per IP: 21st -> 429", badLimited === 21, `first 429 at ${badLimited}`);
    await limited.close();

    const unset = await setup({ congratsToken: "" });
    const u = await h.request(unset.base, { path: "/admin/api/congrats", headers: HUB });
    const ua = await h.request(unset.base, { path: "/admin/api/congrats", headers: AUTH });
    check("token unset: the Bearer door is closed (401), admin token still 200", u.status === 401 && ua.status === 200);
    const emptyBearer = await h.request(unset.base, { path: "/admin/api/congrats", headers: { Authorization: "Bearer " } });
    check("token unset: empty Bearer 401", emptyBearer.status === 401);
    await unset.close();

    logs.length = 0;
    const same = await setup({ congratsToken: ADMIN_TOKEN });
    const s1 = await h.request(same.base, { path: "/admin/api/congrats", headers: AUTH });
    check("congrats token = ADMIN_TOKEN: ignored with a warning (admin token still works as admin)", s1.status === 200 && logs.some((l) => l.includes("equals ADMIN_TOKEN")) && !logs.some((l) => l.includes(ADMIN_TOKEN)));
    await same.close();

    const onlyToken = await setup({ congratsToken: CONGRATS_TOKEN, adminToken: "" });
    const ot = await h.request(onlyToken.base, { path: "/admin/api/congrats", headers: HUB });
    check("token alone (no other admin login configured): the three routes still work", ot.status === 200);
    await onlyToken.close();
  }

  console.log("\n=== storage without the congrats tables (SQLite) ===");
  {
    class NoCongrats extends FakeStorage {}
    NoCongrats.prototype.enqueueCongrats = undefined;
    const ctx = await setup({ storage: new NoCongrats() });
    check("feature off", ctx.service.congrats === null);
    const res = await save(ctx, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    check("save still works", res.status === 200 && res.json.congrats === "none");
    const api = await h.request(ctx.base, { path: "/admin/api/congrats", headers: AUTH });
    check("admin API: 404 with a plain message", api.status === 404);
    await ctx.close();
  }

  console.log("\n=== the secrets are never logged ===");
  check("no log line contains the OneSignal key, the event secret or the congrats token", !logs.some((l) => l.includes(API_KEY) || l.includes(SECRET) || l.includes(CONGRATS_TOKEN)));

  h.finish();
}

main().catch((error) => {
  process.stdout.write(`${error && error.stack}\n`);
  process.exit(1);
});
