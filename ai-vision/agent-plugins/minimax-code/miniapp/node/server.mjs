import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { BindingError, bindings } from './binding.mjs';

export function desktopObserver(agent, record) {
  let controller;
  let state = 'off';
  let queue = Promise.resolve();
  function stop() {
    controller?.abort();
    controller = undefined;
    state = 'off';
  }
  function watch() {
    if (controller && state === 'observing') return;
    if (!agent?.observe) throw new BindingError('This client does not support session.read.');
    stop();
    const observer = new AbortController();
    controller = observer;
    state = 'observing';
    const onEvent = event => {
      if (!['turn.started', 'turn.finished'].includes(event.type)) return;
      // Avoid sending title, reply, user content or raw host diagnostics to the collector.
      const { type, sessionId, turnId, status, model } = event;
      queue = queue.then(() => {
        if (!observer.signal.aborted) return record({ type, sessionId, turnId, status, model });
      }).catch(() => { if (!observer.signal.aborted) state = 'event processing failed'; });
    };
    Promise.resolve().then(() => agent.observe({ all: true }, { signal: observer.signal, onEvent }))
      .catch(() => { if (!observer.signal.aborted) state = 'unavailable: check session.read permission'; })
      .finally(() => {
        if (controller === observer) {
          controller = undefined;
          if (state === 'observing') state = 'ended: reconnect to observe new turns';
        }
      });
  }
  return { watch, stop, state: () => state };
}

async function jsonBody(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json' ||
      request.headers['x-aivision-miniapp'] !== '1' || request.headers['sec-fetch-site'] === 'cross-site') {
    throw new BindingError('Use the Ant AI Vision page in MiniMax Code.');
  }
  const buffers = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 8192) throw new BindingError('Payload too large.');
    buffers.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(buffers).toString('utf8')); }
  catch { throw new BindingError('Expected JSON.'); }
}

// Desktop 3.1.19 runs a snapshot in a temporary package directory and strips
// profile environment variables. Accept only the verified plugin-owned layout;
// an unknown future layout must not silently bind a different user's profile.
export function desktopProfile(context) {
  const pluginId = 'aivision-minimax-desktop';
  const data = context.dataDir;
  const liveboards = dirname(data);
  const pluginData = dirname(liveboards);
  const versionRoot = dirname(pluginData);
  if (isAbsolute(data) && basename(data) === pluginId && basename(liveboards) === 'liveboards' &&
      basename(pluginData) === 'plugin-data' && basename(versionRoot) === 'v2') return dirname(versionRoot);
  const root = context.pluginRoot;
  if (isAbsolute(root) && basename(root) === pluginId && basename(dirname(root)) === 'plugins') {
    return dirname(dirname(root));
  }
  throw new BindingError('Unsupported MiniMax Desktop profile layout.');
}

export async function start(context) {
  const { nativeConfigPath, observeDesktop } = await import('./native.mjs');
  const profile = desktopProfile(context);
  const ingestConfig = nativeConfigPath(profile);
  const store = bindings({ profile, ingestConfig, dataDir: context.dataDir });
  const observer = desktopObserver(context.agent, event => observeDesktop(event, { profile, ingestConfig }));
  const client = join(context.pluginRoot, 'miniapp', 'client');
  const assets = new Map([
    ['/dashboard', ['index.html', 'text/html; charset=utf-8']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
    ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ]);
  let busy = false;
  const server = createServer(async (req, res) => {
    const reply = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    try {
      const route = req.url;
      if (req.method === 'GET' && assets.has(route)) {
        const [name, type] = assets.get(route);
        const content = await readFile(join(client, name));
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'" });
        res.end(content);
        return;
      }
      if (route === '/status' && req.method === 'GET') {
        const status = await store.status();
        if (status.binding?.launcher_only) observer.stop();
        reply(200, { ...status, observer: observer.state() });
        return;
      }
      if (route === '/observer' && req.method === 'GET') {
        // Checking a live subscription does not require reading credentials or validating Windows ACLs.
        reply(200, { observer: observer.state() });
        return;
      }
      if (req.method !== 'POST' || !['/exchange', '/activate', '/discard', '/disconnect', '/observe'].includes(route)) {
        reply(404, { error: 'Not found.' });
        return;
      }
      const body = await jsonBody(req);
      if (busy) { reply(409, { error: 'Another binding action is in progress.' }); return; }
      busy = true;
      try {
        if (route === '/exchange') await store.exchange(body);
        if (route === '/activate') await store.activate();
        if (route === '/discard') await store.discard();
        if (route === '/disconnect') {
          observer.stop();
          await store.disconnect();
        }
        if (route === '/observe' || route === '/activate') {
          const { binding, pending } = await store.status();
          if (!binding || pending) throw new BindingError('Complete the Ant AI Vision binding first.');
          if (binding.launcher_only) {
            observer.stop();
            throw new BindingError('Desktop observation requires an Agent Market installation authorization.', 'launcher_only');
          }
          observer.watch();
        }
        reply(200, { ...await store.status(), observer: observer.state() });
      } finally { busy = false; }
    } catch (error) {
      reply(error instanceof BindingError ? 400 : 500,
        { code: error instanceof BindingError ? error.code : undefined,
          settings: error instanceof BindingError ? error.settings : undefined,
          error: error instanceof BindingError ? error.message : 'The operation failed. Check the connection and local file permissions, then retry.' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(context.listen.port, context.listen.host, () => { server.off('error', reject); resolve(); });
  });
  let closing;
  function dispose() {
    if (!closing) {
      observer.stop();
      context.signal.removeEventListener('abort', dispose);
      closing = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
    }
    return closing;
  }
  context.signal.addEventListener('abort', dispose, { once: true });
  if (context.signal.aborted) await dispose();
  return { dispose };
}
