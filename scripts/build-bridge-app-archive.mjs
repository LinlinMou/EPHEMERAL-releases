#!/usr/bin/env node
/**
 * Build and validate the Electron app.asar without relying on PowerShell wildcard
 * copying. This intentionally copies the production ws dependency as a complete
 * tree, then exercises Node's normal require resolver after extraction.
 *
 * Usage: node build-bridge-app-archive.mjs <output-dir> [version]
 */
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(?:[A-Za-z]:)/, (match) => match.slice(1)));
const repo = path.resolve(here, '..', '..');
const desktop = path.join(repo, 'release', 'bridge-desktop');
const output = path.resolve(process.argv[2] || path.join(repo, 'release', 'windows-bridge', 'dist-v1.4.5'));
const version = process.argv[3] || '1.4.5';
const stage = path.join(output, `pack-staging-${version}`);
const archive = path.join(output, `app-${version}.asar`);
const asarCli = path.join(desktop, 'node_modules', '@electron', 'asar', 'bin', 'asar.js');

const sourcePackage = JSON.parse(await readFile(path.join(desktop, 'package.json'), 'utf8'));
if (sourcePackage.version !== version) throw new Error(`package.json version ${sourcePackage.version} != ${version}`);
const wsPackage = JSON.parse(await readFile(path.join(desktop, 'node_modules', 'ws', 'package.json'), 'utf8'));
if (wsPackage.version !== '8.18.3') throw new Error(`unexpected ws version ${wsPackage.version}`);
await rm(stage, { recursive: true, force: true });
await rm(archive, { force: true });
await cp(path.join(desktop, 'src'), path.join(stage, 'src'), { recursive: true });
await cp(path.join(desktop, 'node_modules', 'ws'), path.join(stage, 'node_modules', 'ws'), { recursive: true });
await cp(path.join(desktop, 'package.json'), path.join(stage, 'package.json'));
await execFileAsync(process.execPath, [asarCli, 'pack', stage, archive]);

const asar = createRequire(import.meta.url)(path.join(desktop, 'node_modules', '@electron', 'asar'));
const rawEntries = asar.listPackage(archive);
const entries = rawEntries.map((entry) => entry.replace(/\\/g, '/').replace(/^\/+/, ''));
function archiveEntry(name) {
  const index = entries.indexOf(name);
  if (index < 0) throw new Error(`archive missing ${name}`);
  return rawEntries[index];
}
for (const name of [
  'src/main/index.js', 'src/shared/relay.js', 'src/shared/localMedia.js',
  'node_modules/ws/index.js', 'node_modules/ws/package.json', 'node_modules/ws/lib/websocket.js',
]) archiveEntry(name);
const temp = await mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-archive-'));
try {
  await asar.extractAll(archive, temp);
  const runtimeRequire = createRequire(path.join(temp, 'src', 'shared', 'relay.js'));
  const ws = runtimeRequire('ws');
  if (typeof ws.WebSocket !== 'function' && typeof ws !== 'function') throw new Error('ws require() validation failed');
  const relay = await import(pathToFileUrl(path.join(temp, 'src', 'shared', 'relay.js')));
  if (!relay.RelayManager) throw new Error('relay module validation failed');
} finally {
  await rm(temp, { recursive: true, force: true });
}
console.log(`OK ${archive}: copied complete ws@${wsPackage.version} and validated runtime imports`);

function pathToFileUrl(file) {
  const normalized = path.resolve(file).replace(/\\/g, '/');
  return `file://${normalized.startsWith('/') ? '' : '/'}${encodeURI(normalized)}`;
}
