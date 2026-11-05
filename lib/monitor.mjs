// 监控：只读。把插件自己的 JSONL 与状态路由变成指标 + 阈值判定。
//
// ── 为什么这里要认两种日志格式（实测，不是猜） ─────────────────────────────
// 旧插件 dsh-wb400-guard 写 `~/.dsh/logs/dsh-wb400-guard.jsonl`，行形状：
//   {"at":"2026-11-02T04:54:29.976Z","event":"rewritten","url":"https://copilot.tencent.com/v2/chat/completions",
//    "bytesIn":371184,"mode":"anchor","dryRun":false}
// 合并包 dsh-super-relay 写 `~/.dsh/logs/dsh-super-relay.jsonl`（lib/paths.js:76-78），
// 行形状是 index.js:129 的 `{ at, ...event }`，而 guard.js:435 的 event 用 **kind**：
//   {"at":"...","kind":"rewritten","url":"...","bytesIn":N,"bytesOut":M,"mode":"anchor"}
// 两处差异：① 文件路径变了 ② 事件名从 event 变成 kind。
// 只按旧 schema 读，迁移后监控会全盲；只按新 schema 读，迁移前的历史读不出来。
// 所以这里同时读两个文件、并把 event/kind 归一。
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { dshHome, defaultProfile, exists } from './manifest.mjs';

export const CURRENT_LOG = 'dsh-super-relay.jsonl';
export const LEGACY_LOG = 'dsh-wb400-guard.jsonl';

export function guardLogPath(profile) {
  void profile;
  return path.join(dshHome(), 'logs', CURRENT_LOG);
}

export function legacyLogPath() {
  return path.join(dshHome(), 'logs', LEGACY_LOG);
}

/** 兼容两种 schema：event 优先，其次 kind。 */
export function eventName(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.event === 'string') return raw.event;
  if (typeof raw.kind === 'string') return raw.kind;
  return null;
}

function normalize(raw) {
  const name = eventName(raw);
  return {
    ...raw,
    // 归一后的字段，供 metrics 使用
    _event: name,
    _ts: raw.at || raw.ts || raw.time || null,
  };
}

export function readEvents(file, tail) {
  if (!exists(file)) return { file, exists: false, events: [], bytes: 0, bad: 0, lines: 0 };
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n').filter((l) => l.trim());
  const slice = tail && tail > 0 ? lines.slice(-tail) : lines;
  const events = [];
  let bad = 0;
  for (const line of slice) {
    try {
      events.push(normalize(JSON.parse(line)));
    } catch {
      bad += 1;
    }
  }
  return { file, exists: true, events, bytes: Buffer.byteLength(text), bad, lines: lines.length };
}

/**
 * 读"当前应看的那一份"：新日志存在就用新的，否则退回旧日志。
 * 两者都在时，把旧日志里新日志首条时间之前的部分也带上，避免迁移瞬间丢历史。
 */
export function readMerged(options = {}) {
  const tail = options.tail || 400;
  const cur = readEvents(guardLogPath(), tail);
  const old = readEvents(legacyLogPath(), tail);
  if (cur.exists && old.exists) {
    const firstNew = cur.events.find((e) => e._ts) || null;
    const cutoff = firstNew ? Date.parse(firstNew._ts) : Infinity;
    const kept = old.events.filter((e) => {
      const t = e._ts ? Date.parse(e._ts) : NaN;
      return Number.isFinite(t) ? t < cutoff : true;
    });
    return {
      primary: cur.file,
      sources: [cur.file, old.file],
      events: [...kept, ...cur.events],
      bytes: cur.bytes + old.bytes,
      bad: cur.bad + old.bad,
      exists: true,
    };
  }
  if (cur.exists) return { primary: cur.file, sources: [cur.file], events: cur.events, bytes: cur.bytes, bad: cur.bad, exists: true };
  if (old.exists) return { primary: old.file, sources: [old.file], events: old.events, bytes: old.bytes, bad: old.bad, exists: true };
  return { primary: cur.file, sources: [cur.file, old.file], events: [], bytes: 0, bad: 0, exists: false };
}

/** 只统计最近一次 installed 之后的事件——重装后旧噪声不该继续污染指标。 */
export function sinceLastInstall(events) {
  let idx = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i] && events[i]._event === 'installed') { idx = i; break; }
  }
  return idx < 0 ? events.slice() : events.slice(idx);
}

export function metrics(events) {
  const m = {
    total: events.length,
    installed: 0,
    uninstalled: 0,
    rewritten: 0,
    wouldRewrite: 0,
    other: 0,
    otherNames: {},
    byHost: {},
    bytesIn: { min: null, max: null, last: null },
    lastEventAt: null,
    firstEventAt: null,
  };
  for (const e of events) {
    const name = e && e._event;
    if (!name) { m.other += 1; m.otherNames['(no-event-field)'] = (m.otherNames['(no-event-field)'] || 0) + 1; continue; }
    if (name === 'installed') m.installed += 1;
    else if (name === 'uninstalled') m.uninstalled += 1;
    else if (name === 'rewritten') m.rewritten += 1;
    else if (name === 'would-rewrite') m.wouldRewrite += 1;
    else { m.other += 1; m.otherNames[name] = (m.otherNames[name] || 0) + 1; }
    if (e.url) {
      let host = e.url;
      try { host = new URL(e.url).host; } catch { /* 保留原串 */ }
      m.byHost[host] = (m.byHost[host] || 0) + 1;
    }
    if (typeof e.bytesIn === 'number') {
      m.bytesIn.min = m.bytesIn.min === null ? e.bytesIn : Math.min(m.bytesIn.min, e.bytesIn);
      m.bytesIn.max = m.bytesIn.max === null ? e.bytesIn : Math.max(m.bytesIn.max, e.bytesIn);
      m.bytesIn.last = e.bytesIn;
    }
    if (e._ts) {
      if (!m.firstEventAt) m.firstEventAt = e._ts;
      m.lastEventAt = e._ts;
    }
  }
  return m;
}

/**
 * 阈值判定。每条都给 trigger / impact / verify，便于对照验收表。
 * 阈值依据：
 *   installed > 1        → 同进程内重复挂载（热重载未卸载 / 双插件共存）
 *   rewritten + wouldRewrite === 0 且有事件 → 要么全走国际网关，要么 dryRun，要么真没指纹
 *   other > 0            → schema 漂移，指标会漏计
 *   bad > 0              → 日志被截断或编码损坏
 */
export function evaluate(m, extra = {}) {
  const findings = [];
  const push = (level, id, detail, trigger, impact, verify) =>
    findings.push({ level, id, detail, trigger, impact, verify });

  if (extra.logExists === false) {
    push('warn', 'log-missing', `日志文件均不存在：${(extra.sources || []).join(' , ')}`,
      '插件从未在本机成功挂载（或挂载了但 enabled=false）',
      '无法判断清洗是否生效，故障时没有证据链',
      '启动一次 DSH 并发一条消息，再跑 monitor；应出现 event/kind=installed 的行');
  }

  if (m.installed > 1) {
    push('warn', 'multi-install', `本次区间内有 ${m.installed} 条 installed 事件`,
      '同一宿主进程挂载了不止一个清洗器（旧 guard 与合并包共存），或热重载未执行 dispose',
      '两个独立的 fetch 包装器串联，改写链不可预测，日志分散',
      'verify 应报"旧插件登记：无"；guard 的 installFetchGuard 幂等键为 Symbol.for，可用于断言');
  }

  if (m.rewritten === 0 && m.wouldRewrite === 0 && m.total > 0) {
    push('warn', 'no-rewrite', '有事件但没有一条改写记录',
      '全走国际网关（不校验渠道，无需改写）、dryRun=true、或消息里本就没有指纹',
      '无法区分"不需要改"与"改不动"',
      '看 metrics.byHost：只有 www.workbuddy.ai 则属正常；含 copilot.tencent.com 则应报警');
  }

  if (m.other > 0) {
    push('warn', 'unknown-events', `存在 ${m.other} 条未知事件（${Object.keys(m.otherNames).join(', ')}）`,
      '日志 schema 漂移（旧版用 event、新版用 kind；或插件升级新增了事件类型）',
      '指标会漏计，阈值判断失真',
      'readEvents 已做 event/kind 归一；剩下的未知名应加进 metrics 的分支');
  }

  if (extra.badLines > 0) {
    push('warn', 'bad-jsonl', `有 ${extra.badLines} 行无法解析为 JSON`,
      '写入被截断（进程被杀）或编码损坏',
      '该段时间的指标不可信',
      '按行检查日志尾部；必要时轮转（日志无内建轮转）');
  }

  if (extra.signedIn === false) {
    push('blocker', 'not-signed-in', 'WorkBuddy 状态路由报告未登录',
      '桌面 App 登录态过期，或 profile 里没有凭据（ai/status 的 status 不是 signed-in）',
      '模型调不通；这种失败容易被误判成 11128 指纹问题',
      '在 WorkBuddy 桌面 App 里重新登录，再 GET /plugins/dsh-workbuddy-connect/ai/status');
  }

  if (extra.modelsEmpty) {
    push('warn', 'no-models', '状态路由返回的 models 为空',
      '上游模型目录拉取失败（catalog.source 不是 live）',
      '模型下拉框为空，看起来像"插件装了但没用"',
      'GET /plugins/dsh-workbuddy-connect/ai/status 看 catalog.source 是否为 live');
  }

  return findings;
}

export function httpGet(port, routePath, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: routePath, method: 'GET', timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ ok: true, status: res.statusCode, body }));
    });
    req.on('error', (e) => resolve({ ok: false, error: e.code || e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'TIMEOUT' }); });
    req.end();
  });
}

/**
 * 监控选 /ai/status 的实测依据（端口 43120）：
 *   GET /plugins/dsh-workbuddy-connect/ai/status → 200，3912B，含 status/domain/models/catalog
 *   GET /plugins/dsh-workbuddy-connect/status    → 会去拉 credits，实测超时
 *   GET /plugins/dsh-workbuddy-connect/probe     → 405（只接受 POST + x-workbuddy-probe-key）
 */
export async function probeStatus(port) {
  const route = '/plugins/dsh-workbuddy-connect/ai/status';
  const r = await httpGet(port, route);
  if (!r.ok) return { reachable: false, error: r.error, route };
  let json = null;
  try { json = JSON.parse(r.body); } catch { /* 非 JSON 时只报状态码 */ }
  return {
    reachable: true,
    status: r.status,
    route,
    json,
    signedIn: json ? json.status === 'signed-in' : undefined,
    domain: json ? json.domain : undefined,
    source: json ? json.source : undefined,
    models: json && Array.isArray(json.models) ? json.models.length : undefined,
    catalogSource: json && json.catalog ? json.catalog.source : undefined,
    account: json && json.visibility ? json.visibility.account : undefined,
  };
}

export function hostLogDir() {
  const appdata = process.env.APPDATA;
  if (!appdata) return null;
  return path.join(appdata, 'DSH Desktop', 'logs', 'host');
}

export function recentHostLogs(n = 3) {
  const dir = hostLogDir();
  if (!dir || !exists(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.log'))
    .sort()
    .slice(-n)
    .map((f) => {
      const p = path.join(dir, f);
      const st = fs.statSync(p);
      return { file: p, bytes: st.size, mtime: st.mtimeMs };
    });
}

export function formatMetrics(m, findings) {
  const lines = [];
  lines.push('指标（自最近一次 installed 起）');
  lines.push(`  事件 ${m.total}：installed ${m.installed} / rewritten ${m.rewritten} / would-rewrite ${m.wouldRewrite} / uninstalled ${m.uninstalled} / other ${m.other}`);
  const hosts = Object.entries(m.byHost);
  lines.push(`  按主机 ${hosts.length ? hosts.map(([h, c]) => `${h}=${c}`).join(', ') : '（无）'}`);
  if (m.bytesIn.min !== null) lines.push(`  请求体字节 min=${m.bytesIn.min} max=${m.bytesIn.max} last=${m.bytesIn.last}`);
  if (m.lastEventAt) lines.push(`  最近事件 ${m.lastEventAt}`);
  const mark = { ok: 'PASS', warn: 'WARN', blocker: 'FAIL' };
  if (findings.length) {
    lines.push('  判定：');
    for (const f of findings) {
      lines.push(`    [${mark[f.level]}] ${f.id} — ${f.detail}`);
      lines.push(`        触发：${f.trigger}`);
      lines.push(`        影响：${f.impact}`);
      lines.push(`        验证：${f.verify}`);
    }
  } else {
    lines.push('  判定：全部通过');
  }
  return lines.join('\n');
}

export function exitCode(findings) {
  if (findings.some((f) => f.level === 'blocker')) return 2;
  if (findings.some((f) => f.level === 'warn')) return 1;
  return 0;
}
