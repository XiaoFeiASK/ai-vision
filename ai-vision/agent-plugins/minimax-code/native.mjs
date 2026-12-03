import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { readSessionRows } from './history.mjs';
import { acquireWorker, bindingAt, bindingFrom, cleanLedger, deferDelivery, hostModelTimings, hostTerminal, openHost, openLedger, rememberTurn } from './native-store.mjs';
import { buildTrace, exportTrace } from './telemetry.mjs';

const pluginId = 'aivision-minimax';
const modulePath = fileURLToPath(import.meta.url);
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const nativeHooks = new Set(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']);

export function nativeProfile(env = process.env, pluginRoot = env.PLUGIN_ROOT) {
  // The CLI deliberately strips MINIMAX_DATA_DIR from the Hook environment.
  // Both local and marketplace Hooks still get the active profile's PLUGIN_DATA.
  const data = env.PLUGIN_DATA;
  if (data && isAbsolute(data) && basename(data) === pluginId) {
    const hooks = dirname(data);
    const plugins = dirname(hooks);
    const v2 = dirname(plugins);
    if (basename(hooks) === 'hooks' && basename(plugins) === 'plugin-data' && basename(v2) === 'v2') return dirname(v2);
  }
  if (pluginRoot && isAbsolute(pluginRoot) && basename(pluginRoot) === pluginId && basename(dirname(pluginRoot)) === 'plugins') {
    return dirname(dirname(pluginRoot));
  }
  const configured = env.MINIMAX_DATA_DIR || env.MAVIS_DATA_DIR;
  if (configured) return resolve(configured);
  // A future host layout must not silently read another profile's grant.
  if (data || pluginRoot) return undefined;
  return join(homedir(), '.minimax');
}

export const nativeConfigPath = profile => join(profile, 'aivision', 'minimax-code', 'ingest.json');

function settings(options = {}) {
  const profile = options.profile ?? nativeProfile();
  if (profile) return { profile, ingestConfig: options.ingestConfig ?? nativeConfigPath(profile) };
}

function hookEvent(input) {
  const kind = input?.hook_event_name;
  if (!nativeHooks.has(kind) || !id(input.session_id) || !id(input.turn_id)) return;
  const event = { session: input.session_id, turn: input.turn_id, started: kind === 'UserPromptSubmit' };
  if (kind === 'PreToolUse' || kind === 'PostToolUse') {
    if (!id(input.tool_use_id) || !id(input.tool_name)) return;
    const error = input.is_error ?? input.tool_response?.isError;
    event.tool = { id: input.tool_use_id, name: input.tool_name, start: kind === 'PreToolUse',
      error: typeof error === 'boolean' ? Number(error) : null };
  }
  // Stop is a pre-settlement hook. It can also be followed by another model
  // request; the committed host outcome, never this hook, closes the turn.
  return event;
}

function schedule(db, options, key, now) {
  const owner = randomUUID();
  if (!acquireWorker(db, now, owner)) return;
  const child = spawn(process.execPath, [modulePath, '--drain', options.profile, options.ingestConfig, key, owner], {
    // Desktop's process.execPath is its signed Electron Helper. The host's
    // Node runtime and its worker must both stay in Node mode.
    cwd: options.profile, detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  child.on('error', () => {}); // The lease expires if the worker cannot start.
  child.unref();
}

function record(event, options = {}) {
  if (!event) return false;
  const paths = settings(options);
  if (!paths) return false;
  const binding = bindingAt(paths.ingestConfig);
  if (!binding) return false;
  const db = openLedger(paths.ingestConfig, binding.key);
  try {
    const now = options.now ?? Date.now();
    if (!rememberTurn(db, event, now, nativeMode(binding), binding.key)) return false;
    if (options.schedule !== false) schedule(db, paths, binding.key, now);
    return true;
  } finally {
    db.close();
  }
}

export function observeHook(input, options) {
  if (process.env.AIVISION_MINIMAX_LAUNCHER === '1') return false;
  return record(hookEvent(input), options);
}

export function observeDesktop(input, options) {
  if (!id(input?.sessionId) || !id(input.turnId)) return false;
  if (input.type !== 'turn.started' && input.type !== 'turn.finished') return false;
  const status = { finished: 'succeeded', aborted: 'cancelled', error: 'failed' }[input.status];
  if (input.type === 'turn.finished' && !status) return false;
  return record({ session: input.sessionId, turn: input.turnId, desktop: true,
    started: input.type === 'turn.started',
    status: input.type === 'turn.finished' ? status : undefined }, options);
}

export function claimLauncherTurn(options, session, turn) {
  const { binding } = options;
  const current = bindingAt(options.ingestConfig, true);
  if (!id(session) || !id(turn) || !binding || current?.key !== binding.key) return false;
  const db = openLedger(options.ingestConfig, binding.key);
  try {
    let mode = options.collectionMode ?? binding.mode;
    if (current.mode === 'privacy' && mode === 'full') {
      mode = binding.mode === 'full' || current.desktop ? 'privacy' : 'launcher_full';
    }
    if (!rememberTurn(db, { session, turn, started: true }, Date.now(), mode, binding.key)) return false;
    db.prepare('UPDATE turns SET owner_pid=? WHERE session=? AND turn=? AND sent_ms IS NULL').run(process.pid, session, turn);
    return true;
  } finally {
    db.close();
  }
}

function ownerAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function nativeMode(binding) {
  // The CLI strips collection environment variables before launching a hook.
  // Preserve the distinction between its implicit profile default and explicit
  // Privacy so a managed launcher can honor its per-run opt-in on a CLI grant.
  const override = process.env.AIVISION_COLLECTION_MODE ?? process.env.MINIMAX_CODE_COLLECTION_MODE;
  if (override !== undefined && override.trim().toLowerCase() !== 'full') return 'privacy';
  if (binding.mode === 'full') return 'full';
  return binding.desktop ? 'privacy' : 'profile_privacy';
}

function allowedLauncherMode(options, db, session, turn) {
  const current = bindingAt(options.ingestConfig, true);
  if (!current || current.key !== options.binding?.key) return;
  const row = db.prepare('SELECT mode FROM turns WHERE session=? AND turn=?').get(session, turn);
  if (!row) return;
  if (row.mode !== 'full' && row.mode !== 'launcher_full') return 'privacy';
  if ((options.binding.mode === 'full' || current.desktop) && current.mode === 'privacy') return 'privacy';
  return options.collectionMode;
}

export function launcherMode(options, session, turn) {
  if (!options.binding || !id(session) || !id(turn)) return;
  const db = openLedger(options.ingestConfig, options.binding.key);
  try { return allowedLauncherMode(options, db, session, turn); }
  finally { db.close(); }
}

async function deliver(db, paths, { session, turn, getTrace, send, launcher = false, stillAuthorized }) {
  const now = Date.now();
  let lease = now + 30000;
  const changed = db.prepare(`UPDATE turns SET lease_until=? WHERE session=? AND turn=?
      AND sent_ms IS NULL AND lease_until < ? AND (? OR (owner_pid IS NULL AND NOT EXISTS (
        SELECT 1 FROM delivery_retries r WHERE r.session=turns.session AND r.turn=turns.turn AND r.next_ms > ?
      )))`).run(lease, session, turn, now, launcher ? 1 : 0, now).changes;
  if (!changed) return false;
  try {
    if (!stillAuthorized()) return false;
    const trace = await getTrace();
    if (!trace) return;
    // Reading a long host history can outlive the original lease. Only its
    // current owner may renew it for the bounded token exchange and OTLP POST.
    const renewed = Date.now() + 30000;
    if (!db.prepare('UPDATE turns SET lease_until=? WHERE session=? AND turn=? AND lease_until=? AND sent_ms IS NULL')
      .run(renewed, session, turn, lease).changes) return false;
    lease = renewed;
    const canSend = config => stillAuthorized(config) && !!db.prepare(
      'SELECT 1 FROM turns WHERE session=? AND turn=? AND lease_until=? AND sent_ms IS NULL'
    ).get(session, turn, lease);
    await send(trace, paths.ingestConfig, canSend);
    const marked = db.prepare('UPDATE turns SET sent_ms=?,owner_pid=NULL WHERE session=? AND turn=? AND lease_until=?')
      .run(Date.now(), session, turn, lease).changes;
    if (!marked) return false;
    db.prepare('DELETE FROM delivery_retries WHERE session=? AND turn=?').run(session, turn);
    db.prepare('DELETE FROM tools WHERE session=? AND turn=?').run(session, turn);
    return true;
  } catch (error) {
    if (launcher) throw error;
    deferDelivery(db, session, turn, lease, Date.now());
    return false;
  } finally {
    db.prepare('UPDATE turns SET lease_until=0 WHERE session=? AND turn=? AND lease_until=?').run(session, turn, lease);
  }
}

export async function exportLauncherTurn(trace, options, mode) {
  const paths = settings(options);
  const { binding } = options;
  if (!binding || bindingAt(paths.ingestConfig, true)?.key !== binding.key) return false;
  const db = openLedger(paths.ingestConfig, binding.key);
  try {
    const stillAuthorized = config => {
      if (config && bindingFrom(config, true)?.key !== binding.key) return false;
      const current = allowedLauncherMode(options, db, trace.sessionId, trace.turnId);
      return !!current && (mode === 'privacy' || current === 'full');
    };
    return await deliver(db, paths, { session: trace.sessionId, turn: trace.turnId, launcher: true,
      getTrace: () => trace, send: options.send ?? exportTrace, stillAuthorized });
  } finally {
    db.close();
  }
}

function eventsFor(db, row, terminal) {
  const base = { schemaVersion: 1, sessionId: row.session, turnId: row.turn };
  const events = [{ ...base, type: 'turn.started', timestampMs: row.first_ms }];
  const tools = db.prepare('SELECT * FROM tools WHERE session=? AND turn=?').all(row.session, row.turn);
  for (const tool of tools) {
    const event = (time, status) => ({ ...base, timestampMs: time, type: 'item.updated',
      item: { type: 'tool_call', toolCall: { id: tool.id, name: tool.name, status } } });
    if (tool.start_ms !== null) events.push(event(tool.start_ms, 'started'));
    if (tool.end_ms !== null) events.push(event(tool.end_ms, tool.error === 1 ? 'failed' : 'finished'));
  }
  events.push({ ...base, type: 'turn.completed', timestampMs: terminal.time, status: terminal.status });
  return events;
}

export async function drainNative(options = {}) {
  const paths = settings(options);
  if (!paths) return 0;
  const binding = bindingAt(paths.ingestConfig);
  if (!binding || (options.key && options.key !== binding.key)) return 0;
  const db = openLedger(paths.ingestConfig, binding.key);
  let host;
  try {
    const now = Date.now();
    cleanLedger(db, now);
    const consent = nativeMode(binding);
    if (consent === 'privacy') {
      db.prepare("UPDATE turns SET mode='privacy' WHERE sent_ms IS NULL AND owner_pid IS NULL AND mode!='privacy'").run();
    } else if (consent === 'profile_privacy') {
      db.prepare("UPDATE turns SET mode='privacy' WHERE sent_ms IS NULL AND owner_pid IS NULL AND mode='full'").run();
    }
    host = openHost(paths.profile);
    const pending = db.prepare(`SELECT turns.*, r.next_ms FROM turns
      LEFT JOIN delivery_retries r USING(session, turn) WHERE sent_ms IS NULL ORDER BY first_ms`).all();
    let watch = 0;
    for (const row of pending) {
      if (row.lease_until >= now || row.next_ms > now) {
        watch++;
        continue;
      }
      if (ownerAlive(row.owner_pid)) {
        watch++;
        continue;
      }
      if (row.owner_pid) {
        db.prepare('UPDATE turns SET owner_pid=NULL WHERE session=? AND turn=? AND owner_pid=?').run(row.session, row.turn, row.owner_pid);
      }
      const state = hostTerminal(host, row.session, row.turn);
      if (state?.active) {
        watch++;
        continue;
      }
      const terminal = state ?? (row.status && { status: row.status, time: row.end_ms });
      if (!terminal) {
        // Unknown schema / unavailable history: do not invent an outcome or
        // leave a polling process running. A future callback retries the turn.
        if (now - row.seen_ms < 30000) watch++;
        continue;
      }
      const mode = row.mode === 'full' && consent === 'full' ? 'full' : 'privacy';
      const stillAuthorized = config => {
        if (config && bindingFrom(config)?.key !== binding.key) return false;
        const current = bindingAt(paths.ingestConfig);
        return current?.key === binding.key && (mode === 'privacy' || (nativeMode(current) === 'full' &&
          db.prepare('SELECT mode FROM turns WHERE session=? AND turn=?').get(row.session, row.turn)?.mode === 'full'));
      };
      const getTrace = async () => {
        const rows = await readSessionRows(paths.profile, row.session);
        return buildTrace({
          events: eventsFor(db, row, terminal), rows, diagnostics: hostModelTimings(host, row.session, row.turn, rows),
          collectionMode: mode, trigger: row.desktop ? 'interactive' : 'unknown',
        });
      };
      const sent = await deliver(db, paths, { session: row.session, turn: row.turn, getTrace,
        send: options.send ?? exportTrace, stillAuthorized });
      if (sent === false) watch++;
    }
    return watch;
  } finally {
    host?.close();
    db.close();
  }
}

async function runWorker(profile, ingestConfig, key, owner) {
  if (bindingAt(ingestConfig)?.key !== key) return;
  const db = openLedger(ingestConfig, key);
  let backoff = 0;
  try {
    // One worker per grant. The host settles after synchronous Hooks return;
    // a cancellation may produce no further callbacks until the next session.
    await delay(300);
    while (bindingAt(ingestConfig)?.key === key) {
      if (!db.prepare('UPDATE worker SET lease_until=? WHERE id=1 AND owner=?').run(Date.now() + 30000, owner).changes) return;
      try {
        const iteration = Date.now();
        const remaining = await drainNative({ profile, ingestConfig, key });
        if (!remaining) {
          // A callback arriving during the final drain must start another worker.
          const released = db.prepare(`DELETE FROM worker WHERE owner=? AND NOT EXISTS
            (SELECT 1 FROM turns WHERE sent_ms IS NULL AND seen_ms >= ?)`).run(owner, iteration);
          if (released.changes) return;
        }
        backoff = 0;
      } catch {
        backoff = Math.min(backoff + 1, 4);
      }
      await delay(750 * (2 ** backoff));
    }
  } finally {
    db.prepare('DELETE FROM worker WHERE owner=?').run(owner);
    db.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === modulePath && process.argv[2] === '--drain') {
  const [profile, ingestConfig, key, owner] = process.argv.slice(3);
  await runWorker(profile, ingestConfig, key, owner).catch(() => { process.exitCode = 1; });
}
