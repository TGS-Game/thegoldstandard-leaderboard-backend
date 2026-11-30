// Sends ONE test message through the app's system-alert path (the same
// Alerter and webhook choice the app uses), to check the Slack channel split.
// Prints only "sent" or "failed: <status>"; never the webhook URL.
// Run with the service's variables injected, e.g.: railway run node scripts/slack-channel-send.js

const config = require("../src/config");
const { Alerter } = require("../src/alerts");

async function main() {
  if (!config.slackWebhookUrl && !config.slackSystemWebhookUrl) {
    console.log("failed: no Slack webhook set");
    process.exit(1);
  }
  const alerter = new Alerter({
    webhookUrl: config.slackWebhookUrl,
    systemWebhookUrl: config.slackSystemWebhookUrl
  });
  let status = "error";
  const originalError = console.error;
  console.error = (line) => {
    const match = /HTTP (\d+)/.exec(String(line));
    status = match ? match[1] : "network error";
  };
  const ok = await alerter.immediate(
    "slack_channel_test",
    "TEST from leaderboard: system alerts now go to #system-alerts. No action needed.",
    { channel: "system" }
  );
  console.error = originalError;
  console.log(ok ? "sent" : `failed: ${status}`);
  process.exit(ok ? 0 : 1);
}

main().catch((error) => {
  console.log(`failed: ${error && error.name}`);
  process.exit(1);
});
