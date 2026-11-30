// Slack channel split: team alerts go to SLACK_WEBHOOK_URL (#depot-alerts),
// system alerts to SLACK_SYSTEM_WEBHOOK_URL (#system-alerts), falling back to
// SLACK_WEBHOOK_URL with one warning per process. Reminders and "fixed"
// follow their alert's channel. Mock Slack servers, in-memory state: no
// database needed.
// Run: node test/alerts-test.js

const { Alerter, FALLBACK_WARNING, resetFallbackWarningForTests, REMINDER_SECONDS } = require("../src/alerts");
const { OnboardingOutbox, BACKLOG_ALERT_KEY, CAP_ALERT_KEY } = require("../src/onboarding-outbox");
const h = require("./helpers");

const check = h.check;

const warnings = [];
console.warn = (...args) => warnings.push(args.join(" "));

async function main() {
  const team = await h.startMockServer();
  const system = await h.startMockServer();
  const teamUrl = `${team.url}/team`;
  const systemUrl = `${system.url}/system`;
  const texts = (mock) => mock.requests.map((r) => JSON.parse(r.body).text);
  let clock = 1000000;
  const now = () => clock;

  console.log("\n=== Both URLs set ===");
  {
    const alerter = new Alerter({ webhookUrl: teamUrl, systemWebhookUrl: systemUrl, now });
    await alerter.immediate("sys_now", "system immediate", { channel: "system" });
    check("immediate() 1/h throttle unchanged", (await alerter.immediate("sys_now", "again", { channel: "system" })) === false && system.requests.length === 1);
    check("system immediate() -> system URL", texts(system).includes("system immediate") && !texts(team).includes("system immediate"));
    await alerter.immediate("team_now", "team immediate");
    check("team immediate() (default) -> team URL", texts(team).includes("team immediate") && !texts(system).includes("team immediate"));

    const sysOpts = { channel: "system", minSeconds: 0, problem: () => "sys problem", fixed: "sys fixed" };
    await alerter.update("sys_key", true, sysOpts);
    clock += REMINDER_SECONDS;
    await alerter.update("sys_key", true, sysOpts);
    await alerter.update("sys_key", false, sysOpts);
    check("system update(): alert, reminder and fixed all on system URL",
      JSON.stringify(texts(system).slice(1)) === JSON.stringify(["sys problem", "Reminder, still not fixed: sys problem", "sys fixed"]),
      JSON.stringify(texts(system)));

    const teamOpts = { minSeconds: 0, problem: () => "team problem", fixed: "team fixed" };
    await alerter.update("team_key", true, teamOpts);
    clock += REMINDER_SECONDS;
    await alerter.update("team_key", true, teamOpts);
    await alerter.update("team_key", false, teamOpts);
    check("team update(): alert, reminder and fixed all on team URL",
      JSON.stringify(texts(team).slice(1)) === JSON.stringify(["team problem", "Reminder, still not fixed: team problem", "team fixed"]),
      JSON.stringify(texts(team)));
    check("no fallback warning when the system URL is set", warnings.length === 0, JSON.stringify(warnings));
  }

  console.log("\n=== Call sites: backlog = system, daily cap = team ===");
  {
    team.requests.length = 0;
    system.requests.length = 0;
    const alerter = new Alerter({ webhookUrl: teamUrl, systemWebhookUrl: systemUrl, now });
    const storage = {
      heldOnboarding: async () => ({ total: 2, today: 2 }),
      onboardingBacklog: async () => ({ waiting: 1, failed: 0, lastError: "HTTP 503" })
    };
    const outbox = new OnboardingOutbox({
      storage,
      alerter,
      config: { onboardUrl: "http://127.0.0.1:1/x", onboardSharedSecret: "s", onboardDailyCap: 1 }
    });
    await outbox.checkAlerts();
    clock += 5 * 60;
    await outbox.checkAlerts();
    check(`${BACKLOG_ALERT_KEY} -> system URL only`,
      texts(system).length === 1 && /waiting more than 30 minutes/.test(texts(system)[0]), JSON.stringify(texts(system)));
    check(`${CAP_ALERT_KEY} -> team URL only`,
      texts(team).length === 1 && /possible abuse/.test(texts(team)[0]), JSON.stringify(texts(team)));
    storage.heldOnboarding = async () => ({ total: 0, today: 0 });
    storage.onboardingBacklog = async () => ({ waiting: 0, failed: 0 });
    await outbox.checkAlerts();
    check("backlog 'fixed' -> system URL", texts(system).length === 2 && /fixed/i.test(texts(system)[1]), JSON.stringify(texts(system)));
    check("cap 'fixed' -> team URL", texts(team).length === 2 && /fixed/i.test(texts(team)[1]), JSON.stringify(texts(team)));
  }

  console.log("\n=== System URL unset: falls back to team URL, one warning ===");
  {
    team.requests.length = 0;
    system.requests.length = 0;
    resetFallbackWarningForTests();
    warnings.length = 0;
    const alerter = new Alerter({ webhookUrl: teamUrl, systemWebhookUrl: "", now });
    check("describe() says the system URL is not set", /SLACK_SYSTEM_WEBHOOK_URL not set/.test(alerter.describe()), alerter.describe());
    await alerter.immediate("a", "fallback one", { channel: "system" });
    await alerter.immediate("b", "fallback two", { channel: "system" });
    await alerter.update("c", true, { channel: "system", minSeconds: 0, problem: () => "fallback three", fixed: "x" });
    check("system alerts delivered to the team URL", JSON.stringify(texts(team)) === JSON.stringify(["fallback one", "fallback two", "fallback three"]), JSON.stringify(texts(team)));
    check("nothing went to the system mock", system.requests.length === 0);
    check("exactly one warning logged", warnings.length === 1 && warnings[0].includes(FALLBACK_WARNING), JSON.stringify(warnings));
    check("warning never contains the URL", !warnings.some((w) => w.includes(team.url)));
    const second = new Alerter({ webhookUrl: teamUrl, now });
    await second.immediate("d", "fallback four", { channel: "system" });
    check("still one warning per process (second Alerter)", warnings.length === 1, JSON.stringify(warnings));
    await alerter.immediate("e", "team one");
    check("team alerts unaffected", texts(team).includes("team one"));
  }

  await team.close();
  await system.close();
  await h.sleep(100); // let the closed keep-alive sockets settle before exit (Windows)
  h.finish();
}

main().catch((error) => {
  process.stdout.write(`${error && error.stack}\n`);
  process.exit(1);
});
