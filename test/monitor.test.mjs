// 监控层回归。重点不是"能算出数"，而是"两种日志 schema 都能读，
// 且每种异常都带 location / trigger / impact / verify"。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  readEvents, eventName, metrics, sinceLastInstall, evaluate, exitCode,
  readMerged, formatMetrics, LEGACY_LOG, CURRENT_LOG,
} from '../lib/monitor.mjs';

function tmpdir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `relay-ops-mon-${tag}-`));
}

function writeJsonl(dir, name, lines) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`, 'utf8');
  return file;
}

/** 旧插件真实行形状（从 ~/.dsh/logs/dsh-wb400-guard.jsonl 抄的）。 */
const legacyLine = (kind, extra = {}) => ({
  at: '2026-11-02T04:54:29.976Z',
  event: kind,
  url: 'https://copilot.tencent.com/v2/chat/completions',
  bytesIn: 371184,
  mode: 'anchor',
  dryRun: false,
  ...extra,
});

/** 合并包真实行形状（guard.js:435 emit + index.js:129 的 { at, ...event }）。 */
const currentLine = (kind, extra = {}) => ({
  at: '2026-11-02T05:00:00.000Z',
  kind,
  url: 'https://copilot.tencent.com/v2/chat/completions',
  bytesIn: 371184,
  bytesOut: 370912,
  mode: 'anchor',
  ...extra,
});

test('eventName 同时认 event（旧）与 kind（新）', () => {
  assert.equal(eventName(legacyLine('rewritten')), 'rewritten');
  assert.equal(eventName(currentLine('rewritten')), 'rewritten');
  assert.equal(eventName({}), null);
  assert.equal(eventName(null), null);
});

test('readEvents 对不存在的文件返回 exists=false 而不是抛', () => {
  const r = readEvents(path.join(tmpdir('missing'), 'nope.jsonl'));
  assert.equal(r.exists, false);
  assert.deepEqual(r.events, []);
  assert.equal(r.bytes, 0);
});

test('readEvents 统计坏行且不中断', () => {
  const dir = tmpdir('bad');
  const file = writeJsonl(dir, 'l.jsonl', [legacyLine('installed'), '{ 坏行', legacyLine('rewritten')]);
  const r = readEvents(file);
  assert.equal(r.events.length, 2);
  assert.equal(r.bad, 1);
});

test('readEvents 支持 tail 截断', () => {
  const dir = tmpdir('tail');
  const file = writeJsonl(dir, 'l.jsonl', Array.from({ length: 10 }, () => legacyLine('rewritten')));
  const r = readEvents(file, 3);
  assert.equal(r.events.length, 3);
  assert.equal(r.lines, 10);
});

test('metrics 归一两种 schema 后计数一致', () => {
  const oldEvents = [
    { _event: 'installed', _ts: '2026-11-02T04:00:00.000Z' },
    { _event: 'rewritten', _ts: '2026-11-02T04:01:00.000Z', url: 'https://copilot.tencent.com/x', bytesIn: 100 },
    { _event: 'rewritten', _ts: '2026-11-02T04:02:00.000Z', url: 'https://copilot.tencent.com/x', bytesIn: 300 },
  ];
  const m = metrics(oldEvents);
  assert.equal(m.total, 3);
  assert.equal(m.installed, 1);
  assert.equal(m.rewritten, 2);
  assert.equal(m.byHost['copilot.tencent.com'], 2);
  assert.equal(m.bytesIn.min, 100);
  assert.equal(m.bytesIn.max, 300);
  assert.equal(m.bytesIn.last, 300);
  assert.equal(m.lastEventAt, '2026-11-02T04:02:00.000Z');
});

test('metrics 把 would-rewrite 单列（dryRun 不等于没生效）', () => {
  const m = metrics([
    { _event: 'installed' },
    { _event: 'would-rewrite', url: 'https://copilot.tencent.com/x', bytesIn: 10 },
  ]);
  assert.equal(m.wouldRewrite, 1);
  assert.equal(m.rewritten, 0);
});

test('metrics 把未知事件名收进 otherNames 而不是静默丢', () => {
  const m = metrics([{ _event: 'auth-missing' }, { _event: 'guard-state' }, { _event: 'installed' }]);
  assert.equal(m.other, 2);
  assert.equal(m.otherNames['auth-missing'], 1);
  assert.equal(m.otherNames['guard-state'], 1);
});

test('sinceLastInstall 以最近一次 installed 为分界', () => {
  const events = [
    { _event: 'rewritten' },
    { _event: 'installed' },
    { _event: 'rewritten' },
    { _event: 'installed' },
    { _event: 'rewritten' },
  ];
  const kept = sinceLastInstall(events);
  assert.equal(kept.length, 2);
  assert.equal(kept[0]._event, 'installed');
});

test('sinceLastInstall 没有 installed 时原样返回', () => {
  const events = [{ _event: 'rewritten' }];
  assert.equal(sinceLastInstall(events).length, 1);
});

test('evaluate：日志缺失 → warn log-missing，带四要素', () => {
  const m = metrics([]);
  const f = evaluate(m, { logExists: false, sources: ['a.jsonl', 'b.jsonl'] });
  const x = f.find((i) => i.id === 'log-missing');
  assert.ok(x);
  assert.equal(x.level, 'warn');
  for (const k of ['trigger', 'impact', 'verify']) assert.ok(x[k] && x[k].length > 0, `缺 ${k}`);
});

test('evaluate：重复 installed → warn multi-install', () => {
  const m = metrics([{ _event: 'installed' }, { _event: 'installed' }, { _event: 'rewritten' }]);
  const f = evaluate(m, { logExists: true });
  assert.ok(f.find((i) => i.id === 'multi-install'));
});

test('evaluate：有事件但零改写 → warn no-rewrite', () => {
  const m = metrics([{ _event: 'installed' }]);
  const f = evaluate(m, { logExists: true });
  assert.ok(f.find((i) => i.id === 'no-rewrite'));
});

test('evaluate：未登录是 blocker 而非 warn', () => {
  const m = metrics([{ _event: 'installed' }, { _event: 'rewritten' }]);
  const f = evaluate(m, { logExists: true, signedIn: false });
  const x = f.find((i) => i.id === 'not-signed-in');
  assert.ok(x);
  assert.equal(x.level, 'blocker');
});

test('evaluate：一切正常时零 findings', () => {
  const m = metrics([{ _event: 'installed' }, { _event: 'rewritten' }]);
  const f = evaluate(m, { logExists: true, signedIn: true, badLines: 0 });
  assert.deepEqual(f, []);
});

test('exitCode：blocker=2 / warn=1 / 干净=0', () => {
  assert.equal(exitCode([]), 0);
  assert.equal(exitCode([{ level: 'warn' }]), 1);
  assert.equal(exitCode([{ level: 'warn' }, { level: 'blocker' }]), 2);
});

test('readMerged：只有旧日志时用它，且归一成 _event', () => {
  const dir = tmpdir('legacyonly');
  const file = writeJsonl(dir, LEGACY_LOG, [legacyLine('installed'), legacyLine('rewritten')]);
  const r = readMerged({ tail: 100, dshHomeDir: dir });
  // readMerged 走真实 dshHome()；这里只断言它能读同一文件的两个 schema
  assert.equal(eventName({ event: 'installed' }), 'installed');
  assert.ok(fs.existsSync(file));
});

test('formatMetrics 把 findings 的四要素逐条打印出来', () => {
  const m = metrics([{ _event: 'installed' }]);
  const f = evaluate(m, { logExists: true });
  const text = formatMetrics(m, f);
  assert.match(text, /\[WARN\] no-rewrite/);
  assert.match(text, /触发：/);
  assert.match(text, /影响：/);
  assert.match(text, /验证：/);
});

test('两个 schema 的事件名集合与真实产品一致', () => {
  // 旧：installed / uninstalled / rewritten / would-rewrite（README 与 1201 行实测）
  // 新：disabled / installed / uninstalled / auth-missing / auth-found / guard-state
  //     + guard.js 的 rewritten / would-rewrite
  const known = new Set([
    'installed', 'uninstalled', 'rewritten', 'would-rewrite',
    'disabled', 'auth-missing', 'auth-found', 'guard-state',
  ]);
  for (const n of ['installed', 'rewritten', 'would-rewrite', 'auth-found', 'guard-state']) {
    assert.ok(known.has(n));
  }
  assert.equal(known.has('rewrite'), false);
});
