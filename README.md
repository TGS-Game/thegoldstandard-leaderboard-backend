# Self-Hosted Leaderboard Backend

This service is a drop-in backend replacement for the Unity `Leaderboard Creator` package already used by this project.

It exposes the routes your current Unity code expects:

- `GET /`
- `GET /authorize`
- `GET /get`
- `POST /entry/upload`
- `POST /entry/update-username` (admin-only, see below)
- `POST /entry/delete` (admin-only, see below)
- `GET /entry/get`
- `GET /entry/count`

It now also supports first-launch player profile capture:

- `POST /player-profile`

It also exposes an admin panel and admin API for managing entries yourself.

## Why this works

Your Unity gameplay/UI scripts do not need leaderboard logic changes. The only Unity-side change in this project is that the imported package now reads the backend base URL from `LeaderboardCreatorConfig` instead of a hardcoded vendor domain.

## Storage

- Default local storage: SQLite file
- Production-ready option: Postgres via `DATABASE_URL`
- Additional player onboarding storage: `player_profiles` table in the same database
- Audit trail: `entry_history` table in the same database (created automatically
  on start; one row per entry change, see "Entry History")
- Observe mode: `issued_guids`, `security_observations` and `traffic_hourly`
  tables in the same database (created automatically, see "Observe Mode")

If `DATABASE_URL` is set, the service uses Postgres. Otherwise it uses SQLite.

## Quick Start

1. Copy `.env.example` to `.env`.
2. Run `npm install`.
3. Run `npm start`.
4. Set the Unity leaderboard package server URL to your backend URL.

Local default:

```bash
http://localhost:8787
```

## Environment Variables

- `PORT`: HTTP port. Default `8787`.
- `CORS_ORIGIN`: Allowed CORS origin. Default `*`.
- `DATABASE_URL`: Postgres connection string. If blank, SQLite is used.
- `SQLITE_PATH`: SQLite database path when Postgres is not used.
- `ALLOWED_PUBLIC_KEYS`: Optional comma-separated whitelist of leaderboard public keys.
- `ADMIN_TOKEN`: Enables the admin panel/API via Bearer / `X-Admin-Token` header auth.
- `ADMIN_PASSWORD`: Enables password session login for `/admin`.
- `SESSION_SECRET`: Secret used to sign the admin session cookie. Required for session login and SSO.
- `SESSION_TTL_SECONDS`: Session lifetime. Default `43200` (12h).
- `DIRECT_ADMIN_LOGIN`: Optional. Default on; `off` (or `false`/`0`/`no`) switches
  off the password login so the hub's `/sso` is the only way in for a person.
- `LEADERBOARD_SSO_SECRET`: Shared secret for hub single sign-on (HS256 JWT).
- `LEADERBOARD_SSO_AUDIENCE`: Expected JWT `aud`. Default `leaderboard`.
- `HUB_ORIGIN`: Origin allowed to embed `/admin` in an iframe (CSP `frame-ancestors`).
- `GUID_MASK_SECRET`: Optional. Key used to mask other players' GUIDs in `GET /get`.
  If blank, a key derived from `SESSION_SECRET` is used; if that is blank too, a
  random per-process key (masks then change on every restart).
- `MAX_USERNAME_LENGTH`: Default `127`.
- `MAX_EXTRA_LENGTH`: Default `100`.
- `SECURITY_OBSERVE`: Optional. Default on; `off` stops all observe-mode writes.
- `OBSERVE_EXPECTED_PUBLIC_KEYS`: Optional comma-separated keys treated as
  expected. Default: the shipped game's key. Other keys are recorded, not blocked.
- `OBSERVE_MAX_SCORE`: Default `100000000`. `OBSERVE_MAX_USERNAME_LENGTH`: Default `60`.
- `OBSERVE_RATE_AUTHORIZE` (`30/600`), `OBSERVE_RATE_UPLOAD` (`20/600`),
  `OBSERVE_RATE_UPLOAD_GUID` (`5/600`), `OBSERVE_RATE_PROFILE` (`10/3600`):
  proposed limits as `<requests>/<window seconds>`. Recorded, never enforced.
- `OBSERVE_MAX_ROWS_PER_HOUR`: Default `500` observation rows per reason per hour.
- `OBSERVE_MAX_ISSUED_PER_HOUR`: Default `2000` issued GUID rows per hour.
- `NOTIFICATIONS_EVENT_SECRET`: Optional. Bearer secret for the support site's
  notifications endpoint (same value as on the support site). Unset: nothing is
  sent to the bell and the startup log says `notifications: off (no secret)`.
- `SUPPORT_NOTIFY_URL`: Optional. Default
  `https://support.thegoldstandard.com/api/notifications/events`.
- `CONGRATS_DELAY_MINUTES`: Default `10`. Minutes between an approval and the
  top-10 re-check + send.
- `PUSH_DAILY_CAP`: Default `2`. Default daily push limit (real app pushes per
  Europe/London day) until a limit is saved through the settings API.
- `LEADERBOARD_CONGRATS_TOKEN`: Optional. Server-to-server Bearer token for the
  support site's Notifications admin (same value there). It opens only the three
  congratulations routes and the `/admin/api/push/*` routes below, nothing else. Unset: that door is closed.
- `GAME_LINK_URL`: Optional. The `{link}` merge tag. Default
  `https://support.thegoldstandard.com/auvesta/switchmax-game.html`.
- `ONESIGNAL_APP_ID`, `ONESIGNAL_API_KEY`: Optional. The SwitchMax app's OneSignal
  app id and App API key. Either unset: no app pushes (one log line).
- `PUSH_SEGMENT` (default `Subscribed Users`), `PUSH_TEST_SEGMENT` (default
  `Test Users`): OneSignal segment names for real pushes and the "Test push".

## Rate Limits

Enforced, in memory (one replica), per client IP and globally, on
`GET /authorize`, `POST /entry/upload`, `POST /player-profile` and
`POST /admin/login`. Over a limit the answer is `429 Too many requests.` with
`Retry-After`; one `[rate-limit]` log line is printed per window, not per
request. Defaults are about 20x real player traffic; see `.env.example`.
`RATE_LIMITS=off` switches them all off.

The client IP is `req.ip`. On Railway `trust proxy` defaults to 1 hop, so it is
the last `X-Forwarded-For` entry (the one Railway's edge appends); a client
cannot fake it by sending its own header. Override with `TRUST_PROXY`.

## Upload Sessions

`GET /authorize` hands out a GUID; it is recorded in the `upload_sessions` table
(Postgres only) and works as the upload's session token. `POST /entry/upload`
is checked against it:

- the GUID must have come from `/authorize` (`unknown`),
- it is single use (`used`),
- at least `UPLOAD_MIN_PLAY_SECONDS` must have passed since it was issued
  (`too_fast`), and at most `UPLOAD_SESSION_TTL_SECONDS` (`expired`),
- with `MAX_SCORE_PER_SECOND` set, the score may be at most that many points per
  second since it was issued (`implausible_score`).

Scores above `MAX_SCORE` (default 2147483647, the INTEGER limit) or below the
INTEGER minimum are always refused with `400 score is out of range.`

`UPLOAD_SESSION_MODE`:

- `log` (default): nothing is refused; each upload that *would* be refused prints
  one `[upload-session] would refuse ... reason=...` line (masked guidRef only).
- `enforce`: those uploads get `403 Upload refused.` A refused upload does not use
  up the GUID. If the GUID cannot be recorded or checked, `/authorize` and the
  upload answer `503` (fail closed).
- `off`: no recording, no checks.

The shipped game fetches the next GUID right after each upload, so a GUID is
used once but can be days old. Before `enforce`, read a week of `log` lines;
with the current game keep the TTL long (default 30 days) and the minimum play
time at 0-2 s. For short TTLs the game must (1) call `GET /authorize` when a run
starts and upload with that GUID, and (2) call `GET /authorize` again after any
failed upload, so a refused GUID is never kept.

## Top-10 Congratulations (support site bell + app push)

Game uploads never send anything. When an admin **approves** an entry (Extra
changes from anything else to `yes`, in `POST /admin/api/entries` or
`PUT /admin/api/entries/:publicKey/:userGuid`, including a new entry saved with
`yes`) on the game's board (`OBSERVE_EXPECTED_PUBLIC_KEYS`, default the shipped
game's key), one row is queued in `congrats_queue` (one per entry id), due after
`CONGRATS_DELAY_MINUTES` (10). A worker (every 30 s) then re-reads the entry and
sends nothing (row `cancelled`, with the reason) if it was deleted, is no longer
approved, is not in the top 10, or the same player already held that place or a
better one:

- Rank = place among the approved (`yes`) entries, in the game's order (score,
  then earlier update, then id).
- Same player = same display name (the part of the username before the first
  `-`, case and spaces ignored). Their best place among their other approved
  entries (ranked without this one) must be worse than this entry's place.

Values: name = display name; score = the username's last part plus `g`
(`2.25g`; else score / 100); country = the middle part; position = `1st`..`10th`.

**Bell**: one `high_score_approved` event to the support site, every time the
re-check passes (`SUPPORT_NOTIFY_URL`, `Authorization: Bearer
NOTIFICATIONS_EVENT_SECRET`):

```json
{ "type": "high_score_approved",
  "idempotency_key": "leaderboard:top10:<first 8 of publicKey>:<entry id>",
  "data": { "name": "Test Player", "player_name": "Test Player", "score": "2.25g",
            "position": "3rd", "country": "United Kingdom", "entry_id": "<entry id>",
            "link": "https://support.thegoldstandard.com/auvesta/switchmax-game.html" } }
```

The support site owns the bell: its Notifications admin has the On/Off switch
and the title/text template (filled from these values). When its switch is Off
it answers `{"status":"skipped_off"}`: that is normal (recorded as
"automation off"), never an alert. Real approvals never carry `test_only`; bell
tests are done on the support site. 5 s timeout, up to 3 tries on network
errors and 5xx, no retry on 4xx.

**App push** (OneSignal): `POST https://api.onesignal.com/notifications?c=push`,
`Authorization: Key ONESIGNAL_API_KEY`, body `app_id`, `contents.en` (the push
message, merged), `headings.en` "SwitchMax leaderboard", `included_segments`
(`PUSH_SEGMENT`; "Test push" uses `PUSH_TEST_SEGMENT`) and a stable UUID
`idempotency_key` per entry. 10 s timeout, up to 3 tries on network errors, 5xx
and 429 (`Retry-After` respected). Push switch On/Off (default Off; an old
stored "test" counts as Off). At most the daily limit (0-20; default
`PUSH_DAILY_CAP`, 2) real pushes per Europe/London day; after that no push
("capped"). Test pushes do not count.

**Merge tags** in the push message (max 200 characters): `{name}` `{country}`
`{score}` `{position}` `{link}` (`GAME_LINK_URL`, default the game page on the
support site). Saving a text with any other `{tag}` is refused (400). Merged
texts are cut at 300 characters.

**Settings API**, used server-to-server by the support site's Notifications
admin with `Authorization: Bearer LEADERBOARD_CONGRATS_TOKEN` (constant-time
check; 60 calls a minute; wrong tokens limited per IP; the token works on these
three routes only). An admin session or `ADMIN_TOKEN` works here too. POSTs
must be JSON; errors answer `{ "error": "..." }`.

- `GET /admin/api/congrats`: `{ settings: { pushMode, pushText },
  defaultPushText, mergeTags: [{ tag, meaning, example }], maxTextLength,
  delayMinutes, push: { configured, segment, testSegment, sentToday, dailyCap,
  defaultCap, lastSent: { at, position } | null, lastTest: { at, result } | null },
  recent: [{ at, isTest, status, reason, position, bell, push }] }` (last 20; no
  player names or entry ids).
- `POST /admin/api/congrats/settings` `{ pushMode?, pushText?, pushCap? }`:
  the same state; 400 on bad input (nothing saved).
- `POST /admin/api/congrats/test-push` `{}`: `{ result, text }` (sample values,
  saved text, `PUSH_TEST_SEGMENT` only, whatever the switch and limit say); 429
  within 20 s of the last one.

**Manual / scheduled app pushes** (`src/manual-push.js`), same Bearer token,
limit and JSON errors. Manual pushes never count toward the Top-10 daily limit.

- `GET /admin/api/push/summary`: `{ linked, audience: { segment, phones, counted_at,
  method }, sent_all_today, congrats_cap: { used, cap } }`. `phones` = OneSignal
  `GET /apps/{app_id}` `messageable_players` (cached 5 min) when `PUSH_SEGMENT` is
  a whole-app segment ("Total Subscriptions" / "Subscribed Users"), else `null`
  (OneSignal has no segment-size API). `sent_all_today`: pushes to everyone this
  Europe/London day (no test sends, no Top-10 pushes).
- `GET /admin/api/push/test-phones`: `{ phones: [{ id, subscription_id, name,
  platform, last_seen, subscribed, source }], auto_import: "unsupported", how_to }`.
  OneSignal cannot list test subscriptions or segment members, so phones are added
  by subscription ID; platform and last seen are re-read (read-only) every 10 min.
- `POST /admin/api/push/test-phones` `{ subscription_id, name }`: checked with
  OneSignal (read-only GETs) -> `{ phone }`; 400 unknown ID, 409 already listed.
- `POST /admin/api/push/test-phones/:id` `{ name }`: rename -> `{ phone }`.
- `DELETE /admin/api/push/test-phones/:id`: removes it from this list only.
- `POST /admin/api/push/send` `{ idempotency_key, title?, text, target: "test" |
  "all", test_phone_ids?, expected_phones?, source?: "manual" | "scheduled" }` ->
  `{ status: "sent" | "duplicate", recipients, onesignal_id }`. `"test"` sends with
  `include_subscription_ids` of ONLY the given phones (missing, empty or unknown
  ids: 400; never a segment). `"all"` uses `PUSH_SEGMENT`. The same key never
  sends twice (409 while it is being sent or if reused for another target); a
  failed send (502) may be tried again with the same key (same OneSignal
  `idempotency_key`). 503 when OneSignal is not set up.
- `GET /admin/api/push/history?limit=50`: `{ rows: [{ at, target, recipients,
  status, source: "manual" | "scheduled" | "top10" }] }` (counts only, no names).

There is no settings page here: `GET /admin/congrats` redirects to `/admin`, and
`/sso` only sends the browser to `/admin`.

**Slack** (#depot-alerts, `SLACK_WEBHOOK_URL`): one line per congratulations
that actually went out (bell shown or push sent): "Leaderboard: congratulations
sent for <name>, <score>, now <position> (bell: on|off, push: sent|off|...)".
When the daily limit stopped the push, instead one line "Top-10 push skipped for
<name> (<position>): today's limit of <N> app pushes is used up. ..." (with what
happened to the bell). Nothing is posted when the support site's bell switch is
Off and the push is Off. Test pushes post a "TEST: ..." line. A bell or push
that failed goes to #system-alerts (one alert per problem, then one "fixed").

Postgres only: on SQLite the feature is off and the API answers 404.

## Health Check

- `GET /health`: no auth. Returns `200 {"status":"ok"}` when the data store
  responds, or `503 {"status":"degraded"}` if it does not.

## Admin Authentication

The admin panel and API accept **either** of these, in parallel:

- A signed session cookie, obtained by logging in at `GET /admin/login` with
  `ADMIN_PASSWORD`, or via hub SSO at `GET /sso`.
- The `ADMIN_TOKEN` via `Authorization: Bearer <token>` or `X-Admin-Token`
  (unchanged; used by programmatic callers).

The session cookie is `HttpOnly; Secure; SameSite=None; Partitioned` so the panel
works embedded in the hub iframe (including mobile). `GET /admin/login` is the
only open admin route; everything else under `/admin` requires auth.

Setting `DIRECT_ADMIN_LOGIN=off` switches the password login off: `GET` and
`POST /admin/login` answer `403` with a "sign in through the admin hub" page (the
POST never reads the password), and only sessions created by `/sso` are accepted.
Password sessions, and any session issued before this switch existed, stop
working until the admin signs in again through the hub. `ADMIN_TOKEN` header
auth, `/sso`, `/health` and the game endpoints are unaffected.

### Hub single sign-on (`GET /sso`)

Verifies a short-lived JWT minted by the hub:

- `alg`: `HS256`, signed with `LEADERBOARD_SSO_SECRET`
- `aud`: `leaderboard`
- `exp`: short-lived (~60s)
- `jti`: unique, one-time-use (replays are rejected)

On success the service sets the session cookie and `302`s to `/admin` (an
optional `next` may only be `/admin`, or the old `/admin/congrats`, which also
lands on `/admin`; anything else is a `400`). Any
failure returns `401`. The token is never logged. Admin pages
(`/admin`, `/admin/login`, `/sso`) send `Content-Security-Policy: frame-ancestors
<HUB_ORIGIN>`; game-facing endpoints are never framed or gated.

## Railway Deployment

Recommended production setup:

1. Create a new Railway project.
2. Add a Postgres service.
3. Add a service from this `leaderboard-backend` folder.
4. Set `DATABASE_URL` from Railway Postgres.
5. Set `ADMIN_TOKEN` to a long random secret.
6. Set `CORS_ORIGIN` to your expected origin if you want to restrict it.
7. Deploy.

Then set the Unity package server URL to your Railway domain, for example:

```text
https://your-service.up.railway.app
```

## Unity Setup

In this project, update `Assets/Imported Assets/LeaderboardCreator/Resources/LeaderboardCreatorConfig.asset` and set:

- `serverUrl`: your backend base URL

Example:

```text
https://leaderboard.yourdomain.com
```

No leaderboard scene/gameplay script changes are required.

## Admin Panel

If `ADMIN_TOKEN` is set, the backend exposes:

- `GET /admin` for the built-in management page
- `GET /admin/api/public-keys`
- `GET /admin/api/entries?publicKey=...`
- `GET /admin/api/player-profiles`
- `POST /admin/api/entries`
- `PUT /admin/api/entries/:publicKey/:userGuid`
- `DELETE /admin/api/entries/:publicKey/:userGuid`
- `GET /admin/api/entry-history?publicKey=...&userGuid=...&limit=...`
- `GET /admin/api/observations?reason=...&route=...&since=...&limit=...`
- `GET /admin/api/observation-summary?since=...`

Authenticate with either:

- `Authorization: Bearer <ADMIN_TOKEN>`
- `X-Admin-Token: <ADMIN_TOKEN>`

The built-in admin page prompts for the token and lets you load public keys, inspect entries, edit rows, create rows, and delete rows.

## Step-By-Step Railway Deployment

1. Create a Railway account and a new empty project.
2. Inside Railway, add a `Postgres` service.
3. From this folder, commit or upload the contents of [leaderboard-backend](/d:/Projects/Switch Max The Game Mobile/leaderboard-backend).
4. Add a new Railway service from that repo or folder.
5. In the backend service variables, set:
   - `DATABASE_URL`: use the value from the Railway Postgres service.
   - `ADMIN_TOKEN`: generate a long secret, at least 32 random characters.
   - `CORS_ORIGIN`: set `*` or restrict it to your site if needed.
   - `ALLOWED_PUBLIC_KEYS`: optional, but recommended once you know your production key.
6. Deploy the service.
7. Open the service domain that Railway gives you and verify:
   - `/` returns `OK`
   - `/authorize` returns a GUID string
   - `/admin` loads the admin page
8. In Unity, open [LeaderboardCreatorConfig.asset](/d:/Projects/Switch Max The Game Mobile/Assets/Imported%20Assets/LeaderboardCreator/Resources/LeaderboardCreatorConfig.asset) and set `serverUrl` to your Railway domain.
9. Build and test leaderboard submission from the game.
10. Open `/admin`, enter your `ADMIN_TOKEN`, choose the leaderboard public key, and manage entries there.

## API Notes

- `GET /authorize` returns a plain text GUID.
- `GET /get` returns a JSON array of entries. The real `UserGuid` is returned only
  on the row whose GUID equals the caller's `userGuid` query parameter; every
  other row carries a stable opaque 32-character token in `UserGuid` instead.
- `GET /entry/get` returns a JSON object for one entry (the caller's own, looked
  up by the `userGuid` they supply).
- `POST /entry/update-username` and `POST /entry/delete` are admin-only: they
  need the admin token (`Authorization: Bearer <ADMIN_TOKEN>` or
  `X-Admin-Token`; the session cookie is deliberately not accepted here).
  Anything else gets `403 Forbidden.` and nothing is changed. If `ADMIN_TOKEN`
  is not set they deny everyone.
- `GET /entry/count` returns a plain text integer.
- Write routes return HTTP `200` on success. The body is not significant to the Unity package.
- `POST /player-profile` accepts `name`, `email`, `country`, `consentAccepted`, and optional `userGuid`.
  A new email creates a profile. An email that already has one is only
  overwritten when the request carries that profile's stored `userGuid`;
  otherwise only a consent withdrawal is applied and nothing else changes (no
  onboarding call either). The answer is always `200 {"ok":true}`.

## Onboarding Outbox (Pipedrive)

A **new** player profile is written to `onboarding_outbox` (Postgres) in the same
request, and a background worker sends it to onboarding-bridge
(`ONBOARD_URL`, header `x-shared-secret`, same JSON body as before plus a stable
`Idempotency-Key` header per sign-up).

- A 2xx answer means the lead is safe: the row becomes `sent` and its personal
  data is cleared (the profile itself stays in `player_profiles`).
- Anything else (4xx, 5xx, 429, timeout) keeps the row and retries it after
  1, 2, 5, 10, 30, 60, then every 120 minutes, for `ONBOARD_RETRY_HOURS`
  (default 24). After that it is `failed` and stays until retried by hand.
- One row per email: a player goes to Pipedrive at most once.
- Without `ONBOARD_SHARED_SECRET` the rows are kept and nothing is sent.
- SQLite (local dev) has no outbox: the old direct call without retry is used.

Daily cap: at most `ONBOARD_DAILY_CAP` (default 100; real use is about 5) new
sign-ups per UTC day are sent. Beyond that, rows are `held`: kept, not sent. Once
some have been held for 5 minutes, one Slack message says "Leaderboard blocked N
Pipedrive sign-ups today — possible abuse", and one "fixed" message follows when
none are held any more.

Admin (session or token): `GET /admin/api/onboarding-outbox` gives counts per
status; `POST /admin/api/onboarding-outbox/retry` with JSON `{}` (or
`{"status":"held"}`) puts every `failed` (or `held`) row back in the queue with
a fresh retry window; `POST /admin/api/onboarding-outbox/discard` with
`{"status":"held"}` drops held rows (spam) without sending them.

Slack has two channels. Team alerts (a person must deal with sign-ups: the
daily cap above, and a failed outbox write) go to `SLACK_WEBHOOK_URL`
(#depot-alerts). System alerts go to `SLACK_SYSTEM_WEBHOOK_URL` (#system-alerts);
if that is not set they go to `SLACK_WEBHOOK_URL` and one warning is logged.
System alert: one message once any sign-up has
waited more than `ONBOARD_ALERT_AFTER_MINUTES` (30), at most one reminder per
24 h while it lasts, and one "fixed" message when the queue has drained. Alert
state is in the `alert_state` table, so a restart neither repeats nor loses it.
If the outbox write itself fails, the old direct call is tried once and an
alert goes out straight away (at most one an hour).

## Entry History

Every entry change (game upload insert/overwrite, rename, delete, admin
create/edit/delete) appends a row to `entry_history` holding the row as it was
before and after, plus the caller's IP string and user agent, so unwanted
changes can be reviewed and put back by hand. Read it with
`GET /admin/api/entry-history` (admin auth; newest first; optional `publicKey`
and `userGuid` filters; `limit` default `100`, max `500`). History is
best-effort: a failed history write is logged and never fails the request.

## Observe Mode

Log-only security telemetry for the game-facing routes. It never rejects,
delays or changes a request: everything runs after the response has been sent,
and a failed or slow write is dropped. `SECURITY_OBSERVE=off` turns it off.

- `issued_guids`: every GUID handed out by `GET /authorize` (kept 90 days).
- `security_observations`: one row per finding, also printed as an
  `[observe]` log line. Reasons: `unexpected_public_key`, `guid_not_issued`,
  `guid_shape`, `score_out_of_bounds`, `username_shape`, `username_too_long`,
  `extra_unexpected`, `profile_fields`, `would_rate_limit` (one per client per
  window) and `observations_suppressed` (the hourly cap for a reason was hit).
  Rows never hold a full GUID or public key: `guid_ref` is the same masked
  token `GET /get` returns, `key_prefix` is the first 8 characters.
- `traffic_hourly`: hourly counts of what clients send (content type, origin,
  Unity version, user agent family, `userGuid` presence, status, client address
  source), flushed every 5 minutes and on shutdown.

Read them with `GET /admin/api/observations` (admin auth; newest first;
optional `reason`, `route`, `since` filters; `limit` default `100`, max `1000`)
and `GET /admin/api/observation-summary` (default period: the last 7 days;
`since` is unix seconds or an ISO date; add `hourly=1` for the raw hourly rows).

## Public Key Behavior

This backend accepts any `publicKey` by default, which keeps it compatible with your existing Unity configuration. If you want to lock it down, set `ALLOWED_PUBLIC_KEYS`.
