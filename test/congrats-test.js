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
  storage
} = {}) {
  const slackTeam = await h.startMockServer(() => ({ status: 200, body: "ok" }));
  const slackSystem = await h.startMockServer(() => ({ status: 200, body: "ok" }));
  const config = {
    corsOrigin: "*",
    allowedPublicKeys: [],
    adminToken: ADMIN_TOKEN,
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
  const service = new LeaderboardService(storage || new FakeStorage(), config);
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
    check("cut to 200 characters", c.mergeText("x".repeat(300), v).length === 200);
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

  console.log("\n=== bell payload and modes ===");
  {
    const ctx = await setup();
    const s = await save(ctx, { name: "Test Player-United Kingdom-2.25", score: 225, extra: "yes" });
    const entry = await ctx.storage.getEntry(KEY, s.guid);
    await runDue(ctx);
    const b = ctx.bell[0] || { json: {}, headers: {} };
    check("bell: type high_score_approved", b.json.type === "high_score_approved");
    check("bell: data {player_name, name, score, position, country, entry_id}",
      JSON.stringify(b.json.data) === JSON.stringify({ player_name: "Test Player", name: "Test Player", score: "2.25g", position: "1st", country: "United Kingdom", entry_id: entry.id }),
      JSON.stringify(b.json.data));
    check("bell: key leaderboard:top10:<masked key>:<entry id>", b.json.idempotency_key === `leaderboard:top10:${KEY.slice(0, 8)}:${entry.id}`, b.json.idempotency_key);
    check("bell: default mode is Test only -> test_only:true at the top level", b.json.test_only === true && !("test_only" in b.json.data));
    check("bell: Bearer secret", b.headers.Authorization === `Bearer ${SECRET}`);
    check("bell: the real GUID is never sent", !JSON.stringify(b.json).includes(s.guid));
    check("row: bell test, push off (default)", lastRow(ctx).bellResult === "test" && lastRow(ctx).pushResult === "off");

    await setModes(ctx, { bellMode: "on" });
    await save(ctx, { name: "Ben-GB-3.00", score: 300, extra: "yes" });
    await runDue(ctx);
    check("bell On: no test_only", ctx.bell.length === 2 && !("test_only" in ctx.bell[1].json), JSON.stringify(ctx.bell[1] && ctx.bell[1].json));
    check("row: bell sent", lastRow(ctx).bellResult === "sent");

    await setModes(ctx, { bellMode: "off" });
    await save(ctx, { name: "Cy-GB-4.00", score: 400, extra: "yes" });
    await runDue(ctx);
    check("bell Off: no request", ctx.bell.length === 2 && lastRow(ctx).bellResult === "off");
    await ctx.close();
  }

  console.log("\n=== bell: support site automation off, missing secret ===");
  {
    const ctx = await setup({ bellAnswers: [{ status: 202, body: { status: "skipped_off" } }] });
    await save(ctx, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    await runDue(ctx);
    check("skipped_off: recorded as automation off, no failure alert", lastRow(ctx).bellResult === "automation off" && systemTexts(ctx).length === 0);
    await ctx.close();

    logs.length = 0;
    const ctx2 = await setup({ secret: "" });
    await save(ctx2, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    await runDue(ctx2);
    check("no secret: bell off, nothing sent", ctx2.bell.length === 0 && lastRow(ctx2).bellResult === "off");
    await ctx2.close();
  }

  console.log("\n=== push payload and segment per mode ===");
  {
    const ctx = await setup();
    await setModes(ctx, { pushMode: "test", bellMode: "off" });
    const s = await save(ctx, { name: "Test Player-United Kingdom-2.25", score: 225, extra: "yes" });
    const entry = await ctx.storage.getEntry(KEY, s.guid);
    await runDue(ctx);
    const p = ctx.push[0] || { json: {}, headers: {} };
    check("push: OneSignal URL", p.url === "https://onesignal.example.test/notifications?c=push");
    check("push: Authorization Key <api key>", p.headers.Authorization === `Key ${API_KEY}`);
    check("push: app_id", p.json.app_id === APP_ID);
    check("push: text merged", p.json.contents && p.json.contents.en === "Congratulations to Test Player, 2.25g, now 1st on the leaderboard!", JSON.stringify(p.json.contents));
    check("push: heading", p.json.headings && p.json.headings.en === "SwitchMax leaderboard");
    check("push Test only: segment Test Users", JSON.stringify(p.json.included_segments) === "[\"Test Users\"]");
    check("push: stable idempotency_key from the entry id", p.json.idempotency_key === c.stableUuid(`leaderboard-top10:${entry.id}`));
    check("push: no url / link", !("url" in p.json) && !("app_url" in p.json) && !("web_url" in p.json));
    check("row: push test", lastRow(ctx).pushResult === "test");

    await setModes(ctx, { pushMode: "on", pushText: "Well done {name} ({country}) - {position} with {score}{nope}" });
    await save(ctx, { name: "Ben-DE-3.00", score: 300, extra: "yes" });
    await runDue(ctx);
    const p2 = ctx.push[1] || { json: {} };
    check("push On: segment Subscribed Users", JSON.stringify(p2.json.included_segments) === "[\"Subscribed Users\"]");
    check("push: edited text with tags", p2.json.contents && p2.json.contents.en === "Well done Ben (DE) - 1st with 3.00g", JSON.stringify(p2.json.contents));
    check("row: push sent", lastRow(ctx).pushResult === "sent");
    await ctx.close();
  }

  console.log("\n=== push daily cap: 2 per London day, test not counted ===");
  {
    const ctx = await setup();
    await setModes(ctx, { pushMode: "on", bellMode: "on" });
    ctx.service.setClock(Date.UTC(2026, 10, 30, 23, 0) / 1000); // London 30 Nov 23:00
    let score = 1000;
    const approveOne = async () => {
      await save(ctx, { name: `P${score}-GB-${(score / 100).toFixed(2)}`, score: score++, extra: "yes" });
    };
    await approveOne(); await approveOne(); // due 23:10, 23:10
    await runDue(ctx); // 23:10
    check("first two On pushes sent", rows(ctx).filter((r) => r.pushResult === "sent").length === 2);
    await approveOne();
    await runDue(ctx); // 23:20
    check("third the same London day: capped", lastRow(ctx).pushResult === "capped" && ctx.push.length === 2, lastRow(ctx).pushResult);
    check("capped: the bell still goes", lastRow(ctx).bellResult === "sent");
    check("capped: Slack line says capped", teamTexts(ctx).some((t) => t.endsWith("(bell: on, push: capped)")), JSON.stringify(teamTexts(ctx)));
    const state = JSON.parse((await h.request(ctx.base, { path: "/admin/api/congrats", headers: AUTH })).body);
    check("admin: pushes sent today 2/2", state.push.sentToday === 2 && state.push.dailyCap === 2);

    await setModes(ctx, { pushMode: "test" });
    await approveOne();
    await runDue(ctx); // 23:30
    check("Test-mode push over the cap still goes (not counted)", lastRow(ctx).pushResult === "test" && ctx.push.length === 3);
    const t = await h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/test", headers: AUTH, body: {} });
    check("Send test also works over the cap", t.status === 200 && JSON.parse(t.body).push === "test", t.body);

    await setModes(ctx, { pushMode: "on" });
    ctx.service.setClock(Date.UTC(2026, 11, 1, 0, 0) / 1000 - 5 * 60); // 23:55
    await approveOne();
    await runDue(ctx); // 00:05 London, 1 Dec
    check("after London midnight: sent again", lastRow(ctx).pushResult === "sent" && lastRow(ctx).pushDate === "2026-12-01", `${lastRow(ctx).pushResult} ${lastRow(ctx).pushDate}`);
    await ctx.close();

    const bst = await setup({ cap: 1 });
    await setModes(bst, { pushMode: "on" });
    bst.service.setClock(Date.UTC(2026, 6, 1, 22, 40) / 1000); // London 23:40 BST
    await save(bst, { name: "A-GB-1.00", score: 100, extra: "yes" });
    await runDue(bst); // 22:50 UTC = 23:50 London, 1 Jul
    await save(bst, { name: "B-GB-2.00", score: 200, extra: "yes" });
    bst.service.advance(5 * 60); // due 23:10 UTC = 00:10 London, 2 Jul
    await runDue(bst);
    check("summer time: 23:10 UTC is the next London day (cap 1 not reached)", rows(bst).map((r) => r.pushResult).join(",") === "sent,sent" && lastRow(bst).pushDate === "2026-07-02", rows(bst).map((r) => `${r.pushResult}@${r.pushDate}`).join(","));
    await bst.close();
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
    await setModes(bad, { pushMode: "test" });
    await save(bad, { name: "A-GB-1.00", score: 100, extra: "yes" });
    await runDue(bad);
    check("400: one try, failed, alert names the problem", bad.push.length === 1 && lastRow(bad).pushResult === "failed" && systemTexts(bad).some((t) => t.includes("not found")), JSON.stringify(systemTexts(bad)));
    await bad.close();

    const none = await setup({ pushAnswers: [{ status: 200, body: { id: "", errors: ["All included players are not subscribed"] } }] });
    await setModes(none, { pushMode: "test" });
    await save(none, { name: "A-GB-1.00", score: 100, extra: "yes" });
    await runDue(none);
    check("200 without id: recorded as none, no alert", lastRow(none).pushResult === "none" && systemTexts(none).length === 0);
    await none.close();
  }

  console.log("\n=== Slack: team line per congratulations, failures to system ===");
  {
    const ctx = await setup();
    await setModes(ctx, { bellMode: "on", pushMode: "on" });
    await save(ctx, { name: "Test Player-United Kingdom-2.25", score: 225, extra: "yes" });
    await runDue(ctx);
    check("team line, exact text", JSON.stringify(teamTexts(ctx)) === JSON.stringify(["Leaderboard: congratulations sent for Test Player, 2.25g, now 1st (bell: on, push: sent)"]), JSON.stringify(teamTexts(ctx)));
    check("team line went to SLACK_WEBHOOK_URL (#depot-alerts), not the system webhook", ctx.slackTeam.requests.every((r) => r.url === "/team") && systemTexts(ctx).length === 0);

    await setModes(ctx, { bellMode: "test", pushMode: "test" });
    await save(ctx, { name: "Ben-GB-3.00", score: 300, extra: "yes" });
    await runDue(ctx);
    check("both test: TEST: prefix", teamTexts(ctx)[1] === "TEST: Leaderboard: congratulations sent for Ben, 3.00g, now 1st (bell: test, push: test)", teamTexts(ctx)[1]);

    await setModes(ctx, { bellMode: "test", pushMode: "off" });
    await save(ctx, { name: "Cy-GB-4.00", score: 400, extra: "yes" });
    await runDue(ctx);
    check("bell test + push off (nothing to customers): TEST: prefix", teamTexts(ctx)[2] === "TEST: Leaderboard: congratulations sent for Cy, 4.00g, now 1st (bell: test, push: off)", teamTexts(ctx)[2]);

    await setModes(ctx, { bellMode: "off", pushMode: "off" });
    await save(ctx, { name: "Di-GB-5.00", score: 500, extra: "yes" });
    await runDue(ctx);
    check("both off: no Slack line", teamTexts(ctx).length === 3);

    await seed(ctx.storage, { name: "Zed-GB-99.00", score: 9900 });
    for (let i = 0; i < 10; i++) await seed(ctx.storage, { name: `Q${i}-GB-50.00`, score: 5000 + i });
    await setModes(ctx, { bellMode: "on" });
    await save(ctx, { name: "Low-GB-0.10", score: 10, extra: "yes" });
    await runDue(ctx);
    check("cancelled: no Slack line", teamTexts(ctx).length === 3 && systemTexts(ctx).length === 0);
    await ctx.close();

    const failing = await setup({ bellAnswers: [{ status: 503, body: {} }] });
    await setModes(failing, { bellMode: "on" });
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
  }

  console.log("\n=== admin API: settings and Send test ===");
  {
    const ctx = await setup();
    const unauth = await h.request(ctx.base, { path: "/admin/api/congrats" });
    check("no admin auth: 401", unauth.status === 401);
    const state = JSON.parse((await h.request(ctx.base, { path: "/admin/api/congrats", headers: AUTH })).body);
    check("defaults: bell Test only, push Off, default text", state.settings.bellMode === "test" && state.settings.pushMode === "off" && state.settings.pushText === c.DEFAULT_TEXT);
    check("state: merge tags, cap, segments, delay", state.mergeTags.join(" ") === "{name} {score} {position} {country}" && state.push.dailyCap === 2 && state.push.segment === "Subscribed Users" && state.push.testSegment === "Test Users" && state.delayMinutes === 10);
    check("state: preview of the push text", state.push.preview === "Congratulations to Test Player, 2.25g, now 3rd on the leaderboard!");
    check("state: never contains the OneSignal key or app id", !JSON.stringify(state).includes(API_KEY) && !JSON.stringify(state).includes(APP_ID));

    const form = await h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/settings", headers: { ...AUTH, "Content-Type": "application/x-www-form-urlencoded" }, body: "bellMode=on" });
    check("settings: form post refused (415)", form.status === 415);
    const badMode = await setModes(ctx, { bellMode: "maybe" });
    check("settings: unknown mode 400", badMode.status === 400);
    const long = await setModes(ctx, { pushText: "x".repeat(201) });
    check("settings: text over 200 characters 400", long.status === 400);
    const saved = await setModes(ctx, { bellMode: "on", pushMode: "test", pushText: "Nice one {name}!" });
    const savedJson = JSON.parse(saved.body);
    check("settings saved", saved.status === 200 && savedJson.settings.bellMode === "on" && savedJson.settings.pushMode === "test" && savedJson.settings.pushText === "Nice one {name}!", saved.body);
    const reset = await setModes(ctx, { pushText: "  " });
    check("empty text: back to the default", JSON.parse(reset.body).settings.pushText === c.DEFAULT_TEXT);

    await setModes(ctx, { bellMode: "off", pushMode: "off" });
    const formTest = await h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/test", headers: { ...AUTH, "Content-Type": "text/plain" }, body: "x" });
    check("send test: non-JSON refused (415)", formTest.status === 415 && ctx.bell.length === 0);
    const t = await h.request(ctx.base, { method: "POST", path: "/admin/api/congrats/test", headers: AUTH, body: {} });
    await h.sleep(60);
    const tj = JSON.parse(t.body);
    check("send test: 200 bell test, push test (switches Off are ignored)", t.status === 200 && tj.bell === "test" && tj.push === "test", t.body);
    const b = ctx.bell[0] || { json: { data: {} } };
    check("send test: bell test_only with the sample values", b.json.test_only === true && b.json.data.name === "Test Player" && b.json.data.score === "2.25g" && b.json.data.position === "3rd" && b.json.data.country === "United Kingdom");
    check("send test: bell key is a test key", /^leaderboard:top10-test:test-/.test(b.json.idempotency_key), b.json.idempotency_key);
    const p = ctx.push[0] || { json: {} };
    check("send test: push to Test Users only", JSON.stringify(p.json.included_segments) === "[\"Test Users\"]");
    check("send test: TEST: Slack line on the team channel", teamTexts(ctx).length === 1 && teamTexts(ctx)[0] === "TEST: Leaderboard: congratulations sent for Test Player, 2.25g, now 3rd (bell: test, push: test)", JSON.stringify(teamTexts(ctx)));
    const after = JSON.parse((await h.request(ctx.base, { path: "/admin/api/congrats", headers: AUTH })).body);
    check("send test: listed in recent, not counted toward the cap", after.recent.length === 1 && after.recent[0].entryRef === "test" && after.recent[0].push === "test" && after.push.sentToday === 0, JSON.stringify(after.recent));

    await save(ctx, { name: "Ann-GB-2.25", score: 225, extra: "yes" });
    await runDue(ctx);
    const recent = JSON.parse((await h.request(ctx.base, { path: "/admin/api/congrats", headers: AUTH })).body).recent;
    check("recent: newest first, entry ref is a short id, no GUID", recent.length === 2 && recent[0].name === "Ann" && recent[0].position === "1st" && recent[0].entryRef.length === 8 && !JSON.stringify(recent).includes("guid-"), JSON.stringify(recent));
    await ctx.close();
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
  check("no log line contains the OneSignal key or the event secret", !logs.some((l) => l.includes(API_KEY) || l.includes(SECRET)));

  h.finish();
}

main().catch((error) => {
  process.stdout.write(`${error && error.stack}\n`);
  process.exit(1);
});
