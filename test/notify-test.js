// SupportNotifier: server-to-server events to the support site's
// notifications endpoint (used by the top-10 congratulations bell, see
// congrats-test.js). Uses a local stub HTTP server for the support site, and
// checks that game uploads no longer send anything (the old "new #1 on
// upload" trigger was replaced by approval in the admin).
// Run: node test/notify-test.js

const { LeaderboardService } = require("../src/service");
const { createApp } = require("../src/app");
const { SupportNotifier, DEFAULT_URL } = require("../src/notify-support");
const { FakeStorage } = require("./fake-storage");
const h = require("./helpers");

const check = h.check;
const KEY = "536aec42d31fa4ec5c486c219f9821f6a145562fcb069c6f19f40786fdc38678";
const SECRET = "test-notify-secret";

const logs = [];
const capture = (...args) => logs.push(args.join(" "));
console.log = ((original) => (...args) => {
  capture(...args);
  original(...args);
})(console.log);
console.warn = capture;
console.error = capture;

const notifier = (url, extra = {}) =>
  new SupportNotifier({ url, secret: SECRET, timeoutMs: 1000, retryDelaysMs: [50, 50], ...extra });
// As congrats.js sends it: the old keys plus the fully merged title/message
// (the support site's template is just "{title}" / "{message}").
const DATA = {
  player_name: "Test Player", name: "Test Player", score: "2.25g", position: "3rd", country: "United Kingdom", entry_id: "e1",
  title: "New SwitchMax high score!", message: "Congratulations to Test Player, 2.25g, now 3rd on the leaderboard!\nPlay: https://support.thegoldstandard.com/auvesta/switchmax-game.html"
};

async function main() {
  // The notifier's retry timers are unref'd; keep the process alive meanwhile.
  setInterval(() => {}, 1000);
  console.log("\n=== secret unset: nothing is sent, one log line ===");
  {
    const stub = await h.startMockServer(() => ({ status: 202, body: { status: "scheduled" } }));
    logs.length = 0;
    const off = new SupportNotifier({ url: stub.url, secret: "" });
    const results = [await off.send("high_score_approved", "k1", DATA), await off.send("high_score_approved", "k2", DATA)];
    check("off: resolves \"off\"", results.every((r) => r === "off"));
    check("off: no call to the support site", stub.requests.length === 0);
    check("off: exactly one 'notifications: off (no secret)' line", logs.filter((l) => l.includes("notifications: off (no secret)")).length === 1);
    check("off: describe() says off", off.describe() === "notifications: off (no secret)");
    await stub.close();
  }

  console.log("\n=== body, header, test_only ===");
  {
    const stub = await h.startMockServer(() => ({ status: 202, body: { status: "scheduled", notification_id: 1 } }));
    const n = notifier(`${stub.url}/api/notifications/events`);
    const result = await n.send("high_score_approved", "leaderboard:top10:536aec42:e1", DATA);
    const e = stub.requests[0];
    const json = JSON.parse(e.body);
    check("sent", result === "sent");
    check("POST to the events path", e.method === "POST" && e.url === "/api/notifications/events");
    check("Bearer secret header", e.headers.authorization === `Bearer ${SECRET}`);
    check("JSON content type", String(e.headers["content-type"]).startsWith("application/json"));
    check("type, idempotency_key and data", json.type === "high_score_approved" && json.idempotency_key === "leaderboard:top10:536aec42:e1" && JSON.stringify(json.data) === JSON.stringify(DATA));
    check("title and message passed through unchanged (line break kept)", json.data.title === DATA.title && json.data.message === DATA.message && json.data.message.includes("\n"));
    check("no test_only by default", !("test_only" in json));
    await n.send("high_score_approved", "k-test", DATA, { testOnly: true });
    const t = JSON.parse(stub.requests[1].body);
    check("testOnly: top-level test_only:true", t.test_only === true && !("test_only" in t.data));
    await stub.close();

    const skipped = await h.startMockServer(() => ({ status: 202, body: { status: "skipped_off" } }));
    check("202 skipped_off: resolves \"skipped_off\"", (await notifier(skipped.url).send("high_score_approved", "k", DATA)) === "skipped_off");
    await skipped.close();
    const dup = await h.startMockServer(() => ({ status: 200, body: { status: "duplicate" } }));
    check("200 duplicate: resolves \"sent\"", (await notifier(dup.url).send("high_score_approved", "k", DATA)) === "sent");
    await dup.close();
  }

  console.log("\n=== 5xx: retried with the same key; 4xx: not retried ===");
  {
    const stub = await h.startMockServer((_req, i) => (i < 2 ? { status: 503, body: {} } : { status: 202, body: {} }));
    const result = await notifier(stub.url).send("high_score_approved", "k", DATA);
    check("5xx: 3 tries in total (503, 503, 202), sent", stub.requests.length === 3 && result === "sent", `${stub.requests.length} ${result}`);
    check("5xx: every try has the same body", stub.requests.every((r) => r.body === stub.requests[0].body));
    check("5xx: delivered logged", logs.some((l) => l.includes("[notify] high_score_approved: delivered")));
    await stub.close();

    const stub2 = await h.startMockServer(() => ({ status: 500, body: {} }));
    const r2 = await notifier(stub2.url).send("high_score_approved", "k", DATA);
    check("5xx forever: gives up after 3 tries, failed", stub2.requests.length === 3 && r2 === "failed");
    await stub2.close();

    for (const status of [400, 401, 403]) {
      const stub3 = await h.startMockServer(() => ({ status, body: {} }));
      const r3 = await notifier(stub3.url).send("high_score_approved", "k", DATA);
      check(`HTTP ${status}: one try, rejected`, stub3.requests.length === 1 && r3 === "rejected", `${stub3.requests.length} ${r3}`);
      await stub3.close();
    }
  }

  console.log("\n=== support site down or hung ===");
  {
    const dead = await h.startMockServer(() => ({ status: 202 }));
    const deadUrl = dead.url;
    await dead.close();
    const r = await notifier(deadUrl).send("high_score_approved", "k", DATA);
    check("down: failed after 3 tries, logged", r === "failed" && logs.some((l) => l.includes("gave up after 3 tries")));

    const hung = await h.startMockServer(() => "hang");
    const r2 = await notifier(hung.url, { timeoutMs: 200 }).send("high_score_approved", "k", DATA);
    check("hung: timed out and retried (3 tries)", hung.requests.length === 3 && r2 === "failed", `${hung.requests.length}`);
    check("hung: timeout logged", logs.some((l) => l.includes("timeout after 200 ms")));
    await hung.close();
  }

  console.log("\n=== game uploads send nothing (old new-#1 trigger removed) ===");
  {
    const stub = await h.startMockServer(() => ({ status: 202, body: {} }));
    const config = {
      corsOrigin: "*",
      allowedPublicKeys: [],
      maxUsernameLength: 127,
      maxExtraLength: 100,
      observe: { enabled: false },
      notifications: { eventSecret: SECRET, url: stub.url }
    };
    const service = new LeaderboardService(new FakeStorage(), config);
    const app = await h.listen(createApp(service, config));
    for (const [guid, name, score] of [["g1", "Ann-GB-1.00", 100], ["g2", "Ben-GB-2.00", 200], ["g3", "Cy-GB-3.00", 300]]) {
      const res = await h.request(app.base, { method: "POST", path: "/entry/upload", body: { publicKey: KEY, userGuid: guid, username: name, score: String(score), extra: "yes" } });
      check(`upload ${name}: 200`, res.status === 200);
    }
    await h.sleep(200);
    check("new #1 uploads: no event", stub.requests.length === 0, `${stub.requests.length}`);
    await app.close();
    await stub.close();
  }

  console.log("\n=== the secret is never logged; defaults ===");
  check("no log line contains the secret", !logs.some((l) => l.includes(SECRET)));
  check("default URL per contract", new SupportNotifier({}).url === DEFAULT_URL &&
    DEFAULT_URL === "https://support.thegoldstandard.com/api/notifications/events");
  check("default timeout 5 s", new SupportNotifier({}).timeoutMs === 5000);
  const on = new SupportNotifier({ secret: SECRET, url: "https://support.example.test/api/notifications/events" });
  check("describe() on: origin only, no secret", on.describe() === "notifications: on (events to https://support.example.test)");

  h.finish();
}

main().catch((error) => {
  capture(String(error && error.stack));
  process.stdout.write(`${error && error.stack}\n`);
  process.exit(1);
});
