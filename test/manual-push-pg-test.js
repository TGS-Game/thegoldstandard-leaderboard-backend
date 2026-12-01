// Manual pushes on the real Postgres storage: push_test_phones and push_sends
// (additive tables), the idempotency claim (new / duplicate / retry after a
// failure / stuck "sending"), today's count for pushes to everyone, and the
// history that also lists Top-10 pushes.
// Run: TEST_DATABASE_URL=postgres://user@localhost:5432/throwaway node test/manual-push-pg-test.js

const { PostgresStorage } = require("../src/storage/postgres");
const h = require("./helpers");

const url = h.requireTestDatabase();
const check = h.check;
console.warn = () => {};

const SUB = "11111111-1111-4111-8111-111111111111";

async function main() {
  await h.dropTables([...h.ALL_TABLES, "upload_sessions", "onboarding_outbox", "alert_state", "congrats_queue", "app_settings", "push_test_phones", "push_sends"]);
  const storage = new PostgresStorage(url, { ssl: false });
  await storage.initialize();
  await storage.initialize(); // twice: CREATE ... IF NOT EXISTS

  console.log("\n=== test phones ===");
  const added = await storage.addTestPhone({ subscriptionId: SUB, name: "Phone", platform: "iPhone", lastSeen: 1000, subscribed: true, source: "manual", at: 2000 });
  check("add: row with fields", added && added.id > 0 && added.subscriptionId === SUB && added.platform === "iPhone" && added.lastSeen === 1000 && added.subscribed === true && added.checkedAt === 2000, JSON.stringify(added));
  check("same subscription again: null", (await storage.addTestPhone({ subscriptionId: SUB, name: "X", platform: "Other", lastSeen: null, subscribed: null, source: "manual", at: 2001 })) === null);
  const renamed = await storage.renameTestPhone(added.id, "Renamed", 2100);
  check("rename", renamed.name === "Renamed" && renamed.updatedAt === 2100);
  check("rename unknown: null", (await storage.renameTestPhone(99999, "X", 1)) === null);
  await storage.updateTestPhoneStatus(added.id, { platform: "Android", lastSeen: null, subscribed: false, checkedAt: 2200 });
  const got = await storage.getTestPhone(added.id);
  check("status update", got.platform === "Android" && got.lastSeen === null && got.subscribed === false && got.checkedAt === 2200);
  check("list", (await storage.listTestPhones()).length === 1);
  check("delete: true then false", (await storage.deleteTestPhone(added.id)) === true && (await storage.deleteTestPhone(added.id)) === false);

  console.log("\n=== send claims ===");
  const base = { target: "all", source: "manual", expectedPhones: 95, pushDate: "2026-12-01" };
  const c1 = await storage.claimPushSend({ ...base, key: "support:push:1", at: 3000, staleBefore: 2700 });
  check("new key: claimed, sending", c1.claimed === true && c1.row.status === "sending" && c1.row.expectedPhones === 95);
  const c2 = await storage.claimPushSend({ ...base, key: "support:push:1", at: 3001, staleBefore: 2701 });
  check("same key while sending: not claimed", c2.claimed === false && c2.row.status === "sending");
  await storage.finishPushSend(c1.row.id, { status: "sent", recipients: 95, onesignalId: "os-1", problem: "", pushDate: "2026-12-01", at: 3005 });
  const c3 = await storage.claimPushSend({ ...base, key: "support:push:1", at: 3010, staleBefore: 2710 });
  check("after sent: not claimed, row says sent with recipients and id", c3.claimed === false && c3.row.status === "sent" && c3.row.recipients === 95 && c3.row.onesignalId === "os-1");
  const late = await storage.claimPushSend({ ...base, key: "support:push:1", at: 9000, staleBefore: 8700 });
  check("sent rows are never re-claimed, however late", late.claimed === false);

  const f1 = await storage.claimPushSend({ ...base, key: "support:push:2", at: 3100, staleBefore: 2800 });
  await storage.finishPushSend(f1.row.id, { status: "failed", recipients: null, onesignalId: "", problem: "OneSignal HTTP 400", pushDate: "2026-12-01", at: 3101 });
  const f2 = await storage.claimPushSend({ ...base, key: "support:push:2", at: 3200, staleBefore: 2900 });
  check("failed: may be claimed again (same row)", f2.claimed === true && f2.row.id === f1.row.id && f2.row.problem === "");
  const otherTarget = await storage.claimPushSend({ ...base, target: "test", key: "support:push:2", at: 3300, staleBefore: 3000 });
  check("other target on that key: not claimed", otherTarget.claimed === false && otherTarget.row.target === "all");
  const stuckOk = await storage.claimPushSend({ ...base, key: "support:push:2", at: 3600, staleBefore: 3300 });
  check("stuck in sending longer than the window: claimable", stuckOk.claimed === true);

  const both = await Promise.all([
    storage.claimPushSend({ ...base, key: "support:push:3", at: 4000, staleBefore: 3700 }),
    storage.claimPushSend({ ...base, key: "support:push:3", at: 4000, staleBefore: 3700 })
  ]);
  check("two claims at once: exactly one wins", both.filter((x) => x.claimed).length === 1);

  const t1 = await storage.claimPushSend({ ...base, target: "test", key: "support:push:4:test:1", at: 4100, staleBefore: 3800 });
  await storage.finishPushSend(t1.row.id, { status: "sent", recipients: 1, onesignalId: "os-4", problem: "", pushDate: "2026-12-01", at: 4101 });
  check("today's count for everyone: sent 'all' rows only (no test, no failed)", (await storage.countPushSends("2026-12-01", "all")) === 1 && (await storage.countPushSends("2026-12-02", "all")) === 0);

  console.log("\n=== history ===");
  await storage.enqueueCongrats({ entryId: "e1", publicKey: "k", userGuid: "g", createdAt: 5000, dueAt: 5000 });
  const claimed = await storage.claimDueCongrats(5000, 10, 120);
  await storage.finishCongrats(claimed[0].id, {
    status: "done", reason: "", name: "Ann", scoreText: "2.25g", position: "1st", country: "GB",
    bellResult: "sent", pushResult: "sent", pushDate: "2026-12-01", processedAt: 5005
  });
  await storage.recordCongratsTest({ entryId: "test-x", createdAt: 5010, name: "Test Player", scoreText: "2.25g", position: "3rd", country: "United Kingdom", bellResult: "", pushResult: "test", pushDate: "2026-12-01" });
  await storage.enqueueCongrats({ entryId: "e2", publicKey: "k", userGuid: "g2", createdAt: 5020, dueAt: 5020 });
  const c = await storage.claimDueCongrats(5020, 10, 120);
  await storage.finishCongrats(c[0].id, { status: "done", reason: "", name: "Bo", scoreText: "1g", position: "2nd", country: "GB", bellResult: "sent", pushResult: "off", pushDate: "2026-12-01", processedAt: 5021 });
  const history = await storage.listPushHistory(50);
  check("history: newest first, Top-10 test + real, manual rows, push-off rows left out",
    history.length === 6 && history[0].source === "top10" && history[0].target === "test" && history[0].status === "test" &&
    history[1].source === "top10" && history[1].target === "all" && history[1].recipients === null &&
    history.slice(2).every((row) => row.source === "manual"), JSON.stringify(history));
  check("history rows: no names", history.every((row) => Object.keys(row).sort().join(",") === "at,recipients,source,status,target"));
  check("history limit", (await storage.listPushHistory(2)).length === 2);

  await storage.close();
  h.finish();
}

main().catch((error) => {
  process.stdout.write(`${error && error.stack}\n`);
  process.exit(1);
});
