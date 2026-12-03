import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { protectWindowsDir } from '../miniapp/node/private-dir.mjs';

test('new Desktop credentials inherit a user-only NTFS ACL, including after the activation hard link', {
  skip: process.platform !== 'win32',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aiv-minimax-acl-'));
  try {
    const stage = join(root, "Test ' folder");
    const active = join(root, 'profile');
    await mkdir(stage);
    await mkdir(active);
    await protectWindowsDir(stage, ['pending-binding.json']);
    await protectWindowsDir(active, ['ingest.json']);
    const pending = join(stage, 'pending-binding.json');
    const installed = join(active, 'ingest.json');
    await writeFile(pending, '{}', { flag: 'wx' });
    await link(pending, installed);
    await protectWindowsDir(stage, ['pending-binding.json']);
    await protectWindowsDir(active, ['ingest.json']);

    // Give a second principal explicit read access to the inert fixture and
    // verify that both names of the same file are rejected before secret I/O.
    const program = `
      $ErrorActionPreference = 'Stop'
      $file = [IO.FileInfo]::new($env:AIVISION_FIXTURE_FILE)
      $acl = $file.GetAccessControl()
      $everyone = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($everyone,'Read','Allow'))
      $file.SetAccessControl($acl)
    `;
    const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    await promisify(execFile)(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', program],
      { env: { ...process.env, AIVISION_FIXTURE_FILE: pending } });
    await assert.rejects(protectWindowsDir(active, ['ingest.json']), /private NTFS/);
    await assert.rejects(protectWindowsDir(stage, ['pending-binding.json']), /private NTFS/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
