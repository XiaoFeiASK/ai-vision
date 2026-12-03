import { link, lstat, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

import { protectWindowsDir } from './private-dir.mjs';

const desktopExchange = '/openapi/v1/agent-installations/desktop/exchange';

export class BindingError extends Error {
  constructor(message, code, settings) {
    super(message);
    this.code = code;
    this.settings = settings;
  }
}

function webUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new BindingError('Invalid Ant AI Vision URL.'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash) {
    throw new BindingError('Use HTTPS for Ant AI Vision, or HTTP on loopback, without credentials or query parameters.');
  }
  return url.href.replace(/\/$/, '');
}

export function parseGrant(grant) {
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  if (!uuid.test(grant?.agent_uuid) || !uuid.test(grant?.space_id) ||
      typeof grant.installation_token !== 'string' || !/^aiv-install-[A-Za-z0-9_-]{1,512}$/.test(grant.installation_token)) {
    throw new BindingError('Paste a fresh MiniMax Code desktop authorization from Agent Market.');
  }
  return { base_url: webUrl(grant.base_url), agent_uuid: grant.agent_uuid,
    space_id: grant.space_id, installation_token: grant.installation_token };
}

async function load(path) {
  try {
    if (!(await lstat(path)).isFile()) throw new BindingError('Invalid local binding file.');
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function post(base, path, bearer, body) {
  const response = await fetch(base + path, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    if (path === desktopExchange && response.status === 404) {
      throw new BindingError('Update Ant AI Vision to enable Desktop authorization.', 'desktop_exchange_unavailable');
    }
    if (path === desktopExchange && response.status === 409) {
      const reply = await response.json().catch(() => null);
      if (reply?.message === 'MINIMAX_DESKTOP_DESTINATIONS_UNAVAILABLE') {
        const fields = reply.data?.invalid_fields;
        const settings = [];
        if (Array.isArray(fields) && fields.includes('base_url')) settings.push('AIVISION_PUBLIC_BASE_URL');
        if (Array.isArray(fields) && fields.includes('endpoint')) settings.push('AIVISION_OTLP_INGEST_ENDPOINT');
        throw new BindingError('Check the Desktop authorization destinations.', 'desktop_destinations_unavailable', settings);
      }
    }
    const invalidGrant = path === desktopExchange && [401, 403].includes(response.status);
    throw new BindingError('Ant AI Vision rejected the request (HTTP ' + response.status + ').',
      invalidGrant ? 'invalid_installation_grant' : undefined);
  }
  const reply = await response.json();
  if (reply.code !== 0 || !reply.data) throw new BindingError('Ant AI Vision rejected the request.');
  return reply.data;
}

function publicBinding(config) {
  if (!config) return null;
  return {
    base_url: config.base_url, endpoint: config.endpoint, agent_uuid: config.agent_uuid,
    space_id: config.space_id, collection_mode: config.collection_mode,
    desktop: config.desktop_binding === true,
    launcher_only: !config.agent_credential && Boolean(config.space_key),
  };
}

export function bindings({ profile, ingestConfig, dataDir }) {
  const secretDir = join(dataDir, 'aivision-binding');
  const pending = join(secretDir, 'pending-binding.json');

  async function protectExisting() {
    if (process.platform !== 'win32') return;
    for (const [directory, names] of [[secretDir, ['pending-binding.json']], [dirname(ingestConfig), ['ingest.json']]]) {
      const entry = await lstat(directory).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (entry) await protectWindowsDir(directory, names);
    }
  }

  async function status() {
    await protectExisting();
    return { binding: publicBinding(await load(ingestConfig)), pending: publicBinding(await load(pending)) };
  }

  async function prepare() {
    // The Host owns dataDir. Write secret bytes there first, including on Windows
    // where a POSIX mode alone would not protect a newly created credential file.
    const base = await realpath(profile);
    const parent = join(base, 'aivision');
    const dir = join(parent, 'minimax-code');
    if (resolve(ingestConfig) !== join(resolve(profile), 'aivision', 'minimax-code', 'ingest.json')) {
      throw new BindingError('Unexpected MiniMax binding directory.');
    }
    for (const path of [parent, dir]) {
      try { await mkdir(path, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) {
        throw new BindingError('The binding directory must be a local directory without links.');
      }
    }
    await mkdir(secretDir, { recursive: true, mode: 0o700 });
    if (!(await lstat(secretDir)).isDirectory()) throw new BindingError('Invalid credential directory.');
    await protectExisting();
    if ((await lstat(secretDir)).dev !== (await lstat(dirname(ingestConfig))).dev) {
      throw new BindingError('The Mini App data and MiniMax profile must be on the same filesystem.');
    }
  }

  async function exchange(input) {
    const grant = parseGrant(input);
    await protectExisting();
    if (await load(ingestConfig) || await load(pending)) {
      throw new BindingError('A binding already exists. Review it before connecting another space.');
    }
    await prepare();
    const result = await post(grant.base_url, desktopExchange, grant.installation_token,
      { space_id: grant.space_id, agent_uuid: grant.agent_uuid });
    if (result.agent_product !== 'MiniMaxCode' || result.space_id !== grant.space_id ||
        result.agent_uuid !== grant.agent_uuid || !/^aiv-agent-[A-Za-z0-9_-]+$/.test(result.agent_credential ?? '')) {
      throw new BindingError('The returned credential is for a different Agent or space.');
    }
    const config = {
      base_url: grant.base_url, space_id: result.space_id, agent_uuid: result.agent_uuid,
      agent_credential: result.agent_credential, endpoint: webUrl(result.endpoint), config_dir: profile,
      agent: 'minimax-code', product: 'MiniMaxCode', collection_mode: 'privacy', desktop_binding: true,
    };
    const temporary = join(secretDir, randomUUID() + '.tmp');
    await writeFile(temporary, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
    try { await link(temporary, pending); } finally { await unlink(temporary); }
    return status();
  }

  async function unlinkPendingActivation() {
    // Activation links the pending credential into the shared profile. Another
    // installer can write the same contents in an independently owned file.
    try {
      const [ours, current] = await Promise.all([lstat(pending, { bigint: true }), lstat(ingestConfig, { bigint: true })]);
      if (ours.isFile() && ours.ino === current.ino && ours.dev === current.dev) await unlink(ingestConfig);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  async function activate() {
    await protectExisting();
    const config = await load(pending);
    if (!config) throw new BindingError('Request a binding before enabling collection.');
    await prepare();
    let existing = await load(ingestConfig);
    if (!existing) {
      // Atomic no-clobber installation. A hard link retains the protected file's
      // ACL on Windows and permissions on POSIX. Fail closed on unsuitable volumes.
      try { await link(pending, ingestConfig); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      existing = await load(ingestConfig);
    }
    if (existing?.agent_credential !== config.agent_credential || !existing.desktop_binding) {
      throw new BindingError('A different binding is active in this MiniMax profile.');
    }
    try {
      const result = await post(config.base_url, '/openapi/v1/agents/' + config.agent_uuid + '/installation-complete',
        config.agent_credential, {});
      if (result.space_id !== config.space_id || result.agent_uuid !== config.agent_uuid || result.status !== 1) {
        throw new BindingError('Ant AI Vision did not confirm this installation.');
      }
    } catch (error) {
      await unlinkPendingActivation();
      throw error;
    }
    await unlink(pending);
    return status();
  }

  async function disconnect() {
    await protectExisting();
    const active = await load(ingestConfig);
    if (active && !active.desktop_binding) throw new BindingError('Manage this existing binding from its installer.');
    if (active) await unlink(ingestConfig);
    await unlink(pending).catch(error => { if (error.code !== 'ENOENT') throw error; });
    return status();
  }

  async function discard() {
    await protectExisting();
    await unlinkPendingActivation();
    await unlink(pending).catch(error => { if (error.code !== 'ENOENT') throw error; });
    return status();
  }

  return { status, exchange, activate, disconnect, discard };
}
