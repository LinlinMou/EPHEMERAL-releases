'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const classic = require('../build/electron-builder.classic.cjs');

test('经典版构建配置：独立身份、运行时、输出目录与产物名', () => {
  assert.equal(classic.appId, 'com.qiniao.ephemeral.desktop.classic');
  assert.equal(classic.productName, '栖鸟 经典版');
  assert.equal(classic.extraMetadata.edition, 'classic');
  assert.equal(classic.extraMetadata.name, 'qiniao-desktop-classic');
  assert.equal(classic.electronVersion, '44.13.1');
  assert.ok(
    path.normalize(classic.electronDist).endsWith(
      path.join('run', 'electron-legacy', '44.13.1-ia32'),
    ),
    `默认 electronDist 应指向 legacy runtime：${classic.electronDist}`,
  );
  assert.equal(classic.directories.output, 'dist-classic');
  assert.equal(classic.win.target, undefined, '经典版目标由构建脚本显式指定，不继承 x64 target');
  assert.equal(classic.win.artifactName, 'qiniao-classic-${version}-portable.${ext}');
  assert.equal(classic.portable.artifactName, 'qiniao-classic-${version}-portable.${ext}');
  assert.equal(classic.nsis.artifactName, 'qiniao-classic-${version}-setup.${ext}');
  assert.deepEqual(classic.extraFiles, [{ from: 'licenses', to: 'licenses' }]);
  assert.deepEqual(classic.extraResources, [
    ...pkg.build.extraResources,
    { from: 'licenses', to: 'licenses' },
  ]);
  assert.deepEqual(classic.files, pkg.build.files);
});

test('Electron Legacy 许可证与来源声明随经典版打包，且运行时哈希写进构建脚本', () => {
  const license = fs.readFileSync(path.join(root, 'licenses', 'Electron-Legacy-LICENSE.md'), 'utf8');
  const notice = fs.readFileSync(path.join(root, 'licenses', 'Electron-Legacy-NOTICE.md'), 'utf8');
  const buildScript = fs.readFileSync(path.join(root, 'scripts', 'build-classic.cjs'), 'utf8');

  assert.match(license, /BSD 3-Clause License/);
  assert.match(license, /Alexander Frick/);
  assert.match(notice, /Alex313031\/electron-legacy/);
  assert.match(notice, /v44\.13\.1/);
  assert.ok(notice.includes('2babc330c38f3745b066ebe30d4a2288071a70ebed95e612a45b1f567810e061'));
  assert.ok(notice.includes('797d5fde179bf4d8f3dc5d5358afc06c2a25b80b982aa54de9a65f1590829bc5'));
  assert.ok(notice.includes('cc59f286beeda9b5461df4cea9c1097421550ed8d11101ab702fa4d4f91efe75'));
  assert.ok(buildScript.includes('797d5fde179bf4d8f3dc5d5358afc06c2a25b80b982aa54de9a65f1590829bc5'));
  assert.ok(buildScript.includes('cc59f286beeda9b5461df4cea9c1097421550ed8d11101ab702fa4d4f91efe75'));
  assert.ok(buildScript.includes('2babc330c38f3745b066ebe30d4a2288071a70ebed95e612a45b1f567810e061'));
});

test('经典版安装器：独立快捷方式/安装目录身份，不覆盖 x64 的栖鸟', () => {
  assert.equal(classic.nsis.oneClick, false);
  assert.equal(classic.nsis.perMachine, false);
  assert.equal(classic.nsis.allowToChangeInstallationDirectory, true);
  assert.equal(classic.nsis.createDesktopShortcut, false);
  assert.equal(classic.nsis.createStartMenuShortcut, true);
  assert.equal(classic.nsis.shortcutName, '栖鸟 经典版');
  assert.equal(classic.nsis.uninstallDisplayName, '栖鸟 经典版 ${version}');
  assert.equal(classic.nsis.include, 'installer.nsh');
  assert.equal(classic.nsis.artifactName, 'qiniao-classic-${version}-setup.${ext}');
  // 安装目录使用 package name（qiniao-desktop-classic），由 extraMetadata.name 控制。
  assert.notEqual(classic.extraMetadata.name, pkg.name);
});

test('x64 标准版 package.json build 配置保持原身份与 target', () => {
  assert.equal(pkg.build.appId, 'com.qiniao.ephemeral.desktop');
  assert.equal(pkg.build.productName, '栖鸟');
  assert.equal(pkg.build.directories.output, 'dist');
  assert.deepEqual(pkg.build.win.target, [{
    target: 'portable',
    arch: ['x64'],
  }]);
  assert.equal(pkg.build.win.artifactName, 'qiniao-${version}-portable.${ext}');
  assert.equal(pkg.build.portable.artifactName, 'qiniao-${version}-portable.${ext}');
  assert.equal(pkg.build.nsis.shortcutName, '栖鸟');
  assert.equal(pkg.build.nsis.uninstallDisplayName, '栖鸟 ${version}');
  assert.equal(pkg.build.nsis.artifactName, 'qiniao-${version}-setup.${ext}');
  assert.equal(pkg.build.nsis.include, 'installer.nsh');
});

test('installer.nsh 按 ${PRODUCT_NAME} 生成快捷方式，保留 x64 文案且不硬编码经典版冲突名', () => {
  const text = fs.readFileSync(path.join(root, 'build', 'installer.nsh'), 'utf8');
  assert.ok(text.includes('在桌面创建${PRODUCT_NAME}快捷方式'));
  assert.ok(text.includes('$SMPROGRAMS\\卸载${PRODUCT_NAME}.lnk'));
  assert.ok(text.includes('卸载${PRODUCT_NAME}'));
  assert.equal(text.includes('$SMPROGRAMS\\卸载栖鸟.lnk'), false);
  assert.equal(text.includes('在桌面创建栖鸟快捷方式'), false);
  // 标准版展开后仍是原来的文案：${PRODUCT_NAME} = 栖鸟。
  assert.equal('在桌面创建${PRODUCT_NAME}快捷方式'.replace('${PRODUCT_NAME}', '栖鸟'), '在桌面创建栖鸟快捷方式');
  assert.equal('卸载${PRODUCT_NAME}.lnk'.replace('${PRODUCT_NAME}', '栖鸟'), '卸载栖鸟.lnk');
});

test('经典版 afterPack 清理自定义运行时的 default_app.asar 与 version', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qiniao-classic-pack-'));
  try {
    fs.mkdirSync(path.join(temp, 'resources'));
    fs.writeFileSync(path.join(temp, 'resources', 'default_app.asar'), 'default');
    fs.writeFileSync(path.join(temp, 'version'), '44.13.1');
    await classic.afterPack({ appOutDir: temp });
    assert.equal(fs.existsSync(path.join(temp, 'resources', 'default_app.asar')), false);
    assert.equal(fs.existsSync(path.join(temp, 'version')), false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('经典版构建入口存在且不挂 predist 钩子', () => {
  assert.equal(pkg.scripts['dist:classic'], 'node scripts/build-classic.cjs');
  assert.equal(pkg.scripts['dist:classic:portable'], 'node scripts/build-classic.cjs --target portable');
  assert.equal(pkg.scripts['dist:classic:nsis'], 'node scripts/build-classic.cjs --target nsis');
  assert.equal(pkg.scripts['predist:classic'], undefined);
  assert.ok(fs.existsSync(path.join(root, 'scripts', 'build-classic.cjs')));
});
