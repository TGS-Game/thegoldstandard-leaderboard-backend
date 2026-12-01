// Manual / scheduled app pushes (/admin/api/push/*): summary count, test
// phones (add / rename / remove), send to test phones (ONLY their
// subscription IDs, never a segment) or to everyone (PUSH_SEGMENT),
// idempotency, today's count without Top-10 or test sends, history, auth.
// In-memory FakeStorage and a stubbed OneSignal; no database, no network.
// Run: node test/manual-push-test.js

const { LeaderboardService } = require("../src/service");
const { createApp } = require("../src/app");
const { stableUuid } = require("../src/congrats");
const { FakeStorage } = require("./fake-storage");
const h = require("./helpers");

const check = h.check;
const ADMIN_TOKEN = "test-admin-token";
const CONGRATS_TOKEN = "test-congrats-token-for-the-support-site";
const HUB = { Authorization: `Bearer ${CONGRATS_TOKEN}` };
const APP_ID = "00000000-0000-4000-8000-000000000001";
const API_KEY = "test-onesignal-key";
const SEGMENT = "Total Subscriptions";
const TEST_SEGMENT = "Test users";
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0) / 1000; // 1 Dec 2026 12:00 UTC
const SUB_IPHONE = "11111111-1111-4111-8111-111111111111";
const SUB_ANDROID = "22222222-2222-4222-8222-222222222222";
const SUB_THIRD = "33333333-3333-4333-8333-333333333333";
const SUB_UNKNOWN = "99999999-9999-4999-8999-999999999999";

const logs = [];
const printLine = console.log;
console.log = (...args) => {
  const line = args.map(String).join(" ");
  logs.push(line);
  if (/^\s+(PASS|FAIL)|^\n?===|RESULTS|ALL GREEN|Failures|^\s+- /.test(line)) {
    printLine(line);
  }
};
console.warn = (...args) => logs.push(args.map(String).join(" "));
console.error = (...args) => logs.push(args.map(String).join(" "));

const answer = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  text: async () => JSON.stringify(body)
});

// A fake OneSignal: three known subscriptions, an app count, and POST answers.
function fakeOneSignal({ messageable = 95, postAnswers = [{ status: 200, body: { id: "os-1" } }] } = {}) {
  const calls = [];
  const users = {
    [SUB_IPHONE]: { onesignal: "user-a", type: "iOSPush", enabled: true, lastActive: T0 - 3600 },
    [SUB_ANDROID]: { onesignal: "user-b", type: "AndroidPush", enabled: true, lastActive: T0 - 7200 },
    [SUB_THIRD]: { onesignal: "user-c", type: "Email", enabled: false, lastActive: 0 }
  };
  let posts = 0;
  const impl = async (url, options) => {
    const u = new URL(url);
    const call = { method: options.method, path: u.pathname, search: u.search, headers: options.headers };
    if (options.body) call.json = JSON.parse(options.body);
    calls.push(call);
    if (options.method === "POST") {
      const a = postAnswers[Math.min(posts, postAnswers.length - 1)];
      posts++;
      if (a === "throw") throw new Error("connect ECONNREFUSED");
      return answer(a.status, a.body);
    }
    let m = u.pathname.match(/^\/apps\/([^/]+)$/);
    if (m) return answer(200, { id: APP_ID, players: 218, messageable_players: messageable });
    m = u.pathname.match(/^\/apps\/[^/]+\/subscriptions\/([^/]+)\/user\/identity$/);
    if (m) {
      const user = users[m[1]];
      return user ? answer(200, { identity: { onesignal_id: user.onesignal } }) : answer(404, { errors: [{ title: "Subscription not found" }] });
    }
    m = u.pathname.match(/^\/apps\/[^/]+\/users\/by\/onesignal_id\/([^/]+)$/);
    if (m) {
      const [subId, user] = Object.entries(users).find(([, value]) => value.onesignal === m[1]) || [];
      if (!user) return answer(404, {});
      return answer(200, {
        properties: { last_active: user.lastActive },
        identity: { onesignal_id: user.onesignal },
        subscriptions: [{ id: subId, type: user.type, enabled: user.enabled, notification_types: user.enabled ? 1 : -2 }]
      });
    }
    return answer(404, {});
  };
  return { impl, calls, users, posts: () => calls.filter((c) => c.method === "POST") };
}

async function setup({ oneSignal = true, segment = SEGMENT, congratsToken = CONGRATS_TOKEN, storage, os } = {}) {
  const config = {
    corsOrigin: "*",
    allowedPublicKeys: [],
    adminToken: ADMIN_TOKEN,
    congratsToken,
    sessionSecret: "test-session-secret",
    maxUsernameLength: 127,
    maxExtraLength: 100,
    observe: { enabled: false },
    notifications: { eventSecret: "", url: "https://support.example.test/api/notifications/events" },
    congrats: {
      delayMinutes: 10,
      pushDailyCap: 2,
      oneSignalAppId: oneSignal ? APP_ID : "",
      oneSignalApiKey: oneSignal ? API_KEY : "",
      oneSignalUrl: "https://onesignal.example.test/notifications?c=push",
      pushSegment: segment,
      pushTestSegment: TEST_SEGMENT,
      pushRetryDelaysMs: [5, 5]
    }
  };
  const store = storage || new FakeStorage();
  const service = new LeaderboardService(store, config);
  const app = await h.listen(createApp(service, config));
  const fake = os || fakeOneSignal();
  let clock = T0;
  if (service.manualPush) {
    service.manualPush.fetchImpl = fake.impl;
    service.manualPush.now = () => clock;
  }
  if (service.congrats) {
    service.congrats.now = () => clock;
  }
  const ctx = {
    service,
    storage: store,
    os: fake,
    base: app.base,
    setClock: (value) => { clock = value; },
    advance: (seconds) => { clock += seconds; },
    close: () => app.close()
  };
  ctx.call = async (method, path, body, headers = HUB) => {
    const res = await h.request(app.base, { method, path, headers, body });
    let json = null;
    try { json = JSON.parse(res.body); } catch (_error) { json = null; }
    return { status: res.status, json, body: res.body };
  };
  return ctx;
}

async function addPhone(ctx, subscriptionId, name) {
  return ctx.call("POST", "/admin/api/push/test-phones", { subscription_id: subscriptionId, name });
}

async function main() {
  console.log("\n=== auth ===");
  {
    const ctx = await setup();
    const routes = [
      ["GET", "/admin/api/push/summary"],
      ["GET", "/admin/api/push/test-phones"],
      ["POST", "/admin/api/push/test-phones", { subscription_id: SUB_IPHONE, name: "A" }],
      ["POST", "/admin/api/push/test-phones/1", { name: "B" }],
      ["DELETE", "/admin/api/push/test-phones/1"],
      ["POST", "/admin/api/push/send", { idempotency_key: "support:push:1", text: "Hi", target: "all" }],
      ["GET", "/admin/api/push/history"]
    ];
    for (const [method, path, body] of routes) {
      const none = await ctx.call(method, path, body, {});
      const wrong = await ctx.call(method, path, body, { Authorization: "Bearer wrong-token" });
      check(`${method} ${path}: no token 401 JSON, wrong token 401`, none.status === 401 && none.json && none.json.error === "Unauthorized." && wrong.status === 401);
    }
    check("nothing was sent to OneSignal without auth", ctx.os.calls.length === 0);
    const admin = await ctx.call("GET", "/admin/api/push/summary", undefined, { Authorization: `Bearer ${ADMIN_TOKEN}` });
    check("the admin token works too", admin.status === 200);
    await ctx.close();

    const unset = await setup({ congratsToken: "" });
    const r = await unset.call("GET", "/admin/api/push/summary");
    check("token unset: Bearer door closed (401)", r.status === 401);
    await unset.close();
  }

  console.log("\n=== summary ===");
  {
    const ctx = await setup();
    const s = await ctx.call("GET", "/admin/api/push/summary");
    check("summary 200 with linked, segment, phones from messageable_players", s.status === 200 && s.json.linked === true &&
      s.json.audience.segment === SEGMENT && s.json.audience.phones === 95, s.body);
    check("counted_at is an ISO time", s.json.audience.counted_at === new Date(T0 * 1000).toISOString());
    check("sent_all_today 0, congrats_cap {used 0, cap 2}", s.json.sent_all_today === 0 && s.json.congrats_cap.used === 0 && s.json.congrats_cap.cap === 2);
    const appGets = () => ctx.os.calls.filter((c) => c.method === "GET" && /^\/apps\/[^/]+$/.test(c.path));
    check("count read with GET /apps/{app_id} and the Key header", appGets().length === 1 && appGets()[0].path === `/apps/${APP_ID}` && appGets()[0].headers.Authorization === `Key ${API_KEY}`);
    await ctx.call("GET", "/admin/api/push/summary");
    check("cached: a second summary within 5 min makes no new call", appGets().length === 1);
    ctx.advance(301);
    const later = await ctx.call("GET", "/admin/api/push/summary");
    check("after 5 min: counted again", appGets().length === 2 && later.json.audience.counted_at === new Date((T0 + 301) * 1000).toISOString());
    check("summary never POSTs", ctx.os.posts().length === 0);
    await ctx.close();

    const sub = await setup({ segment: "Active Subscriptions" });
    const s2 = await sub.call("GET", "/admin/api/push/summary");
    check("a segment that is not the whole app: phones null (OneSignal has no segment size)", s2.json.audience.phones === null && sub.os.calls.length === 0);
    await sub.close();

    const off = await setup({ oneSignal: false });
    const s3 = await off.call("GET", "/admin/api/push/summary");
    check("OneSignal not set up: linked false, phones null", s3.status === 200 && s3.json.linked === false && s3.json.audience.phones === null);
    await off.close();

    const broken = fakeOneSignal();
    const impl = broken.impl;
    broken.impl = async (url, options) => (new URL(url).pathname.split("/").length === 3 ? answer(503, {}) : impl(url, options));
    const bad = await setup({ os: broken });
    const s4 = await bad.call("GET", "/admin/api/push/summary");
    check("OneSignal down: phones null, still 200", s4.status === 200 && s4.json.audience.phones === null);
    await bad.close();
  }

  console.log("\n=== test phones: add / rename / remove ===");
  {
    const ctx = await setup();
    const empty = await ctx.call("GET", "/admin/api/push/test-phones");
    check("empty list; auto_import unsupported with how_to", empty.status === 200 && Array.isArray(empty.json.phones) && empty.json.phones.length === 0 &&
      empty.json.auto_import === "unsupported" && /Subscription ID/.test(empty.json.how_to));
    const a = await addPhone(ctx, SUB_IPHONE.toUpperCase(), "  Phone   one ");
    check("add: 200, iPhone, last_seen from OneSignal, name tidied, source manual", a.status === 200 && a.json.phone.subscription_id === SUB_IPHONE &&
      a.json.phone.platform === "iPhone" && a.json.phone.name === "Phone one" && a.json.phone.source === "manual" &&
      a.json.phone.last_seen === new Date((T0 - 3600) * 1000).toISOString() && a.json.phone.subscribed === true, a.body);
    const b = await addPhone(ctx, SUB_ANDROID, "Phone two");
    check("add Android", b.status === 200 && b.json.phone.platform === "Android");
    const c = await addPhone(ctx, SUB_THIRD, "Other device");
    check("other type -> Other, not subscribed", c.status === 200 && c.json.phone.platform === "Other" && c.json.phone.subscribed === false);
    check("add validated with read-only GETs (identity, then user)", ctx.os.calls.some((x) => x.path === `/apps/${APP_ID}/subscriptions/${SUB_IPHONE}/user/identity`) &&
      ctx.os.calls.some((x) => x.path === `/apps/${APP_ID}/users/by/onesignal_id/user-a`) && ctx.os.posts().length === 0);
    const dup = await addPhone(ctx, SUB_IPHONE, "Again");
    check("same subscription again: 409", dup.status === 409 && dup.json.error);
    const unknown = await addPhone(ctx, SUB_UNKNOWN, "Nobody");
    check("unknown subscription: 400", unknown.status === 400 && /doesn't know/.test(unknown.json.error));
    const notUuid = await addPhone(ctx, "not-an-id", "X");
    check("not a subscription ID: 400", notUuid.status === 400);
    const noName = await addPhone(ctx, SUB_UNKNOWN, "  ");
    check("no name: 400", noName.status === 400);
    const longName = await addPhone(ctx, SUB_UNKNOWN, "x".repeat(61));
    check("name over 60: 400", longName.status === 400);
    const form = await h.request(ctx.base, { method: "POST", path: "/admin/api/push/test-phones", headers: { ...HUB, "Content-Type": "application/x-www-form-urlencoded" }, body: "subscription_id=x" });
    check("not JSON: 415", form.status === 415);

    const list = await ctx.call("GET", "/admin/api/push/test-phones");
    check("list: three phones in order", list.json.phones.length === 3 && list.json.phones.map((p) => p.name).join("|") === "Phone one|Phone two|Other device");

    const ren = await ctx.call("POST", `/admin/api/push/test-phones/${a.json.phone.id}`, { name: "Work iPhone" });
    check("rename: 200 with the new name", ren.status === 200 && ren.json.phone.name === "Work iPhone" && ren.json.phone.subscription_id === SUB_IPHONE);
    const renBad = await ctx.call("POST", "/admin/api/push/test-phones/999", { name: "X" });
    check("rename unknown id: 404", renBad.status === 404);
    const renEmpty = await ctx.call("POST", `/admin/api/push/test-phones/${a.json.phone.id}`, { name: "" });
    check("rename to empty: 400", renEmpty.status === 400);

    const callsBefore = ctx.os.calls.length;
    const del = await ctx.call("DELETE", `/admin/api/push/test-phones/${c.json.phone.id}`);
    check("remove: 200, gone from the list, OneSignal not called", del.status === 200 && ctx.os.calls.length === callsBefore &&
      (await ctx.call("GET", "/admin/api/push/test-phones")).json.phones.length === 2);
    const delAgain = await ctx.call("DELETE", `/admin/api/push/test-phones/${c.json.phone.id}`);
    check("remove again: 404", delAgain.status === 404);

    // Refresh: platform / last seen read again after 10 minutes.
    ctx.os.users[SUB_IPHONE].lastActive = T0 + 500;
    ctx.advance(601);
    const refreshed = await ctx.call("GET", "/admin/api/push/test-phones");
    const phone = refreshed.json.phones.find((p) => p.subscription_id === SUB_IPHONE);
    check("list refreshes last_seen from OneSignal after 10 min", phone.last_seen === new Date((T0 + 500) * 1000).toISOString());
    const getsBefore = ctx.os.calls.length;
    await ctx.call("GET", "/admin/api/push/test-phones");
    check("no refresh again within 10 min", ctx.os.calls.length === getsBefore);
    await ctx.close();

    const off = await setup({ oneSignal: false });
    const r = await addPhone(off, SUB_IPHONE, "A");
    check("add without OneSignal set up: 503", r.status === 503);
    await off.close();
  }

  console.log("\n=== send: test target ===");
  {
    const ctx = await setup();
    const p1 = (await addPhone(ctx, SUB_IPHONE, "One")).json.phone;
    const p2 = (await addPhone(ctx, SUB_ANDROID, "Two")).json.phone;
    const send = (body) => ctx.call("POST", "/admin/api/push/send", body);
    const base = { title: "Hello", text: "A test push", target: "test" };

    const r = await send({ ...base, idempotency_key: "support:push:7:test:1", test_phone_ids: [p2.id] });
    const post = ctx.os.posts()[0];
    check("test send: 200 sent, recipients 1, onesignal_id", r.status === 200 && r.json.status === "sent" && r.json.recipients === 1 && r.json.onesignal_id === "os-1", r.body);
    check("test send: include_subscription_ids = ONLY the ticked phone", post && JSON.stringify(post.json.include_subscription_ids) === JSON.stringify([SUB_ANDROID]));
    check("test send: no segment, no other targeting", post && post.json.included_segments === undefined && post.json.included_segments === undefined &&
      post.json.include_aliases === undefined && post.json.filters === undefined && post.json.include_player_ids === undefined);
    check("test send: text, title, app id, Key auth, idempotency UUID from the key", post.json.contents.en === "A test push" && post.json.headings.en === "Hello" &&
      post.json.app_id === APP_ID && post.headers.Authorization === `Key ${API_KEY}` && post.json.idempotency_key === stableUuid("manual-push:support:push:7:test:1"));
    check("test send posts to the notifications URL", post.path === "/notifications");

    const two = await send({ ...base, idempotency_key: "support:push:7:test:2", test_phone_ids: [p1.id, String(p2.id), p1.id] });
    const post2 = ctx.os.posts()[1];
    check("two phones (one repeated): both IDs once each", two.status === 200 && two.json.recipients === 2 &&
      JSON.stringify(post2.json.include_subscription_ids) === JSON.stringify([SUB_IPHONE, SUB_ANDROID]) && post2.json.included_segments === undefined);

    const posted = ctx.os.posts().length;
    const missing = await send({ ...base, idempotency_key: "support:push:7:test:3" });
    const empty = await send({ ...base, idempotency_key: "support:push:7:test:4", test_phone_ids: [] });
    const unknown = await send({ ...base, idempotency_key: "support:push:7:test:5", test_phone_ids: [999] });
    const mixed = await send({ ...base, idempotency_key: "support:push:7:test:6", test_phone_ids: [p1.id, 999] });
    const junk = await send({ ...base, idempotency_key: "support:push:7:test:7", test_phone_ids: ["abc"] });
    const notArray = await send({ ...base, idempotency_key: "support:push:7:test:8", test_phone_ids: p1.id });
    check("missing / empty / unknown / partly unknown / junk / not-a-list test_phone_ids: all 400",
      [missing, empty, unknown, mixed, junk, notArray].every((x) => x.status === 400 && x.json.error), [missing, empty, unknown, mixed, junk, notArray].map((x) => x.status).join(","));
    check("...and nothing was sent (never falls back to a segment or everyone)", ctx.os.posts().length === posted);
    check("...and no send row was kept for them", ctx.storage.pushSends.length === 2);

    const allWithIds = await send({ idempotency_key: "support:push:7:x", text: "Hi", target: "all", test_phone_ids: [p1.id] });
    check('test_phone_ids with target "all": 400, nothing sent', allWithIds.status === 400 && ctx.os.posts().length === posted);

    const today = await ctx.call("GET", "/admin/api/push/summary");
    check("test sends do not count in sent_all_today", today.json.sent_all_today === 0);
    await ctx.close();
  }

  console.log("\n=== send: everyone ===");
  {
    const ctx = await setup();
    await ctx.call("GET", "/admin/api/push/summary"); // the confirm box reads the count first
    const r = await ctx.call("POST", "/admin/api/push/send", { idempotency_key: "support:push:42", text: "News for everyone", target: "all", expected_phones: 95 });
    const post = ctx.os.posts()[0];
    check("all: 200 sent, recipients = the counted phones", r.status === 200 && r.json.status === "sent" && r.json.recipients === 95, r.body);
    check("all: included_segments = [PUSH_SEGMENT] only (same as Top-10), no subscription IDs", JSON.stringify(post.json.included_segments) === JSON.stringify([SEGMENT]) &&
      post.json.include_subscription_ids === undefined);
    check("all: no title -> no headings", post.json.headings === undefined);
    const s = await ctx.call("GET", "/admin/api/push/summary");
    check("sent_all_today = 1", s.json.sent_all_today === 1);
    check("manual push does not touch the Top-10 cap", s.json.congrats_cap.used === 0 && ctx.storage.congrats.length === 0);

    // Top-10 pushes (real and test) never count as pushes to everyone.
    ctx.storage.congrats.push({ id: 900, entryId: "e9", isTest: false, status: "done", reason: "", pushResult: "sent", bellResult: "sent", pushDate: "2026-12-01", createdAt: T0, processedAt: T0 + 5, position: "1st" });
    ctx.storage.congrats.push({ id: 901, entryId: "test-1", isTest: true, status: "done", reason: "", pushResult: "test", bellResult: "", pushDate: "2026-12-01", createdAt: T0 + 6, processedAt: T0 + 6, position: "3rd" });
    const s2 = await ctx.call("GET", "/admin/api/push/summary");
    check("sent_all_today excludes Top-10 pushes; congrats_cap.used shows them", s2.json.sent_all_today === 1 && s2.json.congrats_cap.used === 1);

    // Yesterday's push does not count today (London day).
    ctx.setClock(Date.UTC(2026, 11, 2, 0, 30, 0) / 1000);
    const s3 = await ctx.call("GET", "/admin/api/push/summary");
    check("next London day: sent_all_today back to 0", s3.json.sent_all_today === 0);

    const bad = [
      { text: "x", target: "all" },
      { idempotency_key: "has spaces", text: "x", target: "all" },
      { idempotency_key: "k1", target: "all" },
      { idempotency_key: "k1", text: "   ", target: "all" },
      { idempotency_key: "k1", text: "x".repeat(201), target: "all" },
      { idempotency_key: "k1", title: "t".repeat(61), text: "x", target: "all" },
      { idempotency_key: "k1", text: "x", target: "everyone" },
      { idempotency_key: "k1", text: "x" },
      { idempotency_key: "k1", text: "x", target: "all", expected_phones: -1 }
    ];
    const before = ctx.os.posts().length;
    const results = [];
    for (const body of bad) results.push((await ctx.call("POST", "/admin/api/push/send", body)).status);
    check("bad bodies: all 400, nothing sent", results.every((x) => x === 400) && ctx.os.posts().length === before, results.join(","));
    const ok200 = await ctx.call("POST", "/admin/api/push/send", { idempotency_key: "k-max", text: "x".repeat(200), title: "t".repeat(60), target: "all" });
    check("200 characters + 60-character title: accepted", ok200.status === 200);
    await ctx.close();
  }

  console.log("\n=== idempotency ===");
  {
    const ctx = await setup();
    const p1 = (await addPhone(ctx, SUB_IPHONE, "One")).json.phone;
    const body = { idempotency_key: "support:push:5", text: "Once only", target: "all" };
    const first = await ctx.call("POST", "/admin/api/push/send", body);
    const second = await ctx.call("POST", "/admin/api/push/send", body);
    const third = await ctx.call("POST", "/admin/api/push/send", { ...body, text: "Changed text" });
    check("same key: first sent, then duplicate (same recipients and id), one POST only", first.json.status === "sent" && second.status === 200 &&
      second.json.status === "duplicate" && second.json.onesignal_id === "os-1" && second.json.recipients === first.json.recipients &&
      third.json.status === "duplicate" && ctx.os.posts().length === 1);
    const otherTarget = await ctx.call("POST", "/admin/api/push/send", { ...body, target: "test", test_phone_ids: [p1.id] });
    check("same key, other target: 409, nothing sent", otherTarget.status === 409 && ctx.os.posts().length === 1);
    const s = await ctx.call("GET", "/admin/api/push/summary");
    check("duplicates count once in sent_all_today", s.json.sent_all_today === 1);

    // Two at the same time: one send only.
    const both = await Promise.all([
      ctx.call("POST", "/admin/api/push/send", { idempotency_key: "support:push:6", text: "Race", target: "all" }),
      ctx.call("POST", "/admin/api/push/send", { idempotency_key: "support:push:6", text: "Race", target: "all" })
    ]);
    const statuses = both.map((x) => (x.status === 200 ? x.json.status : x.status)).sort().join(",");
    check("two at once with one key: one sent, the other duplicate or 409; one POST", ctx.os.posts().length === 2 &&
      both.filter((x) => x.json && x.json.status === "sent").length === 1, statuses);
    await ctx.close();

    // Failed send: 502, may be tried again with the same key (same OneSignal idempotency_key).
    const os = fakeOneSignal({ postAnswers: [{ status: 400, body: { errors: ["bad"] } }, { status: 200, body: { id: "os-2" } }] });
    const f = await setup({ os });
    const fail = await f.call("POST", "/admin/api/push/send", { idempotency_key: "support:push:8", text: "Retry me", target: "all" });
    check("OneSignal refuses: 502 with an error, not counted", fail.status === 502 && fail.json && /not sent/.test(fail.json.error) &&
      (await f.call("GET", "/admin/api/push/summary")).json.sent_all_today === 0, fail.body);
    const retry = await f.call("POST", "/admin/api/push/send", { idempotency_key: "support:push:8", text: "Retry me", target: "all" });
    const posts = f.os.posts();
    check("retry after a failure: sent, with the SAME OneSignal idempotency_key", retry.status === 200 && retry.json.status === "sent" &&
      posts.length === 2 && posts[0].json.idempotency_key === posts[1].json.idempotency_key);
    const again = await f.call("POST", "/admin/api/push/send", { idempotency_key: "support:push:8", text: "Retry me", target: "all" });
    check("then duplicate", again.json.status === "duplicate" && f.os.posts().length === 2);
    await f.close();

    // 200 without an id (nobody to send to): 502, not "sent".
    const none = await setup({ os: fakeOneSignal({ postAnswers: [{ status: 200, body: { id: "", errors: ["All included players are not subscribed"] } }] }) });
    const p = (await addPhone(none, SUB_IPHONE, "One")).json.phone;
    const r = await none.call("POST", "/admin/api/push/send", { idempotency_key: "support:push:9:test:1", text: "x", target: "test", test_phone_ids: [p.id] });
    check("OneSignal sends nothing: 502", r.status === 502);
    await none.close();

    // 5xx: retried with the same body.
    const flaky = await setup({ os: fakeOneSignal({ postAnswers: [{ status: 503, body: {} }, { status: 200, body: { id: "os-3" } }] }) });
    const fr = await flaky.call("POST", "/admin/api/push/send", { idempotency_key: "support:push:10", text: "x", target: "all" });
    const fp = flaky.os.posts();
    check("5xx then ok: sent after 2 tries, same body", fr.json.status === "sent" && fp.length === 2 && JSON.stringify(fp[0].json) === JSON.stringify(fp[1].json));
    await flaky.close();

    // Not set up: 503, nothing recorded.
    const off = await setup({ oneSignal: false });
    const o = await off.call("POST", "/admin/api/push/send", { idempotency_key: "support:push:11", text: "x", target: "all" });
    check("OneSignal not set up: 503, no row", o.status === 503 && off.storage.pushSends.length === 0);
    await off.close();
  }

  console.log("\n=== history ===");
  {
    const ctx = await setup();
    const p1 = (await addPhone(ctx, SUB_IPHONE, "Secret Name")).json.phone;
    await ctx.call("POST", "/admin/api/push/send", { idempotency_key: "support:push:1:test:1", text: "t", target: "test", test_phone_ids: [p1.id] });
    ctx.advance(10);
    await ctx.call("POST", "/admin/api/push/send", { idempotency_key: "support:push:1", text: "t", target: "all", source: "scheduled" });
    ctx.storage.congrats.push({ id: 900, entryId: "e9", isTest: false, status: "done", reason: "", name: "Player Name", pushResult: "sent", bellResult: "sent", pushDate: "2026-12-01", createdAt: T0 + 20, processedAt: T0 + 20, position: "1st" });
    ctx.storage.congrats.push({ id: 901, entryId: "e10", isTest: false, status: "done", reason: "", pushResult: "off", bellResult: "sent", pushDate: "", createdAt: T0 + 30, processedAt: T0 + 30, position: "2nd" });
    const r = await ctx.call("GET", "/admin/api/push/history?limit=50");
    const rows = r.json.rows;
    check("history: newest first, top10 + scheduled + manual test, push-off Top-10 rows left out", r.status === 200 && rows.length === 3 &&
      rows[0].source === "top10" && rows[0].target === "all" && rows[0].status === "sent" &&
      rows[1].source === "scheduled" && rows[1].target === "all" && rows[1].recipients === 95 &&
      rows[2].source === "manual" && rows[2].target === "test" && rows[2].recipients === 1, JSON.stringify(rows));
    check("history rows: only at/target/recipients/status/source, no names", rows.every((row) => Object.keys(row).sort().join(",") === "at,recipients,source,status,target") &&
      !r.body.includes("Secret Name") && !r.body.includes("Player Name") && !r.body.includes(SUB_IPHONE));
    const one = await ctx.call("GET", "/admin/api/push/history?limit=1");
    check("limit respected", one.json.rows.length === 1);
    await ctx.close();
  }

  console.log("\n=== storage without the push tables (SQLite) ===");
  {
    class NoPush extends FakeStorage {}
    NoPush.prototype.claimPushSend = undefined;
    const ctx = await setup({ storage: new NoPush() });
    const r = await ctx.call("GET", "/admin/api/push/summary");
    check("feature off: 404 JSON", ctx.service.manualPush === null && r.status === 404 && r.json.error);
    await ctx.close();
  }

  console.log("\n=== secrets ===");
  check("no log line contains the OneSignal key or the token", !logs.some((l) => l.includes(API_KEY) || l.includes(CONGRATS_TOKEN)));

  h.finish();
}

main().catch((error) => {
  process.stdout.write(`${error && error.stack}\n`);
  process.exit(1);
});
