import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { claimLauncherTurn, drainNative, exportLauncherTurn, launcherMode, nativeConfigPath, nativeProfile, observeDesktop, observeHook } from '../native.mjs';
import { bindingAt } from '../native-store.mjs';
import { buildTrace } from '../telemetry.mjs';

async function lab(t) {
  const profile = await mkdtemp(join(tmpdir(), 'aiv-mcode-hooks-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const ingestConfig = nativeConfigPath(profile);
  await mkdir(dirname(ingestConfig), { recursive: true });
  const config = { base_url: 'https://example.invalid', endpoint: 'https://example.invalid/collector',
    space_id: 'test-space', agent_uuid: 'test-agent', agent_credential: 'scope-test-only', collection_mode: 'privacy' };
  await writeFile(ingestConfig, JSON.stringify(config));
  const sid = 'mvs_native', tid = 'turn-native', now = Date.now();
  const sessionDir = join(profile, 'v2', 'sessions', '2026', '11', '30', '01-02-03-session_' + Buffer.from(sid).toString('base64url'));
  await mkdir(sessionDir, { recursive: true });
  const history = join(sessionDir, 'messages.jsonl');
  const sent = [];
  const opts = { profile, ingestConfig, schedule: false, now, send: async trace => { sent.push(trace); } };
  const hook = (kind, props = {}) => observeHook({ hook_event_name: kind, session_id: sid, turn_id: tid, ...props }, opts);
  const event = (type, status) => observeDesktop({ type, status, sessionId: sid, turnId: tid }, opts);
  async function setHostState(status) {
    const dir = join(profile, 'v2', 'sqlite');
    await mkdir(dir, { recursive: true });
    const db = new DatabaseSync(join(dir, 'runtime-state.sqlite'));
    try {
      db.exec('CREATE TABLE IF NOT EXISTS local_runtime_turn_ingress(session_id TEXT, turn_id TEXT, status TEXT, completed_at_ms INTEGER)');
      db.exec('DELETE FROM local_runtime_turn_ingress');
      db.prepare('INSERT INTO local_runtime_turn_ingress VALUES (?,?,?,?)').run(sid, tid, status, now + 200);
    } finally {
      db.close();
    }
  }
  return { opts, sid, tid, now, sent, config, hook, event, setHostState, history };
}

const attrs = span => Object.fromEntries(span.attributes.map(({ key, value }) => [key, value.stringValue ?? value.intValue]));

test('uses host-authoritative settlement, retains per-response usage and deduplicates simultaneous desktop and native delivery', async t => {
  const { opts, sid, tid, now, sent, hook, event, setHostState, history } = await lab(t);
  const secret = 'private tool contents (fixture)';
  const input = { tool_name: 'bash', tool_use_id: 'call-1', tool_input: { command: secret } };
  hook('UserPromptSubmit', { prompt: secret });
  hook('PreToolUse', input);
  hook('PreToolUse', input);
  event('turn.started');
  hook('Stop');
  await setHostState('accepted');
  assert.equal(await drainNative(opts), 1);
  assert.equal(sent.length, 0);
  const row = (message_id, message) => JSON.stringify({ session_id: sid, turn_id: tid, message_id, message });
  const message = (time, input, output) => ({ role: 'assistant', model: 'test-model', provider: 'test',
    timestamp: time, content: [], stopReason: 'toolUse', usage: { input, output, cacheRead: 2 } });
  await writeFile(history, [row('user', { role: 'user', timestamp: now, content: secret }),
    row('one', message(now + 5, 8, 4)), row('two', message(now + 75, 15, 9))].join('\n'));
  await setHostState('aborted'); // no Stop is fired when a running tool is cancelled
  event('turn.finished', 'aborted');
  await Promise.all([drainNative(opts), drainNative(opts)]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 'cancelled');
  const [root, ...children] = sent[0].request.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(attrs(root)['agentic.turn.trigger'], 'interactive');
  assert.deepEqual(children.filter(s => s.kind === 3).map(s => attrs(s)['gen_ai.usage.input_tokens']), ['10', '17']);
  assert.deepEqual(children.filter(s => s.kind === 3).map(s => attrs(s)['gen_ai.usage.output_tokens']), ['4', '9']);
  const tools = children.filter(s => s.kind === 1);
  assert.equal(tools.length, 1);
  assert.equal(attrs(tools[0])['error.type'], 'cancelled');
  assert.equal(JSON.stringify(sent).includes(secret), false);
  const state = join(dirname(opts.ingestConfig), 'native');
  const [ledger] = await readdir(state);
  const bytes = await readFile(join(state, ledger));
  assert.equal(bytes.includes(Buffer.from(secret)), false);
  assert.equal(bytes.includes(Buffer.from('scope-test-only')), false);
  event('turn.finished', 'aborted');
  assert.equal(await drainNative(opts), 0);
  assert.equal(sent.length, 1);
});

test('a rejected native turn backs off across drains while later Desktop turns still export', async t => {
  const { opts, sid, now, config } = await lab(t);
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  const complete = (turnId, status) => {
    for (const type of ['turn.started', 'turn.finished']) {
      assert.equal(observeDesktop({ sessionId: sid, turnId, type, status }, { ...opts, now: clock }), true);
    }
  };
  complete('first', 'aborted');
  clock++;
  complete('second', 'finished');
  const filename = join(dirname(opts.ingestConfig), 'native', bindingAt(opts.ingestConfig).key + '.sqlite');
  const withLedger = operation => {
    const db = new DatabaseSync(filename);
    try { return operation(db); } finally { db.close(); }
  };
  // An upgraded Beta ledger can already contain pending turns.
  withLedger(db => db.exec('DROP TABLE IF EXISTS delivery_retries'));
  const attempts = [];
  let rejecting = true;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === config.base_url + '/openapi/v1/ingest-tokens') {
      const claims = { v: 2, sp: config.space_id, aid: config.agent_uuid, ap: 'MiniMaxCode', u: 'fixture-user' };
      const token = Buffer.from(JSON.stringify(claims)).toString('base64url') + '.fixture';
      return Response.json({ code: 0, data: { ...config, token, expires_in: 120 } });
    }
    assert.equal(url, config.endpoint + '/v1/traces');
    const spans = JSON.parse(options.body).resourceSpans[0].scopeSpans[0].spans;
    const root = attrs(spans[0]);
    attempts.push(root['agentic.turn.id']);
    if (root['agentic.turn.id'] === 'first') {
      if (rejecting) return new Response(null, { status: 413 });
      assert.equal(root['error.type'], 'cancelled');
      assert.equal(spans.length, 1);
    }
    return Response.json({});
  });
  const drain = () => drainNative({ ...opts, send: undefined });
  assert.ok(await drain() > 0);
  assert.deepEqual(attempts, ['first', 'second']);

  const retry = () => withLedger(db =>
    db.prepare('SELECT attempts,next_ms FROM delivery_retries WHERE session=? AND turn=?').get(sid, 'first'));
  const firstDelay = retry().next_ms - clock;
  assert.ok(firstDelay > 0);
  assert.equal(retry().attempts, 1);
  complete('third', 'finished');
  await drain();
  assert.deepEqual(attempts, ['first', 'second', 'third']);
  clock = retry().next_ms;
  await Promise.all([drain(), drain()]);
  assert.deepEqual(attempts, ['first', 'second', 'third', 'first']);
  assert.equal(retry().attempts, 2);
  assert.ok(retry().next_ms - clock > firstDelay);

  rejecting = false;
  clock = retry().next_ms;
  await Promise.all([drain(), drain()]);
  assert.equal(await drain(), 0);
  assert.deepEqual(attempts, ['first', 'second', 'third', 'first', 'first']);
  assert.equal(retry(), undefined);
});

test('the launcher owns its observed turn even when MiniMax strips the launcher environment variable', async t => {
  const { opts, sid, tid, sent, hook, setHostState } = await lab(t);
  const launcher = { ...opts, binding: bindingAt(opts.ingestConfig, true), collectionMode: 'privacy' };
  hook('UserPromptSubmit');
  claimLauncherTurn(launcher, sid, tid);
  await setHostState('completed');
  assert.equal(await drainNative(opts), 1);
  assert.equal(sent.length, 0);
  const trace = { sessionId: sid, turnId: tid, traceId: 'launcher_trace' };
  assert.equal(await exportLauncherTurn(trace, launcher, 'privacy'), true);
  hook('Stop');
  assert.equal(await drainNative(opts), 0);
  assert.equal(await exportLauncherTurn(trace, launcher, 'privacy'), false);
  assert.deepEqual(sent, [trace]);
});

test('a worker that lost its turn lease cannot post or postpone a replacement delivery', async t => {
  const { opts, now, event } = await lab(t);
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  event('turn.started');
  event('turn.finished', 'finished');
  const first = Promise.withResolvers();
  const replacement = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let oldAuthorized;
  const previous = drainNative({ ...opts, send: async (_trace, _path, authorized) => {
    first.resolve();
    await resume.promise;
    oldAuthorized = authorized();
    throw new Error('Stale worker');
  } });
  await first.promise;
  clock += 31000;
  const current = drainNative({ ...opts, send: async (_trace, _path, authorized) => {
    replacement.resolve();
    await finish.promise;
    assert.equal(authorized(), true);
  } });
  await replacement.promise;
  resume.resolve();
  const previousResult = await previous.finally(() => finish.resolve());
  assert.equal(await current, 0);
  assert.ok(previousResult > 0);
  assert.equal(oldAuthorized, false);
  assert.equal(await drainNative(opts), 0);
});

test('a terminal ledger row without a usable trace does not keep a worker polling', async t => {
  const { opts, event, sent } = await lab(t);
  event('turn.started');
  event('turn.finished', 'finished');
  const db = new DatabaseSync(join(dirname(opts.ingestConfig), 'native', bindingAt(opts.ingestConfig).key + '.sqlite'));
  try { db.exec("UPDATE turns SET first_ms='unknown'"); } finally { db.close(); }
  assert.equal(await drainNative(opts), 0);
  assert.deepEqual(sent, []);
});

test('rotating or removing a grant does not export the previous installation’s pending turn', async t => {
  const { opts, config, sent, event } = await lab(t);
  event('turn.started');
  event('turn.finished', 'finished');
  await writeFile(opts.ingestConfig, JSON.stringify({ ...config, agent_credential: 'new' }));
  assert.equal(await drainNative(opts), 0);
  await rm(opts.ingestConfig);
  assert.equal(event('turn.started'), false);
  assert.deepEqual(sent, []);
});

test('a changed grant rejects a claimed launcher turn and late native and Desktop events', async t => {
  const { opts, sid, tid, sent, event, hook, config } = await lab(t);
  const launcher = { ...opts, binding: bindingAt(opts.ingestConfig, true), collectionMode: 'full' };
  assert.equal(claimLauncherTurn(launcher, sid, tid), true);
  await writeFile(opts.ingestConfig, JSON.stringify({ ...config, space_id: 'next-space', agent_credential: 'next-grant' }));
  assert.equal(launcherMode(launcher, sid, tid), undefined);
  assert.equal(await exportLauncherTurn({ sessionId: sid, turnId: tid }, launcher, 'full'), false);
  assert.equal(event('turn.started'), false);
  assert.equal(hook('Stop'), false);
  assert.equal(event('turn.finished', 'finished'), false);
  assert.equal(await drainNative(opts), 0);
  assert.deepEqual(sent, []);
  const next = { sessionId: sid, turnId: 'next' };
  assert.equal(observeDesktop({ ...next, type: 'turn.started' }, opts), true);
  assert.equal(observeDesktop({ ...next, type: 'turn.finished', status: 'finished' }, opts), true);
  await drainNative(opts);
  assert.deepEqual(sent.map(trace => trace.turnId), ['next']);
});

test('a saved privacy downgrade prevents an in-flight launcher from delivering a Full payload', async t => {
  const { opts, sid, tid, sent, config } = await lab(t);
  await writeFile(opts.ingestConfig, JSON.stringify({ ...config, collection_mode: 'full' }));
  const launcher = { ...opts, binding: bindingAt(opts.ingestConfig, true), collectionMode: 'full' };
  assert.equal(claimLauncherTurn(launcher, sid, tid), true);
  await writeFile(opts.ingestConfig, JSON.stringify(config));
  assert.equal(launcherMode(launcher, sid, tid), 'privacy');
  const trace = { sessionId: sid, turnId: tid };
  assert.equal(await exportLauncherTurn(trace, launcher, 'full'), false);
  assert.deepEqual(sent, []);
  assert.equal(await exportLauncherTurn(trace, launcher, 'privacy'), true);
});

test('a Privacy observation for a launcher-owned turn constrains its final delivery', async t => {
  const { opts, sid, tid, sent, config, hook } = await lab(t);
  await writeFile(opts.ingestConfig, JSON.stringify({ ...config, collection_mode: 'full' }));
  const launcher = { ...opts, binding: bindingAt(opts.ingestConfig, true), collectionMode: 'full' };
  assert.equal(claimLauncherTurn(launcher, sid, tid), true);
  const saved = process.env.AIVISION_COLLECTION_MODE;
  try {
    process.env.AIVISION_COLLECTION_MODE = 'privacy';
    hook('Stop');
  } finally {
    if (saved === undefined) delete process.env.AIVISION_COLLECTION_MODE;
    else process.env.AIVISION_COLLECTION_MODE = saved;
  }
  assert.equal(launcherMode(launcher, sid, tid), 'privacy');
  assert.equal(await exportLauncherTurn({ sessionId: sid, turnId: tid }, launcher, 'full'), false);
  assert.deepEqual(sent, []);
});

test('the first post-upgrade observation preserves earlier Beta grant ownership', async t => {
  const { opts, sid, tid, now, config, event, sent } = await lab(t);
  const dir = join(dirname(opts.ingestConfig), 'native');
  await mkdir(dir);
  const binding = bindingAt(opts.ingestConfig);
  const old = new DatabaseSync(join(dir, binding.key + '.sqlite'));
  try {
    old.exec('CREATE TABLE turns(session TEXT, turn TEXT, seen_ms INTEGER)');
    old.prepare('INSERT INTO turns VALUES (?,?,?)').run(sid, tid, now);
  } finally { old.close(); }
  await writeFile(opts.ingestConfig, JSON.stringify({ ...config, agent_credential: 'fixture-rotated' }));
  assert.equal(event('turn.started'), false);
  assert.equal(event('turn.finished', 'finished'), false);
  assert.equal(await drainNative(opts), 0);
  assert.deepEqual(sent, []);
});

test('native Privacy overrides persist across callbacks and worker restarts', async t => {
  const { opts, config, event, hook, history, tid, now, sent } = await lab(t);
  await writeFile(opts.ingestConfig, JSON.stringify({ ...config, collection_mode: 'full' }));
  await writeFile(history, JSON.stringify({ turn_id: tid, message_id: 'user', message: {
    role: 'user', timestamp: now, content: 'private fixture prompt',
  } }));
  const saved = process.env.AIVISION_COLLECTION_MODE;
  try {
    process.env.AIVISION_COLLECTION_MODE = 'full';
    assert.equal(event('turn.started'), true);
    process.env.AIVISION_COLLECTION_MODE = ' Privacy ';
    assert.equal(hook('Stop'), true);
    process.env.AIVISION_COLLECTION_MODE = 'full';
    event('turn.finished', 'finished');
    await drainNative(opts);
    const root = sent[0].request.resourceSpans[0].scopeSpans[0].spans[0];
    assert.equal(attrs(root)['agentic.collection.mode'], 'privacy');
    assert.ok(!JSON.stringify(sent).includes('private fixture prompt'));
  } finally {
    if (saved === undefined) delete process.env.AIVISION_COLLECTION_MODE;
    else process.env.AIVISION_COLLECTION_MODE = saved;
  }
});

test('resolves a non-default active profile from the host-owned Hook data directory', () => {
  const custom = join(tmpdir(), 'custom profile');
  const data = join(custom, 'v2', 'plugin-data', 'hooks', 'aivision-minimax');
  assert.equal(nativeProfile({ PLUGIN_DATA: data }, join(tmpdir(), 'cache', 'plugin')), custom);
  assert.equal(nativeProfile({ PLUGIN_DATA: join(custom, 'other-layout') }, join(custom, 'cache', 'plugin')), undefined);
});

test('launcher keeps supporting legacy SpaceKey installs without authorizing native collection', async t => {
  const { opts, config, sid, tid, hook } = await lab(t);
  const { base_url, endpoint, space_id, agent_uuid } = config;
  await writeFile(opts.ingestConfig, JSON.stringify({ base_url, endpoint, space_id, agent_uuid, space_key: 'fixture-only' }));
  const launcher = { profile: opts.profile, ingestConfig: opts.ingestConfig,
    binding: bindingAt(opts.ingestConfig, true), collectionMode: 'privacy' };
  assert.equal(hook('UserPromptSubmit'), false);
  assert.equal(await drainNative(opts), 0);
  assert.equal(claimLauncherTurn(launcher, sid, tid), true);
  const token = Buffer.from(JSON.stringify({ v: 2, sp: space_id, aid: agent_uuid, ap: 'MiniMaxCode', u: 'fixture-actor' })).toString('base64url') + '.fixture';
  const targets = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    targets.push([url, options.headers.Authorization]);
    if (url === base_url + '/openapi/v1/ingest-tokens') {
      return Response.json({ code: 0, data: { token, space_id, agent_uuid, endpoint, expires_in: 120 } });
    }
    return Response.json({});
  });
  const events = ['turn.started', 'turn.completed'].map((type, timestampMs) => (
    { type, timestampMs, schemaVersion: 1, sessionId: sid, turnId: tid }
  ));
  const trace = buildTrace({ events, collectionMode: 'privacy' });
  assert.equal(await exportLauncherTurn(trace, launcher, 'privacy'), true);
  assert.deepEqual(targets, [[base_url + '/openapi/v1/ingest-tokens', 'Bearer fixture-only'], [endpoint + '/v1/traces', 'Bearer ' + token]]);
});

test('unknown host schema leaves the turn pending and releases the worker without an inferred outcome', async t => {
  const { opts, sent, now } = await lab(t);
  observeHook({ hook_event_name: 'UserPromptSubmit', session_id: 's', turn_id: 't' }, { ...opts, now: now - 31000 });
  observeHook({ hook_event_name: 'Stop', session_id: 's', turn_id: 't' }, { ...opts, now: now - 31000 });
  assert.equal(await drainNative(opts), 0);
  assert.deepEqual(sent, []);
  observeDesktop({ type: 'turn.finished', status: 'finished', sessionId: 's', turnId: 't' }, opts);
  assert.equal(await drainNative(opts), 0);
  assert.equal(sent[0].status, 'succeeded');
});

test('a desktop terminal notification waits for a known active host transaction', async t => {
  const { opts, sent, event, setHostState } = await lab(t);
  await setHostState('accepted');
  assert.equal(event('turn.finished', 'finished'), false);
  event('turn.started');
  event('turn.finished', 'finished');
  assert.equal(await drainNative(opts), 1);
  assert.equal(sent.length, 0);
  await setHostState('completed');
  assert.equal(await drainNative(opts), 0);
  assert.equal(sent.length, 1);
});

test('matches host model durations by tool identity even if the display projection names the next response', async () => {
  const { hostModelTimings } = await import('../native-store.mjs');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE local_runtime_message_rows(session_id TEXT,turn_id TEXT,role TEXT,data_json TEXT)');
    const add = (canonical, ids, duration) => db.prepare('INSERT INTO local_runtime_message_rows VALUES(?,?,?,?)')
      .run('session', 'turn', 'assistant', JSON.stringify({ canonical_message_id: canonical,
        tool_calls: ids.map(tool_call_id => ({ tool_call_id })), usage: { request_duration_ms: duration } }));
    add('second', ['first-tool'], 89);
    add(null, ['second-tool'], 21);
    add('final', [], 55);
    add('duplicate', [], 4);
    add('duplicate', [], 12);
    const rows = [['first', 'first-tool'], ['second', 'second-tool'], ['final'], ['duplicate'], ['unmatched']].map(([message_id, id]) =>
      ({ turn_id: 'turn', message_id, message: { role: 'assistant', content: id ? [{ type: 'toolCall', id }] : [] } }));
    const data = hostModelTimings(db, 'session', 'turn', rows);
    assert.deepEqual(data.map(event => [event.messageId, event.requestDurationMs]), [['first', 89], ['second', 21], ['final', 55]]);
  } finally { db.close(); }
});
