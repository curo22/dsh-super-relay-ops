// 部署层回归：在临时目录里造一个"仿真 profile"，
// 断言处置矩阵（connect 只摘 bundles、guard/cn-fix 全退役）、junction 行为、回滚。
// 全程不碰真实 profile。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  plan, install, uninstall, rollback, listBackups, latestRestorePoint, ensureJunction,
  hashTree, resolveSource, LEGACY_POLICY, VENDOR_ENTRIES,
} from '../lib/deploy.mjs';
import { parseManifest, readRaw, listBundles, detectLegacy } from '../lib/manifest.mjs';

function tmpdir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `relay-ops-${tag}-`));
}

/** 造一个仿真 profile（manifest + node_modules/vendor 骨架）。 */
function fakeProfile(dir) {
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'vendor'), { recursive: true });
  const json = {
    name: 'desktop',
    dependencies: {
      '@local/dsh-whale-maid-preset': 'link:C:/Users/罗雨/新目录/whale-maid-bundle',
      'dsh-workbuddy-connect': '0.7.6',
      'dsh-wb400-guard': 'file:./vendor/dsh-wb400-guard',
    },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-workbuddy-connect', 'dsh-wb400-guard'] } },
  };
  const file = path.join(dir, 'package.json');
  fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`, 'utf8');
  // connect 必须是可解析的真实目录（合并包 patch 第二行要用它的 name）
  fs.mkdirSync(path.join(dir, 'node_modules', 'dsh-workbuddy-connect'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'dsh-workbuddy-connect', 'package.json'), '{"name":"dsh-workbuddy-connect"}');
  return file;
}

/** 造一个仿真产物源（含 test/ 以满足"先测后写"分支）。 */
function fakeSource(dir, { withTests = true, failing = false } = {}) {
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  const pkg = {
    name: 'dsh-super-relay',
    version: '1.0.0',
    type: 'module',
    main: 'lib/index.js',
  };
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'lib', 'index.js'), 'export const name = "dsh-super-relay";\n');
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), '- insert:\n    - id: super-relay-guard\n      name: dsh-super-relay\n');
  if (withTests) {
    const td = path.join(dir, 'test');
    fs.mkdirSync(td, { recursive: true });
    fs.writeFileSync(path.join(td, 'ok.test.mjs'),
      failing
        ? `import { test } from 'node:test';\nimport assert from 'node:assert';\ntest('故意失败', () => { assert.equal(1, 2); });\n`
        : `import { test } from 'node:test';\nimport assert from 'node:assert';\ntest('产物自测占位', () => { assert.equal(1, 1); });\n`);
  }
  return dir;
}

test('LEGACY_POLICY：connect 保留依赖、guard 与 cn-fix 全退役', () => {
  assert.equal(LEGACY_POLICY['dsh-workbuddy-connect'].dropBundle, true);
  assert.equal(LEGACY_POLICY['dsh-workbuddy-connect'].dropDependency, false);
  assert.equal(LEGACY_POLICY['dsh-wb400-guard'].dropDependency, true);
  assert.equal(LEGACY_POLICY['dsh-workbuddy-cn-fix'].dropDependency, true);
});

test('plan 只读：不写任何文件，且列出 connect 摘 bundles / guard 删依赖', () => {
  const profile = tmpdir('plan');
  const src = fakeSource(tmpdir('src'));
  const manifest = fakeProfile(profile);
  const before = fs.readFileSync(manifest);
  const p = plan({ profile, source: src });
  assert.equal(Buffer.compare(fs.readFileSync(manifest), before), 0, 'plan 不得改动 manifest');
  assert.equal(p.ok, true);
  assert.equal(p.name, 'dsh-super-relay');
  const text = p.actions.join('\n');
  assert.match(text, /dsh-workbuddy-connect：摘除 bundles\[1\].*保留 dependencies/);
  assert.match(text, /dsh-wb400-guard：摘除 bundles\[2\]，删除 dependencies 项/);
  assert.equal(p.connectRequired, true);
});

test('install 落地：bundles 只剩 base + super-relay，connect 依赖保留', () => {
  const profile = tmpdir('install');
  const src = fakeSource(tmpdir('src'));
  const manifest = fakeProfile(profile);
  const r = install({ profile, source: src });
  assert.equal(r.ok, true, r.error);

  const after = parseManifest(manifest).json;
  const bundles = listBundles(after);
  assert.deepEqual(bundles, ['@deepseek-ai/dsh-base', 'dsh-super-relay']);
  assert.equal(after.dependencies['dsh-workbuddy-connect'], '0.7.6', 'connect 依赖必须保留');
  assert.equal(after.dependencies['dsh-wb400-guard'], undefined, 'guard 依赖必须删掉');
  assert.equal(after.dependencies['dsh-super-relay'], 'file:./vendor/dsh-super-relay');
  assert.equal(after.dependencies['@local/dsh-whale-maid-preset'], 'link:C:/Users/罗雨/新目录/whale-maid-bundle', '中文依赖不得被改');
  assert.equal(readRaw(manifest).hasBOM, false);
  assert.equal(readRaw(manifest).text.includes('\uFFFD'), false);
});

test('install 后 junction 指向 vendor，且产物 hash 与源一致', () => {
  const profile = tmpdir('link');
  const src = fakeSource(tmpdir('src'));
  fakeProfile(profile);
  const r = install({ profile, source: src });
  const link = path.join(profile, 'node_modules', 'dsh-super-relay');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readlinkSync(link), path.join(profile, 'vendor', 'dsh-super-relay'));
  assert.equal(r.newHash, hashTree(path.join(profile, 'vendor', 'dsh-super-relay')));
  assert.equal(r.linkResult, 'created');
});

test('install 幂等：跑第二次 reused 且 bundles 不重复', () => {
  const profile = tmpdir('idem');
  const src = fakeSource(tmpdir('src'));
  fakeProfile(profile);
  install({ profile, source: src });
  const second = install({ profile, source: src });
  assert.equal(second.ok, true, second.error);
  assert.equal(second.linkResult, 'reused');
  const bundles = listBundles(parseManifest(path.join(profile, 'package.json')).json);
  assert.equal(bundles.filter((b) => b === 'dsh-super-relay').length, 1);
});

test('产物自测失败 → 拒绝写 manifest（profile 保持原样）', () => {
  const profile = tmpdir('failtest');
  const src = fakeSource(tmpdir('src'), { failing: true });
  const manifest = fakeProfile(profile);
  const before = fs.readFileSync(manifest);
  const r = install({ profile, source: src });
  assert.equal(r.ok, false);
  assert.match(r.error, /产物自测未通过/);
  assert.equal(Buffer.compare(fs.readFileSync(manifest), before), 0, '测试失败时不得改动 manifest');
  // 但产物与 junction 已经就位（便于人工排查），只是没登记
  assert.ok(fs.existsSync(path.join(profile, 'vendor', 'dsh-super-relay')));
});

test('install 会先给旧产物留档到 .relay-ops/vendor-prev', () => {
  const profile = tmpdir('prev');
  const src = fakeSource(tmpdir('src'));
  fakeProfile(profile);
  const v = path.join(profile, 'vendor', 'dsh-super-relay');
  fs.mkdirSync(v, { recursive: true });
  fs.writeFileSync(path.join(v, 'stale.txt'), 'old');
  const r = install({ profile, source: src });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.prevHashes.length, 1);
  assert.ok(fs.existsSync(path.join(r.prevHashes[0].at, 'stale.txt')), '旧产物必须在 vendor-prev 里');
  assert.equal(fs.existsSync(path.join(v, 'stale.txt')), false, '新产物不得混入旧文件');
});

test('ensureJunction 遇到非链接的真实目录时拒绝覆盖', () => {
  const dir = tmpdir('real');
  const link = path.join(dir, 'node_modules', 'x');
  fs.mkdirSync(link, { recursive: true });
  assert.throws(() => ensureJunction(link, path.join(dir, 'vendor', 'x')), /拒绝覆盖/);
});

test('keepLegacy 会报 double-provider / double-guard 冲突并拒绝执行', () => {
  const profile = tmpdir('conflict');
  const src = fakeSource(tmpdir('src'));
  fakeProfile(profile);
  const manifest = path.join(profile, 'package.json');
  const before = fs.readFileSync(manifest);
  const p = plan({ profile, source: src, keepLegacy: true });
  assert.equal(p.ok, false);
  const ids = p.conflicts.map((c) => c.id).sort();
  assert.deepEqual(ids, ['double-guard', 'double-provider']);
  const r = install({ profile, source: src, keepLegacy: true });
  assert.equal(r.ok, false);
  assert.equal(Buffer.compare(fs.readFileSync(manifest), before), 0);
});

test('uninstall 移除登记并留档 vendor', () => {
  const profile = tmpdir('uninst');
  const src = fakeSource(tmpdir('src'));
  fakeProfile(profile);
  install({ profile, source: src });
  const r = uninstall({ profile, source: src });
  assert.deepEqual(r.record.touched.sort(), ['bundles[1]', 'dependencies'].sort());
  assert.equal(r.record.linkResult, 'unlinked');
  const after = parseManifest(path.join(profile, 'package.json')).json;
  assert.equal(after.dependencies['dsh-super-relay'], undefined);
  assert.ok(!listBundles(after).includes('dsh-super-relay'));
  assert.equal(fs.existsSync(path.join(profile, 'vendor', 'dsh-super-relay')), false);
  assert.match(r.record.vendorResult, /^moved:/);
});

test('rollback 用备份恢复 manifest，并拒绝带 BOM 的备份', () => {
  const profile = tmpdir('rollback');
  const src = fakeSource(tmpdir('src'));
  const manifest = fakeProfile(profile);
  const original = fs.readFileSync(manifest);
  const r = install({ profile, source: src });
  assert.notEqual(Buffer.compare(fs.readFileSync(manifest), original), 0);
  const back = rollback({ profile, manifestBackup: r.manifestBackup });
  assert.equal(back.ok, true);
  assert.equal(Buffer.compare(fs.readFileSync(manifest), original), 0, '回滚必须逐字节还原');
  assert.equal(readRaw(manifest).hasBOM, false);

  const bomBackup = path.join(profile, 'bom.bak');
  fs.writeFileSync(bomBackup, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}', 'utf8')]));
  assert.throws(() => rollback({ profile, manifestBackup: bomBackup }), /BOM/);
});

test('listBackups 每次写入都留一份带时间戳的备份，安装前快照带 -pre 后缀', () => {
  const profile = tmpdir('backups');
  const src = fakeSource(tmpdir('src'));
  fakeProfile(profile);
  install({ profile, source: src });
  const list = listBackups(profile);
  assert.ok(list.length >= 1);
  for (const b of list) assert.match(path.basename(b.file), /^package\.json\.bak-\d{8}-\d{6}(-pre)?$/);
  assert.ok(list.some((b) => b.isPreInstall), '必须有一份安装前快照');
  assert.equal(latestRestorePoint(profile), list.filter((b) => b.isPreInstall).pop().file);
});

test('resolveSource 缺 package.json 时报错而不是猜', () => {
  const dir = tmpdir('empty');
  assert.throws(() => resolveSource(dir), /缺少 package\.json/);
});

test('VENDOR_ENTRIES 不含会把用户数据带进产物的条目', () => {
  assert.ok(VENDOR_ENTRIES.includes('lib'));
  assert.ok(VENDOR_ENTRIES.includes('cordis.patch.yml'));
  assert.equal(VENDOR_ENTRIES.includes('node_modules'), false);
  assert.equal(VENDOR_ENTRIES.includes('.relay-ops'), false);
});
