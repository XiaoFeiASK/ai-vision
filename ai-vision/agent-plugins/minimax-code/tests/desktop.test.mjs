import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, link, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { bindings, parseGrant } from '../miniapp/node/binding.mjs';
import { desktopObserver, desktopProfile } from '../miniapp/node/server.mjs';
import { exportTrace } from '../telemetry.mjs';

const grant = {
  base_url: 'https://vision.example.test', agent_uuid: '126f2806-2211-4b2d-8067-8041139efe72',
  space_id: '8382ff8a-7811-4131-b5cb-da7886ed40f2', installation_token: 'aiv-install-fixture',
};
const credential = 'aiv-agent-fixture';
async function fixture(t) {
  const profile = await mkdtemp(join(tmpdir(), 'minimax-desktop-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const dataDir = join(profile, 'miniapp-data');
  await mkdir(dataDir, { mode: 0o700 });
  const ingestConfig = join(profile, 'aivision', 'minimax-code', 'ingest.json');
  const reopen = () => bindings({ profile, ingestConfig, dataDir });
  return { store: reopen(), reopen, ingestConfig, pending: join(dataDir, 'aivision-binding', 'pending-binding.json') };
}
const reply = data => Response.json({ code: 0, data });

// Exercise the shipped, dependency-free client with only the host surfaces it uses.
async function dashboard(fetch) {
  const nodes = new Map();
  function getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, { children: [], dataset: {}, focus() {} });
    return nodes.get(id);
  }
  const document = { documentElement: {}, hidden: false, getElementById, querySelectorAll: () => [] };
  let tick;
  const window = { setInterval(callback) { tick = callback; }, addEventListener() {} };
  const client = await readFile(new URL('../miniapp/client/app.js', import.meta.url), 'utf8');
  runInNewContext(client, { document, window, fetch, navigator: { language: 'en' }, AbortSignal, URL });
  await new Promise(resolve => setImmediate(resolve));
  return { node: getElementById, document, tick };
}

test('a visible connected panel follows the host observer and ignores a stale poll after disconnect', async () => {
  const connected = { binding: { desktop: true }, pending: null, observer: 'observing' };
  let observer = 'ended: reconnect to observe new turns';
  let slow;
  let reads = 0;
  const page = await dashboard(async path => {
    if (path === '/status') return Response.json(connected);
    if (path === '/disconnect') return Response.json({ binding: null, pending: null, observer: 'off' });
    assert.equal(path, '/observer');
    reads++;
    if (observer === 'delayed') return new Promise(resolve => { slow = resolve; });
    return Response.json({ observer });
  });
  assert.equal(page.node('observer').textContent, 'Observer active');
  page.document.hidden = true;
  await page.tick();
  assert.equal(reads, 0);
  page.document.hidden = false;
  await page.tick();
  assert.equal(page.node('observer').textContent, 'Observer stopped');
  assert.equal(page.node('observe').hidden, false);
  observer = 'delayed';
  const stale = page.tick();
  await page.tick();
  assert.equal(reads, 2);
  await page.node('disconnect').onclick();
  slow(Response.json({ observer: 'observing' }));
  await stale;
  assert.equal(page.node('new').hidden, false);
  assert.equal(page.node('observer').textContent, 'Observer stopped');
});

test('reopening the panel requires an explicit observer start only for a CLI-created binding', async () => {
  const starts = [];
  async function open(desktop) {
    return dashboard(async path => {
      if (path === '/observe') starts.push(desktop);
      return Response.json({ binding: { desktop }, pending: null, observer: path === '/observe' ? 'observing' : 'off' });
    });
  }
  for (let launch = 0; launch < 2; launch++) {
    const page = await open(false);
    assert.equal(page.node('observer').textContent, 'Observer off');
    assert.match(page.node('observer-help').textContent, /each time you open/);
    assert.equal(starts.length, launch);
    await page.node('observe').onclick();
    assert.equal(page.node('observer').textContent, 'Observer active');
  }
  const page = await open(true);
  assert.equal(page.node('observer').textContent, 'Observer active');
  assert.deepEqual(starts, [false, false, true]);
});

test('successful status retry clears the previous error when showing the authorization form', async () => {
  let attempts = 0;
  const page = await dashboard(async () => ++attempts === 1
    ? Response.json({ error: 'Temporary failure' }, { status: 503 })
    : Response.json({ binding: null, pending: null, observer: 'off' }));
  assert.equal(page.node('notice').textContent, 'Temporary failure');
  await page.node('retry').onclick();
  assert.equal(page.node('new').hidden, false);
  assert.equal(page.node('notice').hidden, true);
});

test('desktop authorization rejects cleartext remote grants and malformed scope before exchange', () => {
  assert.throws(() => parseGrant({ ...grant, base_url: 'http://vision.example.test' }));
  assert.throws(() => parseGrant({ ...grant, base_url: 'https://u:p@vision.example.test' }));
  assert.throws(() => parseGrant({ ...grant, agent_uuid: 'not-a-uuid' }));
  assert.equal(parseGrant({ ...grant, base_url: 'http://127.0.0.1:8000/' }).base_url, 'http://127.0.0.1:8000');
});

test('desktop keeps exchanged credentials private and confirms the shared binding only after consent', async t => {
  const { store, ingestConfig } = await fixture(t);
  let attempts = 0;
  let exchanges = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (url.endsWith('/exchange')) {
      exchanges++;
      assert.equal(options.headers.authorization, 'Bearer ' + grant.installation_token);
      assert.deepEqual(JSON.parse(options.body), { agent_uuid: grant.agent_uuid, space_id: grant.space_id });
      return reply({ ...grant, agent_credential: credential, agent_product: 'MiniMaxCode',
        endpoint: 'https://collector.example.test', token: 'ephemeral-fixture-token' });
    }
    assert.equal(url, grant.base_url + '/openapi/v1/agents/' + grant.agent_uuid + '/installation-complete');
    assert.equal(options.headers.authorization, 'Bearer ' + credential);
    if (++attempts === 1) return new Response('', { status: 503 });
    return reply({ status: 1, space_id: grant.space_id, agent_uuid: grant.agent_uuid });
  });
  const draft = await store.exchange(grant);
  assert.equal(draft.pending.endpoint, 'https://collector.example.test');
  assert.equal(draft.binding, null);
  assert.doesNotMatch(JSON.stringify(draft), /aiv-(agent|install)-fixture|ephemeral-fixture-token/);
  await assert.rejects(readFile(ingestConfig), { code: 'ENOENT' });
  await assert.rejects(store.activate(), /503/);
  await assert.rejects(readFile(ingestConfig), { code: 'ENOENT' });
  const installed = await store.activate();
  assert.equal(installed.binding.collection_mode, 'privacy');
  assert.equal(installed.pending, null);
  assert.equal(exchanges, 1);
  const file = await readFile(ingestConfig, 'utf8');
  assert.doesNotMatch(file, /aiv-install-fixture|ephemeral-fixture-token/);
  assert.equal(JSON.parse(file).agent_credential, credential);
  await store.disconnect();
  assert.equal((await store.status()).binding, null);
});

test('a rejected installation authorization can be replaced without leaving a pending binding', async t => {
  const { store } = await fixture(t);
  const exchange = t.mock.method(globalThis, 'fetch');
  for (const status of [401, 403]) {
    exchange.mock.mockImplementationOnce(async () => new Response('', { status }));
    await assert.rejects(store.exchange(grant), { code: 'invalid_installation_grant' });
    assert.deepEqual(await store.status(), { pending: null, binding: null });
  }
});

test('the Mini App retries the same grant after its desktop destination is corrected', async t => {
  const { store } = await fixture(t);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, grant.base_url + '/openapi/v1/agent-installations/desktop/exchange');
    assert.equal(options.headers.authorization, 'Bearer ' + grant.installation_token);
    if (++calls === 1) return new Response('', { status: 404 });
    if (calls === 2) return Response.json({ message: 'MINIMAX_DESKTOP_DESTINATIONS_UNAVAILABLE',
      data: { invalid_fields: ['endpoint'] } }, { status: 409 });
    return reply({ ...grant, agent_product: 'MiniMaxCode', agent_credential: credential, endpoint: 'https://collector.example.test' });
  });
  await assert.rejects(store.exchange(grant), { code: 'desktop_exchange_unavailable' });
  await assert.rejects(store.exchange(grant), { code: 'desktop_destinations_unavailable', settings: ['AIVISION_OTLP_INGEST_ENDPOINT'] });
  assert.deepEqual(await store.status(), { pending: null, binding: null });
  assert.equal((await store.exchange(grant)).pending.endpoint, 'https://collector.example.test');
  assert.equal(calls, 3);
});

test('the panel names the changed destination and keeps the authorization available for retry', async () => {
  const page = await dashboard(async path => path === '/status'
    ? Response.json({ binding: null, pending: null, observer: 'off' })
    : Response.json({ code: 'desktop_destinations_unavailable', settings: ['AIVISION_OTLP_INGEST_ENDPOINT'] }, { status: 400 }));
  page.node('grant').value = JSON.stringify(grant);
  page.node('grant').oninput();
  page.node('grant-form').onsubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(page.node('notice').textContent, /AIVISION_OTLP_INGEST_ENDPOINT/);
  assert.equal(page.node('grant').value, JSON.stringify(grant));
  assert.equal(page.node('exchange').disabled, false);
});

test('a desktop binding exports to the consented endpoint with an explicit default HTTPS port', async t => {
  const { store, ingestConfig } = await fixture(t);
  const endpoint = 'https://collector.example.test:443/ingest/';
  const claims = { v: 2, sp: grant.space_id, aid: grant.agent_uuid, ap: 'MiniMaxCode', u: 'fixture-user' };
  const token = Buffer.from(JSON.stringify(claims)).toString('base64url') + '.fixture';
  let refreshEndpoint;
  const exported = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/exchange')) {
      return reply({ ...grant, agent_credential: credential, agent_product: 'MiniMaxCode', endpoint });
    }
    if (url.endsWith('/installation-complete')) {
      return reply({ ...grant, status: 1 });
    }
    if (url.endsWith('/ingest-tokens')) {
      assert.equal(options.headers.Authorization, 'Bearer ' + credential);
      return reply({ ...grant, endpoint: refreshEndpoint, token, expires_in: 300 });
    }
    exported.push(url);
    assert.equal(options.headers.Authorization, 'Bearer ' + token);
    return Response.json({});
  });
  await store.exchange(grant);
  await store.activate();
  const trace = { request: { resourceSpans: [{ scopeSpans: [{ spans: [{ attributes: [] }] }] }] } };
  for (const changed of ['https://elsewhere.example.test/ingest', 'https://collector.example.test:8443/ingest',
    'https://collector.example.test/other']) {
    refreshEndpoint = changed;
    await assert.rejects(exportTrace(trace, ingestConfig), /authentication unavailable/);
  }
  assert.deepEqual(exported, []);
  refreshEndpoint = endpoint;
  await exportTrace(trace, ingestConfig);
  assert.deepEqual(exported, ['https://collector.example.test/ingest/v1/traces']);
});

test('desktop refuses to overwrite or disconnect an existing installer binding', async t => {
  const { store, ingestConfig } = await fixture(t);
  await mkdir(join(ingestConfig, '..'), { recursive: true });
  const existing = JSON.stringify({ agent_uuid: grant.agent_uuid, collection_mode: 'full' });
  await writeFile(ingestConfig, existing, { mode: 0o600 });
  await assert.rejects(store.exchange(grant), /already exists/);
  await assert.rejects(store.disconnect(), /installer/);
  assert.equal(await readFile(ingestConfig, 'utf8'), existing);
});

test('a SpaceKey profile shows launcher-only guidance until it is rebound with an Agent credential', async t => {
  const { store, ingestConfig } = await fixture(t);
  await mkdir(join(ingestConfig, '..'), { recursive: true });
  const config = { base_url: grant.base_url, space_id: grant.space_id, agent_uuid: grant.agent_uuid,
    endpoint: 'http://gateway.example.test/v1/traces', collection_mode: 'full' };
  await writeFile(ingestConfig, JSON.stringify({ ...config, space_key: 'fixture-private-space-key' }), { mode: 0o600 });
  const requests = [];
  async function open() {
    const data = await store.status();
    assert.doesNotMatch(JSON.stringify(data), /fixture-private-space-key|aiv-agent-fixture/);
    return dashboard(async path => {
      requests.push(path);
      return Response.json({ ...data, observer: 'off' });
    });
  }
  assert.equal((await store.status()).binding.launcher_only, true);
  const legacy = await open();
  assert.equal(legacy.node('launcher-only').hidden, false);
  assert.equal(legacy.node('config').hidden, true);
  assert.equal(legacy.node('new').hidden, true);
  await legacy.tick();
  await writeFile(ingestConfig, JSON.stringify({ ...config, agent_credential: credential }));
  assert.equal((await store.status()).binding.launcher_only, false);
  const scoped = await open();
  assert.equal(scoped.node('launcher-only').hidden, true);
  assert.equal(scoped.node('observe').hidden, false);
  assert.deepEqual(requests, ['/status', '/status']);
});

test('discarding a pending desktop authorization keeps a concurrently installed CLI binding', async t => {
  const { store, ingestConfig } = await fixture(t);
  t.mock.method(globalThis, 'fetch', async () => reply({
    ...grant, agent_product: 'MiniMaxCode', agent_credential: credential, endpoint: 'https://collector.example.test',
  }));
  assert.ok((await store.exchange(grant)).pending);
  const existing = JSON.stringify({ agent_uuid: grant.agent_uuid, collection_mode: 'full' });
  await writeFile(ingestConfig, existing, { mode: 0o600 });
  const status = await store.discard();
  assert.equal(status.pending, null);
  assert.equal(status.binding.collection_mode, 'full');
  assert.equal(await readFile(ingestConfig, 'utf8'), existing);
});

test('discard after restart rolls back only the hard link left by an interrupted activation', async t => {
  const { store, reopen, ingestConfig, pending } = await fixture(t);
  t.mock.method(globalThis, 'fetch', async () => reply({
    ...grant, agent_product: 'MiniMaxCode', agent_credential: credential, endpoint: 'https://collector.example.test',
  }));
  await store.exchange(grant);
  // An activation that exits before installation-complete has created these two names.
  await link(pending, ingestConfig);
  const recovered = reopen();
  assert.deepEqual(await recovered.discard(), { binding: null, pending: null });
  assert.deepEqual(await recovered.discard(), { binding: null, pending: null });

  await recovered.exchange(grant);
  // A separate installation can have exactly the same serialized credential.
  await copyFile(pending, ingestConfig);
  const previous = await recovered.status();
  assert.deepEqual(await reopen().discard(), { binding: previous.binding, pending: null });
});

test('all-session desktop observer delivers only correlated lifecycle, including user stop', async () => {
  let handlers;
  let subscriptions = 0;
  const received = [];
  const observer = desktopObserver({ observe(target, options) {
    assert.deepEqual(target, { all: true });
    subscriptions++;
    handlers = options;
    return new Promise(resolve => options.signal.addEventListener('abort', resolve));
  } }, event => received.push(event));
  observer.watch();
  observer.watch();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(subscriptions, 1);
  handlers.onEvent({ type: 'turn.started', sessionId: 's', turnId: 't', title: 'private' });
  handlers.onEvent({ type: 'message.committed', text: 'private full reply' });
  handlers.onEvent({ type: 'turn.finished', sessionId: 's', turnId: 't', status: 'aborted', text: 'private' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(received.map(e => [e.type, e.sessionId, e.turnId, e.status]), [
    ['turn.started', 's', 't', undefined], ['turn.finished', 's', 't', 'aborted'],
  ]);
  assert.doesNotMatch(JSON.stringify(received), /private/);
  observer.stop();
  assert.equal(handlers.signal.aborted, true);
  assert.equal(observer.state(), 'off');
});

test('restarting a failed desktop observer replaces its existing subscription', async () => {
  const observers = [];
  let fail = true;
  const observer = desktopObserver({ observe(_target, options) {
    observers.push(options);
    return new Promise(resolve => options.signal.addEventListener('abort', resolve));
  } }, () => { if (fail) throw new Error('Failed to record the event'); });
  observer.watch();
  await new Promise(resolve => setImmediate(resolve));
  const started = { type: 'turn.started', sessionId: 's', turnId: 't' };
  observers[0].onEvent(started);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(observer.state(), 'event processing failed');
  fail = false;
  observer.watch();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(observers[0].signal.aborted, true);
  assert.equal(observers.length, 2);
  observers[1].onEvent(started);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(observer.state(), 'observing');
  observer.stop();
});

test('signed Desktop runtime binds its active profile despite temporary package staging', () => {
  const profile = join(tmpdir(), 'isolated-mcode-profile');
  const pluginRoot = join(tmpdir(), 'mavis-miniapp-random', 'package');
  assert.equal(desktopProfile({ pluginRoot, dataDir: join(profile, 'v2', 'plugin-data', 'liveboards', 'aivision-minimax-desktop') }), profile);
  assert.equal(desktopProfile({ pluginRoot: join(profile, 'plugins', 'aivision-minimax-desktop'), dataDir: tmpdir() }), profile);
  assert.throws(() => desktopProfile({ pluginRoot, dataDir: tmpdir() }), /Unsupported/);
});
