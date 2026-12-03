import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const launcher = fileURLToPath(new URL('../run.mjs', import.meta.url));

test('applies the same collection mode normalization and precedence as the installer', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'minimax-launcher-mode-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const configuration = join(profile, 'ingest.json');
  const host = join(profile, 'mcode.mjs');
  await writeFile(configuration, '{"collection_mode":"full"}', { mode: 0o600 });
  await writeFile(host, "console.log(process.argv[2] === '--version' ? '0.7.2' : 'invoked');\n");

  const env = { ...process.env, MINIMAX_DATA_DIR: profile, MINIMAX_CODE_COLLECTION_MODE: ' Privacy ' };
  delete env.AIVISION_COLLECTION_MODE;
  const args = [launcher, '--ingest-config', configuration, '--mcode', process.execPath,
    '--mcode-entry', host, '--', 'test'];
  const normalized = spawnSync(process.execPath, args, { env, encoding: 'utf8' });
  assert.equal(normalized.status, 0, normalized.stderr);
  assert.equal(normalized.stdout, 'invoked\n');

  const invalidOverride = spawnSync(process.execPath, args, {
    env: { ...env, AIVISION_COLLECTION_MODE: '' }, encoding: 'utf8',
  });
  assert.equal(invalidOverride.status, 1);
  assert.match(invalidOverride.stderr, /Invalid collection mode/);
});

async function pipedLauncher(t, hostScript) {
  const profile = await mkdtemp(join(tmpdir(), 'minimax-launcher-pipe-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const configuration = join(profile, 'ingest.json');
  const host = join(profile, 'mcode.mjs');
  const transport = join(profile, 'transport.mjs');
  const received = join(profile, 'received.json');
  await writeFile(configuration, JSON.stringify({
    collection_mode: 'privacy', agent_uuid: 'agent', space_id: 'space', agent_credential: 'fixture-credential',
    endpoint: 'http://fake.collector', base_url: 'http://fake.aiv',
  }), { mode: 0o600 });
  await writeFile(host, `if (process.argv[2] === '--version') {
  console.log('0.7.2');
  process.exit(0);
}
console.log('{"schemaVersion":1,"type":"turn.started","sessionId":"session","turnId":"turn"}');
${hostScript}`);
  await writeFile(transport, `import { writeFileSync } from 'node:fs';
globalThis.fetch = async (url, options) => {
  if (url === 'http://fake.aiv/openapi/v1/ingest-tokens') {
    const claims = { v: 2, sp: 'space', aid: 'agent', ap: 'MiniMaxCode', u: 'subject' };
    const token = Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature';
    return Response.json({ code: 0, data: { token, expires_in: 300,
      space_id: 'space', agent_uuid: 'agent', endpoint: 'http://fake.collector' } });
  }
  if (url !== 'http://fake.collector/v1/traces') throw new Error('Unexpected request');
  writeFileSync(${JSON.stringify(received)}, options.body);
  return Response.json({});
};
`);

  const env = { ...process.env, MINIMAX_DATA_DIR: profile, AIVISION_COLLECTION_MODE: 'privacy' };
  const child = spawn(process.execPath, ['--import', transport, launcher,
    '--ingest-config', configuration, '--mcode', process.execPath, '--mcode-entry', host, '--', 'test'], { env });
  t.after(() => child.kill('SIGKILL'));
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'close');
  async function verifyExport() {
    const [code] = await exited;
    assert.equal(code, 0, stderr);
    assert.match(stderr, /AI Vision Trace \w+ \(succeeded\)/);
    const payload = JSON.parse(await readFile(received, 'utf8'));
    const [root] = payload.resourceSpans[0].scopeSpans[0].spans;
    assert.equal(root.status.code, 1);
  }
  return { child, profile, verifyExport };
}

test('exports a complete trace when a stdout consumer closes after the first event', { timeout: 5_000 }, async t => {
  const { child, profile, verifyExport } = await pipedLauncher(t, `import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
while (!existsSync(join(process.env.MINIMAX_DATA_DIR, 'consumer-closed'))) await setTimeout(10);
console.log('{"schemaVersion":1,"type":"turn.completed","sessionId":"session","turnId":"turn"}');`);
  const [first] = await once(child.stdout, 'data');
  assert.match(first.toString(), /turn\.started/);
  child.stdout.destroy();
  await writeFile(join(profile, 'consumer-closed'), '');
  await verifyExport();
});

test('drains the terminal event and exports while a POSIX descendant holds host stdout', {
  skip: process.platform === 'win32', timeout: 15_000,
}, async t => {
  const descendant = `const { existsSync } = require('node:fs');
const { setTimeout: wait } = require('node:timers/promises');
(async () => {
  while (process.ppid === Number(process.argv[1])) await wait(10);
  console.log('{"schemaVersion":1,"type":"turn.completed","sessionId":"session","turnId":"turn"}');
  const deadline = Date.now() + 7000;
  while (existsSync(process.env.MINIMAX_DATA_DIR)) {
    if (Date.now() >= deadline) { console.log('pipe expired'); break; }
    await wait(50);
  }
})();`;
  const { child, verifyExport } = await pipedLauncher(t, `import { spawn } from 'node:child_process';
spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}, String(process.pid)],
  { stdio: ['ignore', 'inherit', 'ignore'] }).unref();`);
  let output = '';
  child.stdout.on('data', chunk => {
    output += chunk;
    if (chunk.toString().includes('turn.completed')) child.kill('SIGINT');
  });
  await verifyExport();
  assert.match(output, /turn\.completed/);
  assert.doesNotMatch(output, /pipe expired/);
});

test('managed Full survives the bare hook environment on a CLI grant in both event orders', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'minimax-launcher-hooks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const native = new URL('../native.mjs', import.meta.url).href;
  const store = new URL('../native-store.mjs', import.meta.url).href;
  const host = join(root, 'host.mjs');
  const transport = join(root, 'transport.mjs');
  await writeFile(host, `import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { observeHook } from ${JSON.stringify(native)};
import { bindingAt } from ${JSON.stringify(store)};
if (process.argv[2] === '--version') { console.log('0.7.2'); process.exit(0); }
// Stock mcode 0.7.2 invokes native hooks with an OS environment allowlist.
delete process.env.AIVISION_COLLECTION_MODE;
delete process.env.AIVISION_MINIMAX_LAUNCHER;
const profile=process.env.MINIMAX_DATA_DIR, ingestConfig=join(profile, 'ingest.json');
const turn=process.argv.at(-1), opts={ profile, ingestConfig, schedule:false };
const hook=hook_event_name=>observeHook({ hook_event_name, session_id:'session', turn_id:turn }, opts);
const stream=type=>console.log(JSON.stringify({ schemaVersion:1, type, timestampMs:10, sessionId:'session', turnId:turn }));
if (turn === 'hook-first') hook('UserPromptSubmit');
stream('turn.started');
const ledger = join(profile, 'native', bindingAt(ingestConfig).key + '.sqlite');
let owned=false;
for (let i=0; i<250 && !owned; i++) {
  await sleep(10);
  if (existsSync(ledger)) {
    const db = new DatabaseSync(ledger, { readOnly: true });
    try {
      // The file exists before the launcher has committed the first schema.
      db.exec('PRAGMA busy_timeout=2500');
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='turns'").get()) {
        owned = !!db.prepare('SELECT owner_pid FROM turns WHERE turn=?').get(turn)?.owner_pid;
      }
    } finally {
      db.close();
    }
  }
}
if (!owned) throw Error('Launcher did not claim the turn');
if (turn !== 'hook-first') hook('UserPromptSubmit');
const history=join(profile,'v2','sessions','2026','11','30','sample-session_'+Buffer.from('session').toString('base64url'),'messages.jsonl');
mkdirSync(dirname(history), { recursive:true });
writeFileSync(history, JSON.stringify({turn_id:turn,message_id:'user',message:{role:'user',timestamp:1,content:'fixture prompt'}}));
hook('Stop');
stream('turn.completed');`);
  await writeFile(transport, `import {writeFileSync} from 'node:fs';
globalThis.fetch=async (url,options)=>{
  if(url.endsWith('/ingest-tokens')) {
    const token=Buffer.from(JSON.stringify({v:2,sp:'space',aid:'agent',ap:'MiniMaxCode',u:'subject'})).toString('base64url')+'.fixture';
    return Response.json({code:0,data:{token,expires_in:300,space_id:'space',agent_uuid:'agent',endpoint:'https://collector.invalid'}});
  }
  writeFileSync(process.env.FIXTURE_RECEIPT,options.body);
  return Response.json({});
};`);
  for (const [order, desktop] of [['hook-first', false], ['launcher-first', false], ['desktop', true]]) {
    const config = join(root, 'ingest.json');
    await writeFile(config, JSON.stringify({ base_url: 'https://api.invalid', endpoint: 'https://collector.invalid',
      agent_uuid: 'agent', space_id: 'space', agent_credential: 'fixture-' + order, collection_mode: 'privacy',
      desktop_binding: desktop }));
    const receipt = join(root, order + '.json');
    const result = spawnSync(process.execPath, ['--import', transport, launcher, '--ingest-config', config,
      '--mcode', process.execPath, '--mcode-entry', host, '--', order], {
      encoding: 'utf8', timeout: 4500, env: { ...process.env, MINIMAX_DATA_DIR: root,
        AIVISION_COLLECTION_MODE: 'full', FIXTURE_RECEIPT: receipt },
    });
    assert.equal(result.status, 0, result.stderr);
    const payload = await readFile(receipt, 'utf8');
    const attrs = JSON.parse(payload).resourceSpans[0].resource.attributes;
    assert.equal(attrs.find(({ key }) => key === 'agentic.collection.mode').value.stringValue, desktop ? 'privacy' : 'full');
    assert.equal(payload.includes('fixture prompt'), !desktop);
  }
});
