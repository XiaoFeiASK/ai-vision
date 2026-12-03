import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

const source = new URL('./', import.meta.url);
const dist = new URL('dist/', source);
const manifestPath = '.minimax-plugin/plugin.json';
const manifest = JSON.parse(await readFile(new URL(manifestPath, source), 'utf8'));
const core = new URL(manifest.name + '/', dist);
const desktopName = manifest.name + '-desktop';
const desktop = new URL(desktopName + '/', dist);
const coreLib = new URL('lib/', core);
const desktopNode = new URL('miniapp/node/', desktop);
const json = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\n');

// mcode 0.7.2 skips a whole local plugin if its Mini App declares session.read.
// Separate host manifests keep the hooks discoverable in a shared profile.
for (const dir of [core, desktop]) {
  await rm(dir, { recursive: true, force: true });
  await mkdir(new URL('.minimax-plugin/', dir), { recursive: true });
  for (const name of ['icon.png', 'README.md', '../../../LICENSE']) {
    await copyFile(new URL(name, source), new URL(name.split('/').at(-1), dir));
  }
}
await mkdir(coreLib, { recursive: true });
await cp(new URL('miniapp/', source), new URL('miniapp/', desktop), { recursive: true });
await cp(new URL('hooks/', source), new URL('hooks/', core), { recursive: true });
await copyFile(new URL(manifestPath, source), new URL(manifestPath, core));
const { hooks, ...companion } = manifest;
await json(new URL(manifestPath, desktop), {
  ...companion, name: desktopName, displayName: 'Ant AI Vision for MiniMax Code (Beta)',
  description: 'Bind an Ant AI Vision space and authorize collection of local MiniMax Code conversations.',
  exampleQueries: ['Open Ant AI Vision to connect my local sessions.'],
});
const metadata = { name: manifest.name, version: manifest.version, private: true, type: 'module' };
await json(new URL('package.json', core), metadata);
await json(new URL('package.json', desktop), {
  ...metadata, name: desktopName, mcode: { schemaVersion: 2, miniApp: './miniapp/miniapp.json' },
});
await copyFile(new URL('run.mjs', source), new URL('index.js', dist));
for (const name of ['native.mjs', 'native-store.mjs', 'telemetry.mjs', 'history.mjs', 'ingest-auth.mjs']) {
  const input = new URL(name === 'ingest-auth.mjs' ? '../shared/' + name : name, source);
  await Promise.all([dist, coreLib, desktopNode].map(dir => copyFile(input, new URL(name, dir))));
}
