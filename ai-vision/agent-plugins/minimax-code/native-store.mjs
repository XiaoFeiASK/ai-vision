import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const day = 24 * 60 * 60 * 1000;

export function bindingFrom(config, allowLegacy = false) {
  const legacy = !config.agent_credential && allowLegacy && !!config.space_key;
  const scope = [config.base_url, config.endpoint, config.space_id, config.agent_uuid,
    legacy ? config.space_key : config.agent_credential];
  if (!scope.every(value => typeof value === 'string' && value.length)) return;
  if (legacy) scope.push('legacy-space-key');
  const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  return { key, mode: config.collection_mode === 'full' ? 'full' : 'privacy', desktop: config.desktop_binding === true };
}

export function bindingAt(filename, allowLegacy = false) {
  let config;
  try {
    config = JSON.parse(readFileSync(filename, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  return bindingFrom(config, allowLegacy);
}

// All mutable state belongs to this particular installation grant. No prompt,
// tool input/output, transcript path, or credential is written to the ledger.
export function openLedger(filename, key) {
  const dir = join(dirname(filename), 'native');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, key + '.sqlite'));
  db.exec(`
    PRAGMA busy_timeout=2500;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS turns (
      session TEXT NOT NULL, turn TEXT NOT NULL, first_ms INTEGER NOT NULL,
      status TEXT, end_ms INTEGER, desktop INTEGER NOT NULL DEFAULT 0,
      mode TEXT NOT NULL, seen_ms INTEGER NOT NULL, owner_pid INTEGER, sent_ms INTEGER, lease_until INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(session, turn)
    );
    CREATE TABLE IF NOT EXISTS tools (
      session TEXT NOT NULL, turn TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL,
      start_ms INTEGER, end_ms INTEGER, error INTEGER,
      PRIMARY KEY(session, turn, id),
      FOREIGN KEY(session, turn) REFERENCES turns(session, turn) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS delivery_retries (
      session TEXT NOT NULL, turn TEXT NOT NULL, attempts INTEGER NOT NULL, next_ms INTEGER NOT NULL,
      PRIMARY KEY(session, turn),
      FOREIGN KEY(session, turn) REFERENCES turns(session, turn) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS worker (id INTEGER PRIMARY KEY CHECK(id=1), lease_until INTEGER NOT NULL, owner TEXT NOT NULL);
  `);
  db.prepare('ATTACH DATABASE ? AS origins').run(join(dir, 'turn-origins.sqlite'));
  if (!db.prepare("SELECT 1 FROM origins.sqlite_master WHERE type='table' AND name='turns'").get()) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS origins.turns (
        session TEXT NOT NULL, turn TEXT NOT NULL, binding TEXT NOT NULL, seen_ms INTEGER NOT NULL,
        PRIMARY KEY(session, turn)
      )`);
      // Adopt local pending and recently delivered turns from earlier Beta builds.
      const insert = db.prepare('INSERT OR IGNORE INTO origins.turns VALUES (?, ?, ?, ?)');
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        if (!item.isFile() || !/^[a-f0-9]{64}\.sqlite$/.test(item.name)) continue;
        const ledger = new DatabaseSync(join(dir, item.name), { readOnly: true });
        try {
          for (const row of ledger.prepare('SELECT session,turn,seen_ms FROM turns').iterate()) {
            insert.run(row.session, row.turn, item.name.slice(0, -7), row.seen_ms);
          }
        } finally { ledger.close(); }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      db.close();
      throw error;
    }
  }
  return db;
}

export function rememberTurn(db, event, now, mode, binding) {
  // A late hook, repeated start from the other client, or terminal-only Desktop
  // callback must never open a new grant's ledger for a previous grant's turn.
  if (event.started) {
    db.prepare('INSERT OR IGNORE INTO origins.turns VALUES (?, ?, ?, ?)').run(event.session, event.turn, binding, now);
  }
  if (!db.prepare('UPDATE origins.turns SET seen_ms=MAX(seen_ms, ?) WHERE session=? AND turn=? AND binding=?')
    .run(now, event.session, event.turn, binding).changes) return false;
  db.prepare(`INSERT INTO turns(session, turn, first_ms, desktop, status, end_ms, mode, seen_ms)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session, turn) DO UPDATE SET
    seen_ms = MAX(turns.seen_ms, excluded.seen_ms),
    desktop = MAX(turns.desktop, excluded.desktop),
    mode = CASE
      WHEN turns.mode='privacy' OR excluded.mode='privacy' THEN 'privacy'
      WHEN turns.mode='full' AND excluded.mode='profile_privacy' THEN 'privacy'
      WHEN turns.mode='profile_privacy' AND excluded.mode='launcher_full' THEN 'launcher_full'
      WHEN turns.mode='launcher_full' AND excluded.mode='full' THEN 'full'
      ELSE turns.mode END,
    status = COALESCE(turns.status, excluded.status),
    end_ms = COALESCE(turns.end_ms, excluded.end_ms) WHERE turns.sent_ms IS NULL`)
    .run(event.session, event.turn, now, event.desktop ? 1 : 0, event.status ?? null, event.status ? now : null, mode, now);
  if (!event.tool) return true;
  db.prepare(`INSERT INTO tools(session, turn, id, name, start_ms, end_ms, error)
    SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (
      SELECT 1 FROM turns WHERE session=? AND turn=? AND sent_ms IS NULL
    ) ON CONFLICT(session, turn, id) DO UPDATE SET
    start_ms=COALESCE(tools.start_ms, excluded.start_ms),
    end_ms=COALESCE(tools.end_ms, excluded.end_ms), error=COALESCE(tools.error, excluded.error)`)
    .run(event.session, event.turn, event.tool.id, event.tool.name,
      event.tool.start ? now : null, event.tool.start ? null : now, event.tool.error ?? null, event.session, event.turn);
  return true;
}

export function acquireWorker(db, now, owner) {
  return db.prepare(`INSERT INTO worker VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE
    SET lease_until = excluded.lease_until, owner = excluded.owner WHERE worker.lease_until < ?`).run(now + 30000, owner, now).changes === 1;
}

export function cleanLedger(db, now) {
  // Never infer success or cancellation from age. Forget abandoned observations.
  db.prepare('DELETE FROM turns WHERE (sent_ms IS NULL AND first_ms < ?) OR sent_ms < ?')
    .run(now - day, now - 7 * day);
  db.prepare('DELETE FROM origins.turns WHERE seen_ms < ?').run(now - 7 * day);
}

// Start at one second and cap the per-turn delay at five minutes. Persist only
// the schedule, never the failed payload, headers or receiver's error message.
export function deferDelivery(db, session, turn, lease, now) {
  db.prepare(`INSERT INTO delivery_retries(session, turn, attempts, next_ms)
    SELECT ?, ?, 1, ? + 1000 WHERE EXISTS (
      SELECT 1 FROM turns WHERE session=? AND turn=? AND lease_until=? AND sent_ms IS NULL
    ) ON CONFLICT(session, turn) DO UPDATE SET
      next_ms = ? + MIN(300000, 1000 * (1 << MIN(delivery_retries.attempts, 9))),
      attempts = MIN(delivery_retries.attempts + 1, 10)`)
    .run(session, turn, now, session, turn, lease, now);
}

// The host commits this row after its turn (including cancellation). Open only
// the selected profile, read-only, and query IDs already observed by the plugin.
export function hostTerminal(db, session, turn) {
  if (!db) return;
  try {
    const row = db.prepare(`SELECT status, completed_at_ms FROM local_runtime_turn_ingress
      WHERE session_id=? AND turn_id=?`).get(session, turn);
    const status = { completed: 'succeeded', failed: 'failed', aborted: 'cancelled' }[row?.status];
    if (row?.status === 'accepted') return { active: true };
    if (status && Number.isSafeInteger(row.completed_at_ms)) return { status, time: row.completed_at_ms };
  } catch (error) {
    // Clients with another schema may still report a terminal desktop event.
    if (!['ERR_SQLITE_ERROR', 'ERR_SQLITE_BUSY'].includes(error.code)) throw error;
  }
}

export function openHost(profile) {
  try {
    const db = new DatabaseSync(join(profile, 'v2', 'sqlite', 'runtime-state.sqlite'), { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=150;');
    return db;
  } catch (error) {
    if (error.code !== 'ERR_SQLITE_ERROR' && error.code !== 'ERR_SQLITE_CANTOPEN') throw error;
  }
}

// The host's display-row timestamp can include tool runtime. Its explicit
// request_duration_ms measures just the model request. A tool-bearing display
// row can point canonical_message_id at the next response: correlate by the
// actual tool-call IDs first, never by position or timestamp proximity.
export function hostModelTimings(db, session, turn, rows) {
  if (!db) return [];
  let display;
  try {
    display = db.prepare(`SELECT json_extract(data_json, '$.canonical_message_id') AS canonical,
      json_extract(data_json, '$.usage.request_duration_ms') AS duration,
      (SELECT json_group_array(json_extract(value, '$.tool_call_id'))
        FROM json_each(data_json, '$.tool_calls')) AS tool_ids
      FROM local_runtime_message_rows WHERE session_id=? AND turn_id=? AND role='assistant'`).all(session, turn);
  } catch (error) {
    if (error.code === 'ERR_SQLITE_ERROR' || error.code === 'ERR_SQLITE_BUSY') return [];
    throw error;
  }
  const keyFor = (toolIds, canonical) => toolIds.length ? JSON.stringify(['tools', ...toolIds.sort()]) :
    typeof canonical === 'string' && canonical ? JSON.stringify(['message', canonical]) : null;
  const timings = new Map();
  for (const row of display) {
    const key = keyFor(JSON.parse(row.tool_ids), row.canonical);
    if (key) timings.set(key, timings.has(key) ? null : row.duration);
  }
  const diagnostics = [];
  for (const row of rows) {
    if (row.turn_id !== turn || row.message?.role !== 'assistant') continue;
    const parts = Array.isArray(row.message.content) ? row.message.content : [];
    const ids = parts.filter(part => part?.type === 'toolCall').map(part => part.id);
    const duration = timings.get(keyFor(ids, row.message_id));
    if (Number.isFinite(duration) && duration >= 0) {
      diagnostics.push({ kind: 'assistant_completed', messageId: row.message_id, requestDurationMs: duration });
    }
  }
  return diagnostics;
}
