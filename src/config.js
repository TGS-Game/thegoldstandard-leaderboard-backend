const path = require("path");
const dotenv = require("dotenv");
const { resolveRateLimits, resolveTrustProxy } = require("./rate-limit");

dotenv.config();

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseCsv(value) {
  if (!value) {
    return [];
  }

  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseNonNegativeInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

// One of `allowed` (case-insensitive), else the fallback with a warning.
function parseMode(value, allowed, fallback) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!text) {
    return fallback;
  }
  if (allowed.includes(text)) {
    return text;
  }
  console.warn(`Ignoring unknown value ${JSON.stringify(value)} (allowed: ${allowed.join(", ")}); using "${fallback}".`);
  return fallback;
}

function parseOptionalPositiveInt(value) {
  return parsePositiveInt(value, undefined);
}

// Anything except an explicit "off" (or 0/false/no) leaves the switch on.
function parseSwitch(value) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return !["off", "0", "false", "no"].includes(text);
}

const sqlitePath = process.env.SQLITE_PATH
  ? path.resolve(process.cwd(), process.env.SQLITE_PATH)
  : path.resolve(process.cwd(), "data", "leaderboard.sqlite");

module.exports = {
  port: parsePositiveInt(process.env.PORT, 8787),
  corsOrigin: process.env.CORS_ORIGIN || "*",
  // Express `trust proxy`: 1 hop on Railway unless TRUST_PROXY says otherwise.
  trustProxy: resolveTrustProxy(process.env),
  // Enforced per-IP and global limits on /authorize, /entry/upload,
  // /player-profile and POST /admin/login. RATE_LIMITS=off switches them off.
  rateLimits: resolveRateLimits(process.env),
  databaseUrl: process.env.DATABASE_URL || "",
  // Postgres pool limits: how long to wait for a connection, and the longest
  // a single statement may run, in ms. A Postgres blip then fails a request
  // quickly (and /health answers 503) instead of hanging.
  postgres: {
    connectTimeoutMs: parsePositiveInt(process.env.PG_CONNECT_TIMEOUT_MS, 5000),
    statementTimeoutMs: parsePositiveInt(process.env.PG_STATEMENT_TIMEOUT_MS, 10000)
  },
  sqlitePath,
  allowedPublicKeys: parseCsv(process.env.ALLOWED_PUBLIC_KEYS),
  adminToken: process.env.ADMIN_TOKEN || "",
  // Session login for the admin panel (used by the embedded hub flow).
  adminPassword: process.env.ADMIN_PASSWORD || "",
  sessionSecret: process.env.SESSION_SECRET || "",
  // Signed-in session lifetime. 12 hours by default.
  sessionTtlSeconds: parsePositiveInt(process.env.SESSION_TTL_SECONDS, 43200),
  // DIRECT_ADMIN_LOGIN=off switches off the password login form, so the hub's
  // /sso is the only way in for a person. ADMIN_TOKEN header auth is unaffected.
  directAdminLogin: parseSwitch(process.env.DIRECT_ADMIN_LOGIN),
  // Hub single sign-on: short-lived HS256 JWT, aud "leaderboard".
  ssoSecret: process.env.LEADERBOARD_SSO_SECRET || "",
  ssoAudience: process.env.LEADERBOARD_SSO_AUDIENCE || "leaderboard",
  // Origin allowed to embed the admin panel in an iframe (CSP frame-ancestors).
  hubOrigin: process.env.HUB_ORIGIN || "",
  // Optional key for masking other players' GUIDs in GET /get. When blank the
  // service falls back to a key derived from SESSION_SECRET, then to a random
  // per-process value (see resolveGuidMaskKey in service.js).
  guidMaskSecret: process.env.GUID_MASK_SECRET || "",
  maxUsernameLength: parsePositiveInt(process.env.MAX_USERNAME_LENGTH, 127),
  maxExtraLength: parsePositiveInt(process.env.MAX_EXTRA_LENGTH, 100),
  // Highest score a game upload may store. The column is a 32-bit INTEGER,
  // so anything above 2147483647 is refused with a 400 either way.
  maxScore: parsePositiveInt(process.env.MAX_SCORE, 2147483647),
  // Checks on POST /entry/upload against the GUID /authorize handed out (the
  // GUID is the upload's session token). Mode: off | log (default: only logs
  // what it would refuse) | enforce (refuses with 403).
  uploadSession: {
    mode: parseMode(process.env.UPLOAD_SESSION_MODE, ["off", "log", "enforce"], "log"),
    // The shipped game fetches the next GUID right after each upload, so a
    // GUID can be days old by the time it is used. Keep this long until the
    // game fetches it when a run starts (see README "Upload sessions").
    ttlSeconds: parsePositiveInt(process.env.UPLOAD_SESSION_TTL_SECONDS, 30 * 24 * 60 * 60),
    minPlaySeconds: parseNonNegativeInt(process.env.UPLOAD_MIN_PLAY_SECONDS, 0),
    // 0 = off. Score may be at most this x seconds since /authorize.
    maxScorePerSecond: parseNonNegativeInt(process.env.MAX_SCORE_PER_SECOND, 0)
  },
  // External onboarding bridge: player registrations are mirrored here.
  // Fire-and-forget — never blocks or fails game registration.
  onboardUrl:
    process.env.ONBOARD_URL ||
    "https://onboarding-bridge-production.up.railway.app/api/switchmax",
  onboardSharedSecret: process.env.ONBOARD_SHARED_SECRET || "",
  // How long to wait on the onboarding call before giving up (ms).
  onboardTimeoutMs: parsePositiveInt(process.env.ONBOARD_TIMEOUT_MS, 5000),
  // Outbox (Postgres): a sign-up the bridge did not accept with a 2xx is kept
  // and retried with backoff for this many hours.
  onboardRetryHours: parsePositiveInt(process.env.ONBOARD_RETRY_HOURS, 24),
  // At most this many new sign-ups a day (UTC) go to Pipedrive; the rest are
  // held (kept, not sent) and alerted on. 0 = no cap. Real use is ~5 a day.
  onboardDailyCap: parseNonNegativeInt(process.env.ONBOARD_DAILY_CAP, 100),
  // Slack alert once a sign-up has waited this long (minutes).
  onboardAlertAfterMinutes: parsePositiveInt(process.env.ONBOARD_ALERT_AFTER_MINUTES, 30),
  // Slack incoming webhook for #depot-alerts. Unset: alerts are only logged.
  slackWebhookUrl: process.env.SLACK_WEBHOOK_URL || "",
  // Slack incoming webhook for #system-alerts (failures). Unset: system alerts
  // go to SLACK_WEBHOOK_URL, with one warning in the log.
  slackSystemWebhookUrl: process.env.SLACK_SYSTEM_WEBHOOK_URL || "",
  // Support site notifications: the "high_score_approved" event of the top-10
  // congratulations (see src/notify-support.js, src/congrats.js). No secret =
  // nothing is sent to the bell.
  notifications: {
    eventSecret: process.env.NOTIFICATIONS_EVENT_SECRET || "",
    // Blank = https://support.thegoldstandard.com/api/notifications/events
    url: process.env.SUPPORT_NOTIFY_URL || ""
  },
  // Server-to-server token the support site's Notifications admin uses to read
  // and change the push settings and send a test push (Authorization: Bearer,
  // only on /admin/api/congrats, /settings and /test-push). Unset = that door
  // is closed (admin sessions still work there).
  congratsToken: (process.env.LEADERBOARD_CONGRATS_TOKEN || "").trim(),
  // Top-10 congratulations when an admin approves an entry (src/congrats.js).
  // The push switch, push text and daily push limit are set from the support
  // site's Notifications admin (stored in Postgres), not here. The bell's
  // switch and texts live on the support site.
  congrats: {
    // Minutes between the approval and the re-check + send.
    delayMinutes: parseNonNegativeInt(process.env.CONGRATS_DELAY_MINUTES, 10),
    // Default for the daily push limit (most real app pushes per
    // Europe/London day; the rest get the bell only). A limit saved from the
    // support site's Notifications admin (0-20) replaces it.
    pushDailyCap: parseNonNegativeInt(process.env.PUSH_DAILY_CAP, 2),
    // The game on the support site: the {link} merge tag.
    gameLinkUrl: (process.env.GAME_LINK_URL || "").trim() || "https://support.thegoldstandard.com/auvesta/switchmax-game.html",
    // OneSignal app. Either unset = no app pushes (logged once).
    oneSignalAppId: process.env.ONESIGNAL_APP_ID || "",
    oneSignalApiKey: process.env.ONESIGNAL_API_KEY || "",
    // OneSignal segment names. Blank = "Subscribed Users" / "Test Users".
    pushSegment: (process.env.PUSH_SEGMENT || "").trim(),
    pushTestSegment: (process.env.PUSH_TEST_SEGMENT || "").trim()
  },
  // Observe mode: log-only security telemetry, nothing is ever rejected. All
  // optional; blank values fall back to the defaults in observe.js.
  observe: {
    // SECURITY_OBSERVE=off is the kill switch for every observation write.
    enabled: parseSwitch(process.env.SECURITY_OBSERVE),
    expectedPublicKeys: parseCsv(process.env.OBSERVE_EXPECTED_PUBLIC_KEYS),
    maxScore: parseOptionalPositiveInt(process.env.OBSERVE_MAX_SCORE),
    maxUsernameLength: parseOptionalPositiveInt(process.env.OBSERVE_MAX_USERNAME_LENGTH),
    // Proposed rate limits as "<requests>/<window seconds>", e.g. 30/600.
    rateAuthorize: process.env.OBSERVE_RATE_AUTHORIZE || "",
    rateUpload: process.env.OBSERVE_RATE_UPLOAD || "",
    rateUploadGuid: process.env.OBSERVE_RATE_UPLOAD_GUID || "",
    rateProfile: process.env.OBSERVE_RATE_PROFILE || "",
    maxRowsPerHour: parseOptionalPositiveInt(process.env.OBSERVE_MAX_ROWS_PER_HOUR),
    maxIssuedPerHour: parseOptionalPositiveInt(process.env.OBSERVE_MAX_ISSUED_PER_HOUR)
  }
};
