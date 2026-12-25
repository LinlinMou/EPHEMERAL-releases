#!/usr/bin/env node
/**
 * Prepare an Electron app directory with a validated app.asar and complete ws
 * dependency, then let electron-builder package that directory.
 *
 * Usage from release/bridge-desktop: node ../scripts/build-bridge-package.mjs <win|linux> <version>
 */
import { cp, mkdtemp, mkdir, rm, copyFile, stat, readFile, rename } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(scriptDir, '..', '..');
const desktop = path.join(repo, 'release', 'bridge-desktop');
const asar = createRequire(import.meta.url)(path.join(desktop, 'node_modules', '@electron', 'asar'));
const mode = process.argv[2];
const version = process.argv[3] || '1.4.6';
if (!['win', 'linux'].includes(mode)) throw new Error('Usage: build-bridge-package.mjs <win|linux> <version>');

const sourcePackage = JSON.parse(await readFile(path.join(desktop, 'package.json'), 'utf8'));
if (sourcePackage.version !== version) throw new Error(`package version ${sourcePackage.version} does not match ${version}`);
const wsPackage = JSON.parse(await readFile(path.join(desktop, 'node_modules', 'ws', 'package.json'), 'utf8'));
if (wsPackage.version !== '8.18.3') throw new Error(`unexpected ws runtime version ${wsPackage.version}`);

const platformDir = mode === 'win' ? 'windows-bridge' : 'linux-bridge';
const platform = path.join(repo, 'release', platformDir);
const outputDir = path.join(platform, `dist-v${version}`);
const expectedOutputDir = path.resolve(platform, `dist-v${version}`);
if (path.resolve(outputDir) !== expectedOutputDir || !expectedOutputDir.startsWith(path.resolve(platform) + path.sep)) {
  throw new Error('unsafe output directory');
}
const appDir = path.join(outputDir, mode === 'win' ? 'win-unpacked' : 'linux-unpacked');
const expectedAppDir = path.resolve(outputDir, mode === 'win' ? 'win-unpacked' : 'linux-unpacked');
if (path.resolve(appDir) !== expectedAppDir || !expectedAppDir.startsWith(expectedOutputDir + path.sep)) {
  throw new Error('unsafe app directory');
}
await mkdir(outputDir, { recursive: true });

// Build app.asar using fs.cp rather than shell wildcard copies, which can create
// an empty node_modules/ws directory on Windows PowerShell.
const staging = path.join(outputDir, `pack-staging-${version}`);
const appArchive = path.join(outputDir, `app-${version}.asar`);
await rm(staging, { recursive: true, force: true });
await rm(appArchive, { force: true });
await mkdir(staging, { recursive: true });
await cp(path.join(desktop, 'src'), path.join(staging, 'src'), { recursive: true });
await cp(path.join(desktop, 'node_modules', 'ws'), path.join(staging, 'node_modules', 'ws'), { recursive: true });
await cp(path.join(desktop, 'package.json'), path.join(staging, 'package.json'));
await execFileAsync(process.execPath, [path.join(desktop, 'node_modules', '@electron', 'asar', 'bin', 'asar.js'), 'pack', staging, appArchive]);

if (mode === 'win') {
  await rm(appDir, { recursive: true, force: true });
  await cp(path.join(desktop, 'node_modules', 'electron', 'dist'), appDir, { recursive: true });
  await rename(path.join(appDir, 'electron.exe'), path.join(appDir, '栖鸟桥.exe'));
} else {
  // Reuse the pinned Electron Linux runtime from the previous stable desktop
  // release; only application source/ASAR and assets change here.
  const templateDir = path.join(platform, 'dist-v1.3.2', 'linux-unpacked');
  await stat(path.join(templateDir, 'qiniao-bridge'));
  await rm(appDir, { recursive: true, force: true });
  await cp(templateDir, appDir, { recursive: true });
}

const resources = path.join(appDir, 'resources');
await mkdir(resources, { recursive: true });
await copyFile(appArchive, path.join(resources, 'app.asar'));
await cp(path.join(desktop, 'assets'), path.join(resources, 'assets'), { recursive: true });

if (mode === 'win') {
  const appExe = path.join(appDir, '栖鸟桥.exe');
  await stat(appExe);
  const rcedit = path.join(repo, 'release', 'windows', 'build', 'rcedit-override', 'rcedit-x64.exe');
  await stat(rcedit);
  // Use an ASCII-only temp path for rcedit.exe, then atomically copy the edited
  // bytes back; the app's Unicode install path remains untouched.
  const temp = await mkdtemp(path.join(os.tmpdir(), 'qiniao-rcedit-'));
  try {
    const tempExe = path.join(temp, 'bridge.exe');
    const tempIcon = path.join(temp, 'icon.ico');
    await copyFile(appExe, tempExe);
    // Keep both rcedit inputs on the ASCII-only temp path. electron-builder's own
    // icon step is disabled for this prepackaged pipeline (signAndEditExecutable=false),
    // so the icon must be embedded here or the exe keeps Electron's default atom.
    await copyFile(path.join(desktop, 'assets', 'icon.ico'), tempIcon);
    await execFileAsync(rcedit, [tempExe,
      '--set-icon', tempIcon,
      '--set-version-string', 'FileVersion', version,
      '--set-version-string', 'ProductVersion', `${version}.0`,
      '--set-version-string', 'ProductName', '栖鸟桥',
      '--set-version-string', 'FileDescription', '栖鸟桥',
      '--set-version-string', 'CompanyName', 'QiNiao',
      '--set-version-string', 'LegalCopyright', 'Copyright © 2026 QiNiao',
      '--set-version-string', 'InternalName', '栖鸟桥',
      '--set-version-string', 'OriginalFilename', '栖鸟桥.exe']);
    await copyFile(tempExe, appExe);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const verifier = path.join(scriptDir, 'verify-bridge-package.mjs');
await execFileAsync(process.execPath, [verifier, path.join(resources, 'app.asar')]);
console.log(`Prepared ${mode} app directory for v${version}: ${appDir}`);
