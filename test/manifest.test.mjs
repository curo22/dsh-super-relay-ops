// manifest 层回归：这一层是整套流水线的地基，
// 任何一条挂掉都意味着"可能已经写坏用户的 profile/package.json"。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  readRaw, parseManifest, mutateManifest, nonAsciiValues, satisfies,
  listBundles, detectLegacy, isJunction, lexists, BOM,
} from '../lib/manifest.mjs';

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'relay-ops-manifest-'));
}

/** 造一份和真实 profile 同构的 manifest：2 空格缩进、末尾换行、无 BOM、含中文依赖。 */
function writeManifest(dir, patch) {
  const json = {
    name: 'desktop',
    private: true,
    dependencies: {
      '@local/dsh-whale-maid-preset': 'link:C:/Users/罗雨/新目录/whale-maid-bundle',
      'dsh-mobile': '0.6.13',
      'dsh-workbuddy-connect': '0.7.6',
      'dsh-wb400-guard': 'file:./vendor/dsh-wb400-guard',
    },
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base', 'dsh-workbuddy-connect', 'dsh-wb400-guard'],
      },
    },
    ...patch,
  };
  const file = path.join(dir, 'package.json');
  fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`, 'utf8');
  return { file, json };
}

test('readRaw 识别无 BOM 的 UTF-8', () => {
  const dir = tmpdir();
  const { file } = writeManifest(dir);
  const raw = readRaw(file);
  assert.equal(raw.hasBOM, false);
  assert.equal(raw.buf[0], 0x7b); // '{'
  assert.ok(raw.text.startsWith('{'));
});

test('readRaw 识别带 BOM 的文件（真实故障现场）', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'package.json');
  fs.writeFileSync(file, Buffer.concat([BOM, Buffer.from('{"name":"desktop"}', 'utf8')]));
  const raw = readRaw(file);
  assert.equal(raw.hasBOM, true);
  // 剥离 BOM 后必须仍能 parse，否则 DSH 报的正是 Unexpected token 'ï»¿'
  assert.doesNotThrow(() => JSON.parse(raw.text));
});

test('parseManifest 对损坏 JSON 抛 MANIFEST_PARSE', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'package.json');
  fs.writeFileSync(file, '{ "name": "desktop",, }', 'utf8');
  assert.throws(() => parseManifest(file), (e) => e.code === 'MANIFEST_PARSE');
});

test('往返零 diff：2 空格缩进 + 末尾换行 = 逐字节相同', () => {
  const dir = tmpdir();
  const { file } = writeManifest(dir);
  const before = fs.readFileSync(file);
  const { json } = parseManifest(file);
  const again = Buffer.from(`${JSON.stringify(json, null, 2)}\n`, 'utf8');
  assert.equal(Buffer.compare(before, again), 0);
});

test('mutateManifest 保持中文依赖值不变成乱码', () => {
  const dir = tmpdir();
  const { file } = writeManifest(dir);
  const before = nonAsciiValues(parseManifest(file).json);
  assert.ok(before.length >= 1, '样例数据里应至少有一个非 ASCII 值');
  const r = mutateManifest(file, (json) => {
    json.dependencies['dsh-super-relay'] = 'file:./vendor/dsh-super-relay';
  }, { backupDir: path.join(dir, 'backups') });
  assert.equal(r.after.dependencies['@local/dsh-whale-maid-preset'], 'link:C:/Users/罗雨/新目录/whale-maid-bundle');
  assert.equal(r.after.dependencies['dsh-super-relay'], 'file:./vendor/dsh-super-relay');
  const raw = readRaw(file);
  assert.equal(raw.hasBOM, false);
  assert.equal(raw.text.includes('\uFFFD'), false);
  // 中文必须原样落盘，而不是被 GBK 转码
  assert.ok(raw.text.includes('罗雨'));
  assert.ok(fs.existsSync(r.backup));
});

test('mutateManifest 写出的文件以换行结尾（与 DSH 自己写的一致）', () => {
  const dir = tmpdir();
  const { file } = writeManifest(dir);
  mutateManifest(file, (json) => { json.x = 1; }, { backupDir: path.join(dir, 'b') });
  assert.ok(fs.readFileSync(file, 'utf8').endsWith('\n'));
});

test('mutateManifest 在写坏时自动回滚并保留原字节', () => {
  const dir = tmpdir();
  const { file } = writeManifest(dir);
  const original = fs.readFileSync(file);
  // 故意在 mutate 里把 dependencies 的键写成一个无法序列化的 BigInt：
  // 序列化会抛错，此时文件还没被写，原文件必须完好。
  assert.throws(() => mutateManifest(file, (json) => { json.bad = 1n; }, { backupDir: path.join(dir, 'b') }));
  assert.equal(Buffer.compare(fs.readFileSync(file), original), 0);
});

test('listBundles 读不到时返回空数组而不是崩', () => {
  assert.deepEqual(listBundles({}), []);
  assert.deepEqual(listBundles({ dsh: {} }), []);
  assert.deepEqual(listBundles({ dsh: { profile: { bundles: ['a'] } } }), ['a']);
});

test('detectLegacy 认得出三个旧插件在 deps / bundles 的位置', () => {
  const dir = tmpdir();
  const { json } = writeManifest(dir);
  const found = detectLegacy(json);
  const byName = Object.fromEntries(found.map((f) => [f.name, f]));
  assert.equal(byName['dsh-workbuddy-connect'].inDeps, true);
  assert.equal(byName['dsh-workbuddy-connect'].bundleIndex, 1);
  assert.equal(byName['dsh-wb400-guard'].inDeps, true);
  assert.equal(byName['dsh-wb400-guard'].bundleIndex, 2);
  assert.equal(byName['dsh-workbuddy-cn-fix'].inDeps, false);
  assert.equal(byName['dsh-workbuddy-cn-fix'].bundleIndex, -1);
});

test('satisfies 覆盖 engines 的两种写法', () => {
  assert.equal(satisfies('24.22.1', '^22.19.0 || >=24.0.0'), true);
  assert.equal(satisfies('22.19.0', '^22.19.0 || >=24.0.0'), true);
  assert.equal(satisfies('22.18.0', '^22.19.0 || >=24.0.0'), false);
  assert.equal(satisfies('23.5.0', '^22.19.0 || >=24.0.0'), false); // 23.x 不在 ^22 也不在 >=24
  assert.equal(satisfies('25.0.0', '^22.19.0 || >=24.0.0'), true);
  assert.equal(satisfies('18.0.0', '^22.19.0 || >=24.0.0'), false);
});

test('isJunction / lexists 对普通文件与不存在路径的判断', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'x');
  assert.equal(lexists(file), true);
  assert.equal(isJunction(file), false);
  assert.equal(lexists(path.join(dir, 'nope')), false);
});
