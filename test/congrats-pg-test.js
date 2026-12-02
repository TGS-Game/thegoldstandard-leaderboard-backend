// Top-10 congratulations on the real Postgres storage: the congrats_queue and
// app_settings tables, idempotent enqueue (queued / duplicate / requeued after
// a cancel), claiming with a lease, the daily push count, the recent list,
// settings, and one end-to-end approval -> bell through the service.
// Run: TEST_DATABASE_URL=postgres://user@localhost:5432/throwaway node test/congrats-pg-test.js

const { PostgresStorage } = require("../src/storage/postgres");
const { LeaderboardService } = require("../src/service");
const { createApp } = require("../src/app");
const h = require("./helpers");

const url = h.requireTestDatabase();
const check = h.check;
const KEY = "536aec42d31fa4ec5c486c219f9821f6a145562fcb069c6f19f40786fdc38678";
const ADMIN_TOKEN = "test-admin-token";

console.warn = () => {};

async function main() {
  await h.dropTables([...h.ALL_TABLES, "upload_sessions", "onboarding_outbox", "alert_state", "congrats_queue", "app_settings"]);
  const storage = new PostgresStorage(url, { ssl: false });
  await storage.initialize();
  await storage.initialize(); // twice: CREATE ... IF NOT EXISTS

  console.log("\n=== queue ===");
  const base = { publicKey: KEY, userGuid: "guid-1", createdAt: 1000, dueAt: 1600 };
  check("new entry: queued", (await storage.enqueueCongrats({ entryId: "e1", ...base })) === "queued");
  check("same entry while pending: duplicate", (await storage.enqueueCongrats({ entryId: "e1", ...base })) === "duplicate");
  check("not due yet: nothing claimed", (await storage.claimDueCongrats(1599, 10, 120)).length === 0);
  const claimed = await storage.claimDueCongrats(1600, 10, 120);
  check("due: claimed with its fields", claimed.length === 1 && claimed[0].entryId === "e1" && claimed[0].userGuid === "guid-1" && claimed[0].dueAt === 1600, JSON.stringify(claimed));
  check("leased: not claimed twice", (await storage.claimDueCongrats(1601, 10, 120)).length === 0);
  check("lease over: claimable again", (await storage.claimDueCongrats(1721, 10, 120)).length === 1);
  await storage.finishCongrats(claimed[0].id, {
    status: "cancelled", reason: "no longer approved", name: "", scoreText: "", position: "", country: "",
    bellResult: "", pushResult: "", pushDate: "", processedAt: 1730
  });
  check("cancelled then approved again: requeued", (await storage.enqueueCongrats({ entryId: "e1", ...base, dueAt: 2400 })) === "requeued");
  const again = await storage.claimDueCongrats(2400, 10, 120);
  check("requeued row is due at the new time", again.length === 1 && again[0].dueAt === 2400);
  await storage.finishCongrats(again[0].id, {
    status: "done", reason: "", name: "Ann", scoreText: "2.25g", position: "1st", country: "GB",
    bellResult: "sent", pushResult: "sent", pushDate: "2026-11-30", processedAt: 2410
  });
  check("done: duplicate for good", (await storage.enqueueCongrats({ entryId: "e1", ...base })) === "duplicate");

  await storage.enqueueCongrats({ entryId: "e2", ...base, dueAt: 100 });
  const e2 = (await storage.claimDueCongrats(3000, 10, 120))[0];
  await storage.finishCongrats(e2.id, {
    status: "done", reason: "", name: "Ben", scoreText: "3.00g", position: "1st", country: "GB",
    bellResult: "test", pushResult: "test", pushDate: "2026-11-30", processedAt: 3000
  });
  await storage.recordCongratsTest({
    entryId: "test-abc", createdAt: 3100, name: "Test Player", scoreText: "2.25g", position: "3rd",
    country: "United Kingdom", bellResult: "test", pushResult: "test", pushDate: "2026-11-30"
  });
  check("push count: only real (sent) pushes that London day", (await storage.countCongratsPushes("2026-11-30")) === 1 && (await storage.countCongratsPushes("2026-12-01")) === 0);
  const recent = await storage.listCongrats(20);
  check("recent: newest first, test flagged", recent.length === 3 && recent[0].entryId === "test-abc" && recent[0].isTest === true && recent[2].entryId === "e1" && recent[2].processedAt === 2410, JSON.stringify(recent.map((r) => r.entryId)));

  const last = await storage.lastCongratsSent();
  check("last sent per channel: real rows only (tests and test results ignored)",
    last.bell && last.bell.name === "Ann" && last.bell.at === 2410 && last.bell.position === "1st" && last.push && last.push.name === "Ann", JSON.stringify(last));
  await storage.recordCongratsTest({
    entryId: "test-def", createdAt: 3200, name: "Test Player", scoreText: "2.25g", position: "3rd",
    country: "United Kingdom", bellResult: "sent", pushResult: "", pushDate: "2026-11-30"
  });
  check("last sent: a test row is never counted, even with result sent", (await storage.lastCongratsSent()).bell.name === "Ann");

  console.log("\n=== settings ===");
  check("missing setting: null", (await storage.getSetting("congrats_bell_mode")) === null);
  await storage.setSetting("congrats_bell_mode", "on", 1);
  await storage.setSetting("congrats_bell_mode", "off", 2);
  check("set + overwrite", (await storage.getSetting("congrats_bell_mode")) === "off");

  console.log("\n=== end to end on Postgres ===");
  // Old bell rows stay in app_settings but are no longer read: the bell always
  // goes, and the support site renders its own text.
  await storage.setSetting("congrats_bell_mode", "off", 3);
  await storage.setSetting("congrats_bell_title", "Well done {name}!", 3);
  const bell = [];
  const config = {
    corsOrigin: "*",
    allowedPublicKeys: [],
    adminToken: ADMIN_TOKEN,
    congratsToken: "pg-congrats-token",
    maxUsernameLength: 127,
    maxExtraLength: 100,
    observe: { enabled: false },
    notifications: { eventSecret: "s", url: "https://support.example.test/x" },
    congrats: { delayMinutes: 0 }
  };
  const service = new LeaderboardService(storage, config);
  service.supportNotifier.fetchImpl = async (_url, options) => {
    bell.push(JSON.parse(options.body));
    return { ok: true, status: 202, text: async () => "{\"status\":\"scheduled\"}" };
  };
  const app = await h.listen(createApp(service, config));
  const res = await h.request(app.base, {
    method: "POST",
    path: "/admin/api/entries",
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    body: { publicKey: KEY, userGuid: "guid-pg", username: "Test Player-United Kingdom-2.25", score: 225, extra: "yes" }
  });
  check("approval through the API: queued", res.status === 200 && JSON.parse(res.body).congrats === "queued", res.body);
  await service.congrats.kick();
  check("bell sent (old bell Off row ignored, never test_only), raw values + link, no title", bell.length === 1 && !("test_only" in bell[0]) && bell[0].data.position === "1st" && bell[0].data.score === "2.25g" && bell[0].data.name === "Test Player" && typeof bell[0].data.link === "string" && !("title" in bell[0].data), JSON.stringify(bell));
  check("old bell rows left untouched", (await storage.getSetting("congrats_bell_mode")) === "off" && (await storage.getSetting("congrats_bell_title")) === "Well done {name}!");
  const hub = { Authorization: "Bearer pg-congrats-token" };
  const stateRes = await h.request(app.base, { path: "/admin/api/congrats", headers: hub });
  const state = JSON.parse(stateRes.body);
  check("state from Postgres via the congrats token: push Off, recent without names", stateRes.status === 200 && state.settings.pushMode === "off" && state.recent[0].position === "1st" && state.recent[0].bell === "sent" && !JSON.stringify(state.recent).includes("Test Player") && JSON.stringify(state.push.lastSent) === JSON.stringify({ at: new Date(2410 * 1000).toISOString(), position: "1st" }), stateRes.body);
  const saved = await h.request(app.base, { method: "POST", path: "/admin/api/congrats/settings", headers: hub, body: { pushText: "Hi {name}", pushCap: 3 } });
  check("settings saved to Postgres via the token", saved.status === 200 && (await storage.getSetting("congrats_push_text")) === "Hi {name}" && (await storage.getSetting("congrats_push_cap")) === "3" && (await storage.getSetting("congrats_push_mode")) === null);
  await storage.setSetting("congrats_push_mode", "test", 4);
  check("legacy push \"test\" in Postgres reads as Off", (await service.getAdminCongrats()).settings.pushMode === "off");
  await app.close();
  await storage.close();
  h.finish();
}

main().catch((error) => {
  process.stdout.write(`${error && error.stack}\n`);
  process.exit(1);
});
