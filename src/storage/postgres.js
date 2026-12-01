const { Pool } = require("pg");

// Defaults so a Postgres blip fails fast instead of hanging requests.
const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 10000;
const POOL_ERROR_LOG_INTERVAL_MS = 60000;

class PostgresStorage {
  constructor(connectionString, options = {}) {
    const connectTimeoutMs = options.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS;
    const statementTimeoutMs = options.statementTimeoutMs || DEFAULT_STATEMENT_TIMEOUT_MS;
    this.pool = new Pool({
      connectionString,
      ssl: options.ssl === false ? false : { rejectUnauthorized: false },
      // Waiting for a connection (new or from the pool) gives up after this.
      connectionTimeoutMillis: connectTimeoutMs,
      idleTimeoutMillis: 30000,
      // Server-side limit per statement, plus a client-side backstop a bit
      // longer, so a stuck query frees its connection.
      statement_timeout: statementTimeoutMs,
      query_timeout: statementTimeoutMs + 2000
    });

    // An idle client that loses its connection (Postgres restart, network
    // drop) emits 'error' on the pool. Without a listener Node treats that as
    // an unhandled 'error' event and the process exits. The pool discards the
    // broken client by itself, so logging is all that is needed. At most one
    // line a minute so an outage cannot flood the logs.
    this.lastPoolErrorLogAt = 0;
    this.pool.on("error", (error) => {
      const now = Date.now();
      if (now - this.lastPoolErrorLogAt < POOL_ERROR_LOG_INTERVAL_MS) {
        return;
      }
      this.lastPoolErrorLogAt = now;
      console.error(`Postgres idle client error (the pool drops that connection and carries on): ${error.message}`);
    });
  }

  async initialize() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS entries (
        id TEXT PRIMARY KEY,
        public_key TEXT NOT NULL,
        user_guid TEXT NOT NULL,
        username TEXT NOT NULL,
        score INTEGER NOT NULL,
        extra TEXT NOT NULL DEFAULT '',
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        UNIQUE(public_key, user_guid)
      );
    `);

    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_entries_public_key ON entries(public_key);
    `);

    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_entries_public_key_score ON entries(public_key, score);
    `);

    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_entries_public_key_username ON entries(public_key, username);
    `);

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS player_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        country TEXT NOT NULL,
        consent_accepted BOOLEAN NOT NULL,
        user_guid TEXT NOT NULL DEFAULT '',
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      );
    `);

    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_player_profiles_email ON player_profiles(email);
    `);

    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_player_profiles_created_at ON player_profiles(created_at DESC);
    `);

    await this.initializeEntryHistory();
    await this.initializeObservation();
    await this.initializeUploadSessions();
    await this.initializeOnboardingOutbox();
    await this.initializeCongrats();
    await this.initializeManualPush();
  }

  // Top-10 congratulations queue (one row per approved entry) and the small
  // settings table for the admin page's switches. Only NEW tables.
  async initializeCongrats() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS congrats_queue (
        id BIGSERIAL PRIMARY KEY,
        entry_id TEXT NOT NULL UNIQUE,
        public_key TEXT NOT NULL DEFAULT '',
        user_guid TEXT NOT NULL DEFAULT '',
        is_test BOOLEAN NOT NULL DEFAULT FALSE,
        status TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        created_at BIGINT NOT NULL,
        due_at BIGINT NOT NULL,
        locked_until BIGINT NOT NULL DEFAULT 0,
        processed_at BIGINT,
        name TEXT NOT NULL DEFAULT '',
        score_text TEXT NOT NULL DEFAULT '',
        position TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT '',
        bell_result TEXT NOT NULL DEFAULT '',
        push_result TEXT NOT NULL DEFAULT '',
        push_date TEXT NOT NULL DEFAULT ''
      );
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_congrats_queue_status_due ON congrats_queue(status, due_at);
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_congrats_queue_push_date ON congrats_queue(push_date, push_result);
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at BIGINT NOT NULL
      );
    `);
  }

  // "queued" (new), "requeued" (it had been cancelled, e.g. approval undone
  // and given again) or "duplicate" (already waiting or done).
  async enqueueCongrats({ entryId, publicKey, userGuid, createdAt, dueAt }) {
    const result = await this.pool.query(`
      INSERT INTO congrats_queue (entry_id, public_key, user_guid, status, created_at, due_at)
      VALUES ($1, $2, $3, 'pending', $4, $5)
      ON CONFLICT (entry_id) DO UPDATE
        SET status = 'pending', reason = '', due_at = excluded.due_at, locked_until = 0, processed_at = NULL,
            public_key = excluded.public_key, user_guid = excluded.user_guid
        WHERE congrats_queue.status = 'cancelled'
      RETURNING (xmax = 0) AS inserted
    `, [entryId, publicKey, userGuid, createdAt, dueAt]);
    if (result.rowCount === 0) {
      return "duplicate";
    }
    return result.rows[0].inserted ? "queued" : "requeued";
  }

  async claimDueCongrats(now, limit, leaseSeconds) {
    const result = await this.pool.query(`
      UPDATE congrats_queue SET locked_until = $1 + $3
      WHERE id IN (
        SELECT id FROM congrats_queue
        WHERE status = 'pending' AND due_at <= $1 AND locked_until <= $1
        ORDER BY due_at ASC, id ASC
        LIMIT $2
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, entry_id, public_key, user_guid, due_at
    `, [now, limit, leaseSeconds]);
    return result.rows.map((row) => ({
      id: Number(row.id),
      entryId: row.entry_id,
      publicKey: row.public_key,
      userGuid: row.user_guid,
      dueAt: Number(row.due_at)
    }));
  }

  async finishCongrats(id, f) {
    await this.pool.query(`
      UPDATE congrats_queue
      SET status = $2, reason = $3, name = $4, score_text = $5, position = $6, country = $7,
          bell_result = $8, push_result = $9, push_date = $10, processed_at = $11, locked_until = 0
      WHERE id = $1
    `, [id, f.status, clip(f.reason), clip(f.name), clip(f.scoreText), clip(f.position), clip(f.country),
      clip(f.bellResult), clip(f.pushResult), clip(f.pushDate), f.processedAt]);
  }

  // A "Send test" from the admin page, kept for the recent list.
  async recordCongratsTest(f) {
    await this.pool.query(`
      INSERT INTO congrats_queue (
        entry_id, is_test, status, created_at, due_at, processed_at,
        name, score_text, position, country, bell_result, push_result, push_date
      ) VALUES ($1, TRUE, 'done', $2, $2, $2, $3, $4, $5, $6, $7, $8, $9)
    `, [f.entryId, f.createdAt, clip(f.name), clip(f.scoreText), clip(f.position), clip(f.country),
      clip(f.bellResult), clip(f.pushResult), clip(f.pushDate)]);
  }

  // Real (On-mode) pushes sent on a Europe/London date ("YYYY-MM-DD").
  async countCongratsPushes(date) {
    const result = await this.pool.query(`
      SELECT COUNT(*) AS count FROM congrats_queue WHERE push_date = $1 AND push_result = 'sent'
    `, [date]);
    return Number(result.rows[0].count);
  }

  // Latest real (not test) congratulations whose bell / push went out:
  // { bell: { at, name, position } | null, push: ... }.
  async lastCongratsSent() {
    const latest = async (column) => {
      const result = await this.pool.query(`
        SELECT processed_at, name, position FROM congrats_queue
        WHERE is_test = FALSE AND ${column} = 'sent'
        ORDER BY processed_at DESC NULLS LAST, id DESC
        LIMIT 1
      `);
      const row = result.rows[0];
      return row ? { at: nullableNumber(row.processed_at), name: row.name, position: row.position } : null;
    };
    return { bell: await latest("bell_result"), push: await latest("push_result") };
  }

  async listCongrats(limit) {
    const result = await this.pool.query(`
      SELECT id, entry_id, is_test, status, reason, created_at, due_at, processed_at,
             name, score_text, position, country, bell_result, push_result
      FROM congrats_queue
      ORDER BY COALESCE(processed_at, created_at) DESC, id DESC
      LIMIT $1
    `, [limit]);
    return result.rows.map((row) => ({
      id: Number(row.id),
      entryId: row.entry_id,
      isTest: Boolean(row.is_test),
      status: row.status,
      reason: row.reason,
      createdAt: Number(row.created_at),
      dueAt: Number(row.due_at),
      processedAt: nullableNumber(row.processed_at),
      name: row.name,
      scoreText: row.score_text,
      position: row.position,
      country: row.country,
      bellResult: row.bell_result,
      pushResult: row.push_result
    }));
  }

  async getSetting(key) {
    const result = await this.pool.query("SELECT value FROM app_settings WHERE key = $1", [key]);
    return result.rows[0] ? result.rows[0].value : null;
  }

  async setSetting(key, value, at) {
    await this.pool.query(`
      INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, $3)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `, [key, String(value), at]);
  }

  // Manual app pushes from the support site's Notifications admin: the test
  // phones list (names live only here) and one row per send (idempotency
  // key, target, counts; no names). Only NEW tables.
  async initializeManualPush() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS push_test_phones (
        id BIGSERIAL PRIMARY KEY,
        subscription_id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL DEFAULT '',
        platform TEXT NOT NULL DEFAULT 'Other',
        last_seen BIGINT,
        subscribed BOOLEAN,
        source TEXT NOT NULL DEFAULT 'manual',
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        checked_at BIGINT NOT NULL DEFAULT 0
      );
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS push_sends (
        id BIGSERIAL PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        target TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'manual',
        status TEXT NOT NULL,
        recipients INTEGER,
        expected_phones INTEGER,
        onesignal_id TEXT NOT NULL DEFAULT '',
        problem TEXT NOT NULL DEFAULT '',
        push_date TEXT NOT NULL DEFAULT '',
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      );
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_push_sends_date ON push_sends(push_date, target, status);
    `);
  }

  async listTestPhones() {
    const result = await this.pool.query(`
      SELECT * FROM push_test_phones ORDER BY id ASC
    `);
    return result.rows.map(testPhoneRow);
  }

  async getTestPhone(id) {
    const result = await this.pool.query("SELECT * FROM push_test_phones WHERE id = $1", [id]);
    return result.rows[0] ? testPhoneRow(result.rows[0]) : null;
  }

  // The new row, or null when that subscription ID is already listed.
  async addTestPhone(f) {
    const result = await this.pool.query(`
      INSERT INTO push_test_phones (subscription_id, name, platform, last_seen, subscribed, source, created_at, updated_at, checked_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $7)
      ON CONFLICT (subscription_id) DO NOTHING
      RETURNING *
    `, [f.subscriptionId, clip(f.name), clip(f.platform), f.lastSeen, f.subscribed, clip(f.source), f.at]);
    return result.rows[0] ? testPhoneRow(result.rows[0]) : null;
  }

  async renameTestPhone(id, name, at) {
    const result = await this.pool.query(`
      UPDATE push_test_phones SET name = $2, updated_at = $3 WHERE id = $1 RETURNING *
    `, [id, clip(name), at]);
    return result.rows[0] ? testPhoneRow(result.rows[0]) : null;
  }

  async updateTestPhoneStatus(id, f) {
    await this.pool.query(`
      UPDATE push_test_phones SET platform = $2, last_seen = $3, subscribed = $4, checked_at = $5 WHERE id = $1
    `, [id, clip(f.platform), f.lastSeen, f.subscribed, f.checkedAt]);
  }

  async deleteTestPhone(id) {
    const result = await this.pool.query("DELETE FROM push_test_phones WHERE id = $1", [id]);
    return result.rowCount > 0;
  }

  // Claims an idempotency key for one send. { claimed: true, row } when this
  // caller may send now (new key, or a failed / stuck-in-"sending" one that
  // may be tried again: the OneSignal idempotency_key stops a double send);
  // { claimed: false, row } otherwise (already sent, or being sent).
  async claimPushSend(f) {
    const inserted = await this.pool.query(`
      INSERT INTO push_sends (idempotency_key, target, source, status, expected_phones, push_date, created_at, updated_at)
      VALUES ($1, $2, $3, 'sending', $4, $5, $6, $6)
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING *
    `, [f.key, f.target, f.source, f.expectedPhones, f.pushDate, f.at]);
    if (inserted.rows[0]) {
      return { claimed: true, row: pushSendRow(inserted.rows[0]) };
    }
    const retried = await this.pool.query(`
      UPDATE push_sends SET status = 'sending', problem = '', expected_phones = $3, push_date = $4, updated_at = $5
      WHERE idempotency_key = $1 AND target = $2
        AND (status = 'failed' OR (status = 'sending' AND updated_at < $6))
      RETURNING *
    `, [f.key, f.target, f.expectedPhones, f.pushDate, f.at, f.staleBefore]);
    if (retried.rows[0]) {
      return { claimed: true, row: pushSendRow(retried.rows[0]) };
    }
    const existing = await this.pool.query("SELECT * FROM push_sends WHERE idempotency_key = $1", [f.key]);
    return { claimed: false, row: existing.rows[0] ? pushSendRow(existing.rows[0]) : null };
  }

  async finishPushSend(id, f) {
    await this.pool.query(`
      UPDATE push_sends SET status = $2, recipients = $3, onesignal_id = $4, problem = $5, push_date = $6, updated_at = $7
      WHERE id = $1
    `, [id, f.status, f.recipients, clip(f.onesignalId), clip(f.problem), f.pushDate, f.at]);
  }

  // Pushes sent to everyone on a Europe/London date ("YYYY-MM-DD").
  async countPushSends(date, target) {
    const result = await this.pool.query(`
      SELECT COUNT(*) AS count FROM push_sends WHERE push_date = $1 AND target = $2 AND status = 'sent'
    `, [date, target]);
    return Number(result.rows[0].count);
  }

  // Manual / scheduled sends and Top-10 pushes (test ones too), newest
  // first. Counts and results only: no names.
  async listPushHistory(limit) {
    const result = await this.pool.query(`
      SELECT at, target, recipients, status, source FROM (
        SELECT updated_at AS at, target, recipients, status, source, id, 1 AS kind FROM push_sends
        UNION ALL
        SELECT COALESCE(processed_at, created_at) AS at,
               CASE WHEN is_test THEN 'test' ELSE 'all' END AS target,
               NULL::INTEGER AS recipients, push_result AS status, 'top10' AS source, id, 0 AS kind
        FROM congrats_queue
        WHERE push_result NOT IN ('', 'off')
      ) AS sends
      ORDER BY at DESC, kind DESC, id DESC
      LIMIT $1
    `, [limit]);
    return result.rows.map((row) => ({
      at: Number(row.at),
      target: row.target,
      recipients: row.recipients === null ? null : Number(row.recipients),
      status: row.status,
      source: row.source
    }));
  }

  // Outbox for sign-ups on their way to onboarding-bridge, and the alert
  // state that keeps Slack alerts to one per problem across restarts. Only
  // NEW tables. Unlike the observe tables this one is not optional: a failure
  // here stops the boot, because without it new sign-ups could not be kept.
  async initializeOnboardingOutbox() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS onboarding_outbox (
        id BIGSERIAL PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        idempotency_key TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL,
        deadline_at BIGINT NOT NULL,
        next_attempt_at BIGINT NOT NULL,
        locked_until BIGINT NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        sent_at BIGINT
      );
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_onboarding_outbox_status_next ON onboarding_outbox(status, next_attempt_at);
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS alert_state (
        key TEXT PRIMARY KEY,
        since BIGINT NOT NULL,
        alerted_at BIGINT
      );
    `);
  }

  // "queued" for a new email, "duplicate" when this email already has a row.
  async enqueueOnboarding(row) {
    const result = await this.pool.query(`
      INSERT INTO onboarding_outbox (
        email, idempotency_key, payload, status, created_at, deadline_at, next_attempt_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $5)
      ON CONFLICT (email) DO NOTHING
      RETURNING id
    `, [row.email, row.idempotencyKey, row.payload, row.status, row.createdAt, row.deadlineAt]);
    return result.rowCount === 1 ? "queued" : "duplicate";
  }

  // Due pending rows, leased for leaseSeconds so no one else picks them up.
  async claimDueOnboarding(now, limit, leaseSeconds) {
    const result = await this.pool.query(`
      UPDATE onboarding_outbox SET locked_until = $1 + $3
      WHERE id IN (
        SELECT id FROM onboarding_outbox
        WHERE status = 'pending' AND next_attempt_at <= $1 AND locked_until <= $1
        ORDER BY next_attempt_at ASC, id ASC
        LIMIT $2
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, idempotency_key, payload, attempts, created_at, deadline_at
    `, [now, limit, leaseSeconds]);
    return result.rows.map((row) => ({
      id: Number(row.id),
      idempotencyKey: row.idempotency_key,
      payload: row.payload,
      attempts: Number(row.attempts),
      createdAt: Number(row.created_at),
      deadlineAt: Number(row.deadline_at)
    }));
  }

  // Delivered: the personal data is no longer needed here (player_profiles
  // keeps the profile); the row stays so the email is never sent twice.
  async markOnboardingSent(id, now) {
    await this.pool.query(`
      UPDATE onboarding_outbox
      SET status = 'sent', sent_at = $2, payload = '{}', locked_until = 0, attempts = attempts + 1, last_error = ''
      WHERE id = $1
    `, [id, now]);
  }

  async markOnboardingRetry(id, { attempts, lastError, failed, nextAttemptAt }) {
    await this.pool.query(`
      UPDATE onboarding_outbox
      SET attempts = $2, last_error = $3, status = $4, next_attempt_at = $5, locked_until = 0
      WHERE id = $1
    `, [id, attempts, String(lastError).slice(0, 200), failed ? "failed" : "pending", nextAttemptAt]);
  }

  // Sign-ups created before `cutoff` that have not reached the bridge.
  async onboardingBacklog(cutoff) {
    const result = await this.pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE status IN ('pending', 'failed') AND created_at <= $1) AS waiting,
        COUNT(*) FILTER (WHERE status = 'failed') AS failed,
        (SELECT last_error FROM onboarding_outbox
          WHERE status IN ('pending', 'failed') AND last_error <> ''
          ORDER BY next_attempt_at DESC LIMIT 1) AS last_error
      FROM onboarding_outbox
    `, [cutoff]);
    const row = result.rows[0];
    return { waiting: Number(row.waiting), failed: Number(row.failed), lastError: row.last_error || "" };
  }

  // Rows created since `since` that were let through to Pipedrive (not held
  // by the daily cap, not discarded).
  async countOnboardingAdmittedSince(since) {
    const result = await this.pool.query(`
      SELECT COUNT(*) AS count FROM onboarding_outbox
      WHERE created_at >= $1 AND status IN ('pending', 'sent', 'failed')
    `, [since]);
    return Number(result.rows[0].count);
  }

  async heldOnboarding(since) {
    const result = await this.pool.query(`
      SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE created_at >= $1) AS today
      FROM onboarding_outbox WHERE status = 'held'
    `, [since]);
    return { total: Number(result.rows[0].total), today: Number(result.rows[0].today) };
  }

  // Spam: never sent; the personal data is dropped, the email stays so it is
  // not queued again.
  async discardOnboarding(fromStatus) {
    const result = await this.pool.query(`
      UPDATE onboarding_outbox SET status = 'discarded', payload = '{}', locked_until = 0
      WHERE status = $1
    `, [fromStatus]);
    return result.rowCount;
  }

  async onboardingSummary() {
    const result = await this.pool.query(`
      SELECT status, COUNT(*) AS count, MIN(created_at) AS oldest
      FROM onboarding_outbox GROUP BY status ORDER BY status
    `);
    return result.rows.map((row) => ({ status: row.status, count: Number(row.count), oldestCreatedAt: nullableNumber(row.oldest) }));
  }

  // Puts rows of one status back in the queue with a fresh retry window.
  async requeueOnboarding(fromStatus, now, deadlineAt) {
    const result = await this.pool.query(`
      UPDATE onboarding_outbox
      SET status = 'pending', next_attempt_at = $2, deadline_at = $3, locked_until = 0
      WHERE status = $1
    `, [fromStatus, now, deadlineAt]);
    return result.rowCount;
  }

  async getAlertState(key) {
    const result = await this.pool.query("SELECT since, alerted_at FROM alert_state WHERE key = $1", [key]);
    const row = result.rows[0];
    return row ? { since: Number(row.since), alertedAt: nullableNumber(row.alerted_at) } : null;
  }

  async saveAlertState(key, state) {
    await this.pool.query(`
      INSERT INTO alert_state (key, since, alerted_at) VALUES ($1, $2, $3)
      ON CONFLICT (key) DO UPDATE SET since = excluded.since, alerted_at = excluded.alerted_at
    `, [key, state.since, state.alertedAt === undefined ? null : state.alertedAt]);
  }

  async deleteAlertState(key) {
    await this.pool.query("DELETE FROM alert_state WHERE key = $1", [key]);
  }

  // One row per GUID handed out by /authorize, used to check uploads (see
  // upload-session checks in service.js). Only a NEW table, fail-soft like
  // the observe tables: if it cannot be created the checks report "lookup
  // failed" (log mode) or answer 503 (enforce mode).
  async initializeUploadSessions() {
    try {
      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS upload_sessions (
          guid TEXT PRIMARY KEY,
          issued_at BIGINT NOT NULL,
          used_at BIGINT
        );
      `);
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_upload_sessions_issued_at ON upload_sessions(issued_at);
      `);
    } catch (error) {
      console.error(`Upload session table setup failed: ${error.message}`);
    }
  }

  async insertUploadSession({ guid, issuedAt }) {
    await this.pool.query(`
      INSERT INTO upload_sessions (guid, issued_at) VALUES ($1, $2)
      ON CONFLICT (guid) DO NOTHING
    `, [guid, issuedAt]);
  }

  async getUploadSession(guid) {
    const result = await this.pool.query(`
      SELECT guid, issued_at, used_at FROM upload_sessions WHERE guid = $1
    `, [guid]);
    const row = result.rows[0];
    return row
      ? { guid: row.guid, issuedAt: Number(row.issued_at), usedAt: nullableNumber(row.used_at) }
      : null;
  }

  // Atomic single use: true only for the one caller that marks it used.
  async claimUploadSession(guid, at) {
    const result = await this.pool.query(`
      UPDATE upload_sessions SET used_at = $2 WHERE guid = $1 AND used_at IS NULL
    `, [guid, at]);
    return result.rowCount === 1;
  }

  // Undoes a claim when the upload itself then failed, so the player can retry.
  async releaseUploadSession(guid, at) {
    await this.pool.query(`
      UPDATE upload_sessions SET used_at = NULL WHERE guid = $1 AND used_at = $2
    `, [guid, at]);
  }

  async pruneUploadSessions(cutoff) {
    await this.pool.query("DELETE FROM upload_sessions WHERE issued_at < $1", [cutoff]);
  }

  // Audit trail of entry changes. Only ever creates a NEW table and its own
  // indexes: no ALTER, no foreign key, nothing that locks or rewrites entries.
  // A failure here is logged and swallowed so it can never stop the service
  // from booting; history writes then fail (and are swallowed) until it is fixed.
  async initializeEntryHistory() {
    try {
      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS entry_history (
          id BIGSERIAL PRIMARY KEY,
          at BIGINT NOT NULL,
          action TEXT NOT NULL,
          source TEXT NOT NULL,
          public_key TEXT NOT NULL,
          user_guid TEXT NOT NULL,
          entry_id TEXT,
          old_username TEXT,
          old_score INTEGER,
          old_extra TEXT,
          old_created_at BIGINT,
          old_updated_at BIGINT,
          new_username TEXT,
          new_score INTEGER,
          new_extra TEXT,
          ip TEXT NOT NULL DEFAULT '',
          user_agent TEXT NOT NULL DEFAULT ''
        );
      `);

      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_entry_history_public_key_user_guid ON entry_history(public_key, user_guid);
      `);

      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_entry_history_at ON entry_history(at);
      `);
    } catch (error) {
      console.error(`Entry history table setup failed: ${error.message}`);
    }
  }

  // Observe-mode tables (see observe.js). Same rules as entry_history: only NEW
  // tables and their own indexes, nothing that touches or locks entries or
  // player_profiles. Each table is set up on its own, and a failure is logged
  // and swallowed so the service still boots; its writes then fail quietly.
  async initializeObservation() {
    const tables = {
      issued_guids: [`
        CREATE TABLE IF NOT EXISTS issued_guids (
          guid TEXT PRIMARY KEY,
          issued_at BIGINT NOT NULL,
          ip TEXT NOT NULL DEFAULT '',
          ip_source TEXT NOT NULL DEFAULT '',
          user_agent TEXT NOT NULL DEFAULT ''
        );
      `, `
        CREATE INDEX IF NOT EXISTS idx_issued_guids_issued_at ON issued_guids(issued_at);
      `],
      security_observations: [`
        CREATE TABLE IF NOT EXISTS security_observations (
          id BIGSERIAL PRIMARY KEY,
          at BIGINT NOT NULL,
          route TEXT NOT NULL,
          reason TEXT NOT NULL,
          ip TEXT NOT NULL DEFAULT '',
          ip_source TEXT NOT NULL DEFAULT '',
          user_agent TEXT NOT NULL DEFAULT '',
          key_prefix TEXT NOT NULL DEFAULT '',
          guid_ref TEXT NOT NULL DEFAULT '',
          detail TEXT NOT NULL DEFAULT ''
        );
      `, `
        CREATE INDEX IF NOT EXISTS idx_security_observations_at ON security_observations(at);
      `, `
        CREATE INDEX IF NOT EXISTS idx_security_observations_reason_at ON security_observations(reason, at);
      `],
      traffic_hourly: [`
        CREATE TABLE IF NOT EXISTS traffic_hourly (
          hour BIGINT NOT NULL,
          route TEXT NOT NULL,
          dim_key TEXT NOT NULL,
          count BIGINT NOT NULL DEFAULT 0,
          PRIMARY KEY (hour, route, dim_key)
        );
      `]
    };

    for (const [table, statements] of Object.entries(tables)) {
      try {
        for (const statement of statements) {
          await this.pool.query(statement);
        }
      } catch (error) {
        console.error(`Observation table setup failed (${table}): ${error.message}`);
      }
    }
  }

  async listEntries(publicKey) {
    const result = await this.pool.query(`
      SELECT
        id,
        public_key,
        user_guid,
        username,
        score,
        extra,
        created_at,
        updated_at
      FROM entries
      WHERE public_key = $1
    `, [publicKey]);

    return result.rows.map(mapEntry);
  }

  async listPublicKeys() {
    const result = await this.pool.query(`
      SELECT DISTINCT public_key
      FROM entries
      ORDER BY public_key ASC
    `);

    return result.rows.map((row) => row.public_key);
  }

  async getEntry(publicKey, userGuid) {
    const result = await this.pool.query(`
      SELECT
        id,
        public_key,
        user_guid,
        username,
        score,
        extra,
        created_at,
        updated_at
      FROM entries
      WHERE public_key = $1 AND user_guid = $2
      LIMIT 1
    `, [publicKey, userGuid]);

    return result.rows[0] ? mapEntry(result.rows[0]) : null;
  }

  async upsertEntry(entry) {
    await this.pool.query(`
      INSERT INTO entries (
        id,
        public_key,
        user_guid,
        username,
        score,
        extra,
        created_at,
        updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT(public_key, user_guid) DO UPDATE SET
        username = excluded.username,
        score = excluded.score,
        extra = excluded.extra,
        updated_at = excluded.updated_at
    `, [
      entry.id,
      entry.publicKey,
      entry.userGuid,
      entry.username,
      entry.score,
      entry.extra,
      entry.createdAt,
      entry.updatedAt
    ]);
  }

  async updateUsername(publicKey, userGuid, username, updatedAt) {
    const result = await this.pool.query(`
      UPDATE entries
      SET username = $1, updated_at = $2
      WHERE public_key = $3 AND user_guid = $4
    `, [username, updatedAt, publicKey, userGuid]);

    return result.rowCount > 0;
  }

  async deleteEntry(publicKey, userGuid) {
    const result = await this.pool.query(`
      DELETE FROM entries
      WHERE public_key = $1 AND user_guid = $2
    `, [publicKey, userGuid]);

    return result.rowCount > 0;
  }

  async insertEntryHistory(record) {
    await this.pool.query(`
      INSERT INTO entry_history (
        at,
        action,
        source,
        public_key,
        user_guid,
        entry_id,
        old_username,
        old_score,
        old_extra,
        old_created_at,
        old_updated_at,
        new_username,
        new_score,
        new_extra,
        ip,
        user_agent
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
    `, [
      record.at,
      record.action,
      record.source,
      record.publicKey,
      record.userGuid,
      record.entryId,
      record.oldUsername,
      record.oldScore,
      record.oldExtra,
      record.oldCreatedAt,
      record.oldUpdatedAt,
      record.newUsername,
      record.newScore,
      record.newExtra,
      record.ip,
      record.userAgent
    ]);
  }

  // Newest first. publicKey and userGuid are optional filters ('' = any).
  async listEntryHistory({ publicKey, userGuid, limit }) {
    const conditions = [];
    const values = [];

    if (publicKey) {
      values.push(publicKey);
      conditions.push(`public_key = $${values.length}`);
    }

    if (userGuid) {
      values.push(userGuid);
      conditions.push(`user_guid = $${values.length}`);
    }

    values.push(limit);
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const result = await this.pool.query(`
      SELECT
        id,
        at,
        action,
        source,
        public_key,
        user_guid,
        entry_id,
        old_username,
        old_score,
        old_extra,
        old_created_at,
        old_updated_at,
        new_username,
        new_score,
        new_extra,
        ip,
        user_agent
      FROM entry_history
      ${where}
      ORDER BY at DESC, id DESC
      LIMIT $${values.length}
    `, values);

    return result.rows.map(mapEntryHistory);
  }

  // Range of the scores stored by game uploads since a time (observe summary).
  async getUploadScoreRange(since) {
    const result = await this.pool.query(`
      SELECT
        COUNT(*) AS count,
        MIN(new_score) AS min_score,
        MAX(new_score) AS max_score
      FROM entry_history
      WHERE at >= $1 AND action IN ('upload_insert', 'upload_overwrite')
    `, [since]);

    return mapScoreRange(result.rows[0]);
  }

  async insertIssuedGuid(record) {
    await this.pool.query(`
      INSERT INTO issued_guids (
        guid,
        issued_at,
        ip,
        ip_source,
        user_agent
      ) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT(guid) DO NOTHING
    `, [
      record.guid,
      record.issuedAt,
      record.ip,
      record.ipSource,
      record.userAgent
    ]);
  }

  async isGuidIssued(guid) {
    const result = await this.pool.query(`
      SELECT 1
      FROM issued_guids
      WHERE guid = $1
      LIMIT 1
    `, [guid]);

    return result.rows.length > 0;
  }

  async countIssuedGuids(since) {
    const result = await this.pool.query(`
      SELECT
        ip_source,
        COUNT(*) AS count,
        COUNT(DISTINCT ip) AS distinct_ips
      FROM issued_guids
      WHERE issued_at >= $1
      GROUP BY ip_source
      ORDER BY ip_source ASC
    `, [since]);

    return mapIssuedCounts(result.rows);
  }

  async insertSecurityObservation(record) {
    await this.pool.query(`
      INSERT INTO security_observations (
        at,
        route,
        reason,
        ip,
        ip_source,
        user_agent,
        key_prefix,
        guid_ref,
        detail
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    `, [
      record.at,
      record.route,
      record.reason,
      record.ip,
      record.ipSource,
      record.userAgent,
      record.keyPrefix,
      record.guidRef,
      record.detail
    ]);
  }

  // Newest first. reason and route are optional filters ('' = any).
  async listSecurityObservations({ reason, route, since, limit }) {
    const conditions = ["at >= $1"];
    const values = [since];

    if (reason) {
      values.push(reason);
      conditions.push(`reason = $${values.length}`);
    }

    if (route) {
      values.push(route);
      conditions.push(`route = $${values.length}`);
    }

    values.push(limit);

    const result = await this.pool.query(`
      SELECT
        id,
        at,
        route,
        reason,
        ip,
        ip_source,
        user_agent,
        key_prefix,
        guid_ref,
        detail
      FROM security_observations
      WHERE ${conditions.join(" AND ")}
      ORDER BY at DESC, id DESC
      LIMIT $${values.length}
    `, values);

    return result.rows.map(mapSecurityObservation);
  }

  // Counts per reason and route. Rows with and without a guid_ref are grouped
  // apart, which separates the per-GUID rate rows from the per-IP ones.
  async summarizeSecurityObservations(since) {
    const result = await this.pool.query(`
      SELECT
        reason,
        route,
        (guid_ref <> '') AS has_guid_ref,
        COUNT(*) AS count,
        COUNT(DISTINCT ip) AS distinct_ips,
        COUNT(DISTINCT guid_ref) AS distinct_guid_refs,
        MIN(at) AS first_at,
        MAX(at) AS last_at
      FROM security_observations
      WHERE at >= $1
      GROUP BY reason, route, (guid_ref <> '')
      ORDER BY reason ASC, route ASC, has_guid_ref ASC
    `, [since]);

    return result.rows.map(mapObservationSummary);
  }

  // Upsert-increment, one statement per batch. The (hour, route, dimKey) of the
  // rows passed in are unique, which ON CONFLICT DO UPDATE requires.
  async incrementTrafficHourly(rows) {
    for (let start = 0; start < rows.length; start += 500) {
      const batch = rows.slice(start, start + 500);
      await this.pool.query(`
        INSERT INTO traffic_hourly (hour, route, dim_key, count)
        SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::bigint[])
        ON CONFLICT (hour, route, dim_key) DO UPDATE SET
          count = traffic_hourly.count + excluded.count
      `, [
        batch.map((row) => row.hour),
        batch.map((row) => row.route),
        batch.map((row) => row.dimKey),
        batch.map((row) => row.count)
      ]);
    }
  }

  async summarizeTraffic(since) {
    const result = await this.pool.query(`
      SELECT
        route,
        dim_key,
        SUM(count) AS count
      FROM traffic_hourly
      WHERE hour >= $1
      GROUP BY route, dim_key
      ORDER BY route ASC, dim_key ASC
    `, [since]);

    return result.rows.map(mapTraffic);
  }

  async listTrafficHourly(since, limit) {
    const result = await this.pool.query(`
      SELECT
        hour,
        route,
        dim_key,
        count
      FROM traffic_hourly
      WHERE hour >= $1
      ORDER BY hour DESC, route ASC, dim_key ASC
      LIMIT $2
    `, [since, limit]);

    return result.rows.map(mapTraffic);
  }

  // Retention for the three observe-mode tables only.
  async pruneObservationData(cutoff) {
    await this.pool.query("DELETE FROM issued_guids WHERE issued_at < $1", [cutoff]);
    await this.pool.query("DELETE FROM security_observations WHERE at < $1", [cutoff]);
    await this.pool.query("DELETE FROM traffic_hourly WHERE hour < $1", [cutoff]);
  }

  async getPlayerProfileByEmail(email) {
    const result = await this.pool.query(`
      SELECT
        id,
        name,
        email,
        country,
        consent_accepted,
        user_guid,
        created_at,
        updated_at
      FROM player_profiles
      WHERE email = $1
      LIMIT 1
    `, [email]);

    return result.rows[0] ? mapPlayerProfile(result.rows[0]) : null;
  }

  async upsertPlayerProfile(profile) {
    await this.pool.query(`
      INSERT INTO player_profiles (
        id,
        name,
        email,
        country,
        consent_accepted,
        user_guid,
        created_at,
        updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT(email) DO UPDATE SET
        name = excluded.name,
        country = excluded.country,
        consent_accepted = excluded.consent_accepted,
        user_guid = CASE
          WHEN excluded.user_guid <> '' THEN excluded.user_guid
          ELSE player_profiles.user_guid
        END,
        updated_at = excluded.updated_at
    `, [
      profile.id,
      profile.name,
      profile.email,
      profile.country,
      profile.consentAccepted,
      profile.userGuid,
      profile.createdAt,
      profile.updatedAt
    ]);
  }

  async ping() {
    // Lightweight liveness check against the actual data store.
    await this.pool.query("SELECT 1");
    return true;
  }

  async listPlayerProfiles() {
    const result = await this.pool.query(`
      SELECT
        id,
        name,
        email,
        country,
        consent_accepted,
        user_guid,
        created_at,
        updated_at
      FROM player_profiles
      ORDER BY created_at DESC, id ASC
    `);

    return result.rows.map(mapPlayerProfile);
  }

  async close() {
    await this.pool.end();
  }
}

function mapEntry(row) {
  return {
    id: row.id,
    publicKey: row.public_key,
    userGuid: row.user_guid,
    username: row.username,
    score: Number(row.score),
    extra: row.extra,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  };
}

function mapEntryHistory(row) {
  return {
    id: Number(row.id),
    at: Number(row.at),
    action: row.action,
    source: row.source,
    publicKey: row.public_key,
    userGuid: row.user_guid,
    entryId: row.entry_id,
    oldUsername: row.old_username,
    oldScore: nullableNumber(row.old_score),
    oldExtra: row.old_extra,
    oldCreatedAt: nullableNumber(row.old_created_at),
    oldUpdatedAt: nullableNumber(row.old_updated_at),
    newUsername: row.new_username,
    newScore: nullableNumber(row.new_score),
    newExtra: row.new_extra,
    ip: row.ip,
    userAgent: row.user_agent
  };
}

function clip(value) {
  return String(value === undefined || value === null ? "" : value).slice(0, 300);
}

// BIGINT columns arrive as strings; keep NULL as null instead of 0.
function testPhoneRow(row) {
  return {
    id: Number(row.id),
    subscriptionId: row.subscription_id,
    name: row.name,
    platform: row.platform,
    lastSeen: nullableNumber(row.last_seen),
    subscribed: row.subscribed === null ? null : Boolean(row.subscribed),
    source: row.source,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    checkedAt: Number(row.checked_at)
  };
}

function pushSendRow(row) {
  return {
    id: Number(row.id),
    key: row.idempotency_key,
    target: row.target,
    source: row.source,
    status: row.status,
    recipients: row.recipients === null ? null : Number(row.recipients),
    expectedPhones: row.expected_phones === null ? null : Number(row.expected_phones),
    onesignalId: row.onesignal_id,
    problem: row.problem,
    pushDate: row.push_date,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  };
}

function nullableNumber(value) {
  return value === null || value === undefined ? null : Number(value);
}

function mapScoreRange(row) {
  return {
    count: Number(row.count),
    min: nullableNumber(row.min_score),
    max: nullableNumber(row.max_score)
  };
}

function mapIssuedCounts(rows) {
  const bySource = rows.map((row) => ({
    ipSource: row.ip_source,
    count: Number(row.count),
    distinctIps: Number(row.distinct_ips)
  }));

  return {
    total: bySource.reduce((total, row) => total + row.count, 0),
    bySource
  };
}

function mapSecurityObservation(row) {
  return {
    id: Number(row.id),
    at: Number(row.at),
    route: row.route,
    reason: row.reason,
    ip: row.ip,
    ipSource: row.ip_source,
    userAgent: row.user_agent,
    keyPrefix: row.key_prefix,
    guidRef: row.guid_ref,
    detail: row.detail
  };
}

function mapObservationSummary(row) {
  return {
    reason: row.reason,
    route: row.route,
    hasGuidRef: Boolean(row.has_guid_ref),
    count: Number(row.count),
    distinctIps: Number(row.distinct_ips),
    distinctGuidRefs: Number(row.distinct_guid_refs),
    firstAt: Number(row.first_at),
    lastAt: Number(row.last_at)
  };
}

// `hour` is absent on the per-period totals.
function mapTraffic(row) {
  return {
    ...(row.hour === undefined ? {} : { hour: Number(row.hour) }),
    route: row.route,
    dimKey: row.dim_key,
    count: Number(row.count)
  };
}

function mapPlayerProfile(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    country: row.country,
    consentAccepted: Boolean(row.consent_accepted),
    userGuid: row.user_guid,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  };
}

module.exports = {
  PostgresStorage
};
