#!/usr/bin/env node
/**
 * Validate a packaged Electron app contains the runtime ws dependency and can
 * load the bridge relay entrypoint. Usage: node verify-bridge-package.mjs <app.asar>
 */
import { createRequire } from 'node:module';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const asar = require('../bridge-desktop/node_modules/@electron/asar');
const archive = process.argv[2];
if (!archive) throw new Error('Usage: node verify-bridge-package.mjs <app.asar>');

const rawEntries = asar.listPackage(archive);
const entries = rawEntries.map((entry) => entry.replace(/\\/g, '/').replace(/^\/+/, ''));
const requiredEntries = [
  'src/main/index.js',
  'src/shared/relay.js',
  'src/shared/localMedia.js',
  'node_modules/ws/index.js',
  'node_modules/ws/package.json',
  'node_modules/ws/lib/websocket.js',
];
const archiveEntry = (normalized) => {
  const index = entries.indexOf(normalized);
  if (index < 0) throw new Error(`Packaged app is missing ${normalized}`);
  return rawEntries[index];
};
for (const entry of requiredEntries) archiveEntry(entry);

const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-package-check-'));
try {
  // The ASAR API exposes Windows-style entry names on Windows. Extract first,
  // then read through native paths to validate both contents and require.resolve.
  await asar.extractAll(archive, tempRoot);
  const wsPackage = JSON.parse(await readFile(path.join(tempRoot, 'node_modules', 'ws', 'package.json'), 'utf8'));
  if (wsPackage.version !== '8.18.3') throw new Error(`Unexpected packaged ws version: ${wsPackage.version}`);
  const relaySource = await readFile(path.join(tempRoot, 'src', 'shared', 'relay.js'), 'utf8');
  if (!relaySource.includes("require('ws')")) throw new Error('Relay does not contain the expected ws runtime import');
  const localMediaSource = await readFile(path.join(tempRoot, 'src', 'shared', 'localMedia.js'), 'utf8');
  for (const marker of ['upload_group_file', 'send_online_file', 'resolveLocalFile', 'MAX_ACTION_MEDIA_BYTES']) {
    if (!localMediaSource.includes(marker)) throw new Error(`Packaged local-media adapter misses ${marker}`);
  }
  const runtimeRequire = createRequire(path.join(tempRoot, 'src', 'shared', 'relay.js'));
  const ws = runtimeRequire('ws');
  if (typeof ws.WebSocket !== 'function' && typeof ws !== 'function') throw new Error('Packaged ws module did not load');
  console.log(`OK ${archive}: ws ${wsPackage.version}, relay/local-media runtime imports verified`);
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}
