#!/usr/bin/env node
// 构建 / 部署 / 监控流水线的唯一入口。零运行时依赖。
// 子命令：preflight / plan / install / verify / monitor / doctor / rollback / uninstall / help
// 退出码：0 全通过 / 1 有 warn / 2 有 blocker
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, '..');

const argv = process.argv.slice(2);
const cmd = argv[0] || 'help';

function flag(name, fallback) {
  const withEq = argv.find((a) => a.startsWith(`--${name}=`));
  if (withEq) return withEq.slice(name.length + 3);
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  return fallback;
}
const has = (name) => argv.includes(`--${name}`);

const {
  defaultProfile, parseManifest, listBundles, detectLegacy, exists, lexists, isJunction,
} = await import('../lib/manifest.mjs');
const { probeEnvironment, formatEnvironment, summarize } = await import('../lib/env.mjs');
const {
  plan, formatPlan, install, uninstall, rollback, listBackups, latestRestorePoint,
  hashTree, resolveSource, defaultSource, LEGACY_POLICY, TARGET,
} = await import('../lib/deploy.mjs');
const {
  guardLogPath, legacyLogPath, readMerged, sinceLastInstall, metrics, evaluate,
  formatMetrics, exitCode, probeStatus, recentHostLogs,
} = await import('../lib/monitor.mjs');

const profile = flag('profile', defaultProfile());
const sourceDir = flag('source', defaultSource());
const json = has('json');

function out(obj) {
  if (json) process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
  else if (typeof obj === 'string') process.stdout.write(`${obj}\n`);
}

// ── preflight ──────────────────────────────────────────────────────────────
async function cmdPreflight() {
  const env = probeEnvironment({ profile });
  const { blockers, warns } = summarize(env);
  if (json) { out({ command: 'preflight', ...env }); return blockers.length ? 2 : 0; }
  out(formatEnvironment(env));
  out(`\n结论：${blockers.length === 0 ? '可以安装' : `有 ${blockers.length} 个阻塞项，先处理再装`}${warns.length ? `（另有 ${warns.length} 条提示）` : ''}`);
  return blockers.length ? 2 : 0;
}

// ── plan ───────────────────────────────────────────────────────────────────
async function cmdPlan() {
  const p = plan({ profile, source: sourceDir, keepLegacy: has('keep-legacy') });
  if (json) { out({ command: 'plan', ...p }); return p.ok ? 0 : 2; }
  out(formatPlan(p));
  out(p.conflicts.length
    ? '\n结论：计划有冲突，install 会拒绝执行（--force 可跳过，不建议）'
    : '\n结论：计划可执行，运行 npm run deploy 落地');
  return p.ok ? 0 : 2;
}

// ── install ────────────────────────────────────────────────────────────────
async function cmdInstall() {
  const env = probeEnvironment({ profile });
  const { blockers } = summarize(env);
  if (blockers.length && !has('force')) {
    out(formatEnvironment(env));
    out(`\n安装中止：${blockers.length} 个阻塞项（--force 跳过预检，不建议）`);
    return 2;
  }
  const r = install({ profile, source: sourceDir, keepLegacy: has('keep-legacy'), force: has('force') });
  if (json) { out({ command: 'install', ...r }); return r.ok ? 0 : 2; }

  const lines = [];
  lines.push(`安装 ${r.planned.name}@${r.planned.version} → ${profile}`);
  if (r.retired && r.retired.length) {
    lines.push('旧插件处理：');
    for (const x of r.retired) {
      const bits = [];
      bits.push(x.touched.length ? `manifest：${x.touched.join(' + ')}` : 'manifest：无改动');
      bits.push(`junction：${x.linkResult}`);
      bits.push(`vendor：${x.vendorResult}`);
      lines.push(`  · ${x.name}\n      ${bits.join('，')}`);
      const p = LEGACY_POLICY[x.name];
      if (p) lines.push(`      理由：${p.reason}`);
    }
  } else {
    lines.push('旧插件处理：无（未发现 connect / wb400-guard / cn-fix 的登记项）');
  }
  lines.push(`产物：${r.planned.vendorDir}（sha256 ${String(r.newHash).slice(0, 16)}…）`);
  lines.push(`junction：${r.planned.linkPath} → ${r.linkResult}`);
  if (r.prevHashes && r.prevHashes.length) lines.push(`旧产物已留档：${r.prevHashes.map((h) => h.at).join(', ')}`);
  if (r.tests && r.tests.length) {
    for (const t of r.tests) lines.push(`产物自测：${t.dir} → exit=${t.status} ${t.summary.join(' / ') || '(无 ℹ 摘要)'}`);
  } else {
    lines.push('产物自测：未运行（产物里没有 test/ 目录）');
  }
  lines.push(`manifest 备份：${r.manifestBackup}`);
  lines.push(`bundles（${r.bundles.length}）尾部 3 项：${r.bundles.slice(-3).join(' , ')}`);
  lines.push(`dependencies["${r.planned.name}"] = ${r.dependencies[r.planned.name]}`);
  out(lines.join('\n'));

  if (!r.ok) { out(`\n安装失败：${r.error}`); return 2; }

  // 装后自检
  const status = await probeStatus(Number(flag('port', 43120)));
  const merged = readMerged({ tail: 400 });
  const recent = sinceLastInstall(merged.events);
  const m = metrics(recent);
  const findings = evaluate(m, {
    sources: merged.sources, logExists: merged.exists, badLines: merged.bad,
    signedIn: status.reachable ? status.signedIn : undefined,
    modelsEmpty: status.reachable ? status.models === 0 : undefined,
  });
  out('');
  out('装后自检：');
  out(`  日志来源 ${merged.sources.join(' , ')}（${merged.bytes}B，解析失败 ${merged.bad} 行）`);
  out(`  WorkBuddy 状态 ${status.reachable ? `${status.route} → HTTP ${status.status} ${status.json ? status.json.status : ''}` : `不可达（${status.error}），DSH 可能没在跑`}`);
  if (status.reachable && status.json) {
    out(`    登录态 ${status.json.status} / domain ${status.domain} / source ${status.source} / models ${status.models} / catalog ${status.catalogSource}`);
  }
  out(`  ${formatMetrics(m, findings).split('\n').join('\n  ')}`);
  out('');
  out(`结论：${status.reachable
    ? (status.signedIn
      ? '插件已就位且 WorkBuddy 已登录，重启 DSH 后即可在模型列表里选 WorkBuddy 模型'
      : '插件已就位，但 WorkBuddy 未登录——去桌面 App 里登录一次再重启 DSH')
    : '插件已就位；DSH 未在运行，无法验证状态路由，启动后再跑 npm run doctor'}`);
  return 0;
}

// ── verify ─────────────────────────────────────────────────────────────────
async function cmdVerify() {
  const manifestPath = path.join(profile, 'package.json');
  const lines = [];
  let bad = 0;
  const { json: m, hasBOM, bytes } = parseManifest(manifestPath);
  lines.push(`manifest ${bytes}B BOM=${hasBOM}`);
  if (hasBOM) { lines.push('  [FAIL] manifest 带 BOM，DSH 会报 SyntaxError: Unexpected token ï»¿'); bad += 1; }

  const src = resolveSource(sourceDir);
  const vendorDir = path.join(profile, 'vendor', src.name);
  const linkPath = path.join(profile, 'node_modules', src.name);
  const deps = m.dependencies || {};
  const bundles = listBundles(m);
  lines.push(`dependencies["${src.name}"] = ${deps[src.name] ?? '(缺失)'}`);
  if (!deps[src.name]) { lines.push('  [FAIL] dependencies 未登记本插件'); bad += 1; }
  if (!bundles.includes(src.name)) { lines.push('  [FAIL] bundles 未登记本插件，宿主不会加载'); bad += 1; }
  else lines.push(`bundles[${bundles.indexOf(src.name)}] = ${src.name}（共 ${bundles.length} 项，末位=${bundles[bundles.length - 1]}）`);

  if (!exists(vendorDir)) { lines.push(`  [FAIL] 产物目录不存在：${vendorDir}`); bad += 1; }
  else {
    const hv = hashTree(vendorDir);
    const hs = hashTree(src.dir);
    lines.push(`产物 sha256 ${hv.slice(0, 16)}… vs 源 ${hs.slice(0, 16)}… → ${hv === hs ? '一致' : '不一致'}`);
    if (hv !== hs) lines.push('  [WARN] 产物与源不一致（升级后未重装）');
    const testDir = path.join(vendorDir, 'test');
    if (exists(testDir)) {
      // 显式列出测试文件：node v24.22.1 上 `node --test <目录>` 会按模块入口解析目录并报
      // Cannot find module，导致自测永远"失败"。这个坑在 deploy.install 里也踩过一次。
      const files = fs.readdirSync(testDir).filter((f) => /\.(test|spec)\.m?js$/.test(f)).sort()
        .map((f) => path.join(testDir, f));
      if (files.length === 0) {
        lines.push('  [WARN] 产物 test/ 目录里没有 *.test.mjs');
      } else {
        // 清掉 NODE_TEST_CONTEXT：本命令若从 node --test 里被调用，子进程会继承 child-v8，
        // node:test 判定"递归调用"→ 打印 skipping running files → 一个文件不跑就 exit 0，
        // 于是"自测通过"是假的。deploy.install 里也踩过同一个坑。
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        const r = spawnSync(process.execPath, ['--test', ...files], { encoding: 'utf8', timeout: 180000, cwd: testDir, env });
        const stdout = r.stdout || '';
        const recursiveSkip = /skipping running files/i.test(stdout) || /skipping running files/i.test(r.stderr || '');
        const summary = stdout.split('\n').filter((l) => /^ℹ (tests|pass|fail)/.test(l.trim())).map((l) => l.trim());
        lines.push(`产物自测（${files.length} 个文件）exit=${recursiveSkip ? 'skipped' : r.status} ${summary.join(' / ') || '(无 ℹ 摘要)'}`);
        if (recursiveSkip) {
          lines.push('  [FAIL] 产物自测被子进程继承的 NODE_TEST_CONTEXT 短路（skipping running files），结果不可信');
          bad += 1;
        } else if (r.status !== 0) {
          lines.push('  [FAIL] 产物自测未通过');
          const detail = (stdout || '').split('\n').filter((l) => /not ok|✖|Error/.test(l)).slice(0, 8);
          for (const d of detail) lines.push(`      ${d.trim()}`);
          bad += 1;
        }
      }
    } else {
      lines.push('  [WARN] 产物里没有 test/ 目录');
    }
    const entries = ['package.json', 'lib', 'cordis.patch.yml'];
    const missing = entries.filter((e) => !exists(path.join(vendorDir, e)));
    if (missing.length) { lines.push(`  [FAIL] 产物缺关键条目：${missing.join(', ')}`); bad += 1; }
  }

  lines.push(`junction ${linkPath} → ${lexists(linkPath) ? (isJunction(linkPath) ? fs.readlinkSync(linkPath) : '存在但不是链接') : '(缺失)'}`);
  if (!lexists(linkPath) || !isJunction(linkPath)) { lines.push('  [FAIL] node_modules 下无指向产物的 junction，模块无法解析'); bad += 1; }

  // connect 模块必须可解析：合并包 patch 第二行 name 就是它
  const connectDir = path.join(profile, 'node_modules', 'dsh-workbuddy-connect');
  const connectDep = Object.prototype.hasOwnProperty.call(deps, 'dsh-workbuddy-connect');
  lines.push(`dsh-workbuddy-connect：node_modules ${exists(connectDir) ? '存在' : '缺失'} / dependencies ${connectDep ? '已登记' : '未登记'} / bundles ${bundles.includes('dsh-workbuddy-connect') ? '仍在（会双注册）' : '已摘除'}`);
  if (!exists(connectDir) && !connectDep) { lines.push('  [FAIL] connect 模块不可解析，合并包 patch 第二行会挂不上'); bad += 1; }
  if (bundles.includes('dsh-workbuddy-connect')) { lines.push('  [FAIL] connect 仍在 bundles，会与合并包重复 insert llm-workbuddy'); bad += 1; }

  // 合并包自己的 patch 必须一次 insert 两行，且 guard 在前、provider 在后。
  // 顺序反了会让 fetch 包装晚于 provider 首次请求，首帧就可能带指纹出去。
  const patchPath = path.join(vendorDir, 'cordis.patch.yml');
  if (exists(patchPath)) {
    const patch = fs.readFileSync(patchPath, 'utf8');
    const guardAt = patch.indexOf('super-relay-guard');
    const providerAt = patch.indexOf('llm-workbuddy');
    lines.push(`cordis.patch.yml：guard 行 ${guardAt >= 0 ? `@${guardAt}` : '缺失'} / provider 行 ${providerAt >= 0 ? `@${providerAt}` : '缺失'}`);
    if (guardAt < 0) { lines.push('  [FAIL] patch 里没有 guard 行，指纹清洗不会被挂载'); bad += 1; }
    if (providerAt < 0) { lines.push('  [FAIL] patch 里没有 provider 行，WorkBuddy provider 不会注册'); bad += 1; }
    if (guardAt >= 0 && providerAt >= 0 && guardAt > providerAt) {
      lines.push('  [FAIL] patch 顺序反了：provider 行在 guard 行之前');
      bad += 1;
    }
    if (!/name:\s*['"]?dsh-workbuddy-connect['"]?/.test(patch)) {
      lines.push('  [FAIL] patch 未用 dsh-workbuddy-connect 作为第二行 name，client bundle 会挂不上');
      bad += 1;
    }
  } else {
    lines.push(`  [FAIL] 产物缺 cordis.patch.yml：${patchPath}`);
    bad += 1;
  }

  // 双 fetch 包装检查：bundles 里若同时有 guard 与合并包，@ 会被逐层替换成 (at)(at)。
  const doubleGuard = bundles.includes('dsh-wb400-guard') && bundles.includes(src.name);
  if (doubleGuard) {
    lines.push('  [FAIL] dsh-wb400-guard 与合并包同时在 bundles，fetch 会被包两层（@ → (at) → (at)(at)）');
    bad += 1;
  }

  const legacy = detectLegacy(m).filter((l) => (l.inDeps || l.bundleIndex >= 0)
    && !(l.name === 'dsh-workbuddy-connect' && !bundles.includes(l.name)));
  const realLeft = legacy.filter((l) => l.name !== 'dsh-workbuddy-connect' || l.bundleIndex >= 0);
  if (realLeft.length) {
    lines.push(`  [FAIL] 旧插件仍登记：${realLeft.map((l) => `${l.name}${l.bundleIndex >= 0 ? `(bundles[${l.bundleIndex}])` : ''}`).join(', ')}`);
    bad += 1;
  } else {
    lines.push('旧插件登记：均已处理（guard / cn-fix 移除；connect 保留依赖、摘除 bundles）');
  }

  if (json) { out({ command: 'verify', ok: bad === 0, lines }); return bad ? 2 : 0; }
  out(lines.join('\n'));
  out(`\n结论：${bad === 0 ? '部署一致' : `${bad} 项不合格`}`);
  return bad ? 2 : 0;
}

// ── rollback ───────────────────────────────────────────────────────────────
async function cmdRollback() {
  const backups = listBackups(profile);
  if (has('list')) {
    out(backups.map((b) => `${new Date(b.mtime).toISOString()}  ${b.file}`).join('\n') || '(无备份)');
    return 0;
  }
  const target = flag('backup');
  if (!target && backups.length === 0) {
    out(`profile 里没有任何备份：${path.join(profile, '.relay-ops', 'backups')}`);
    return 2;
  }
  const pick = target || backups[backups.length - 1].file;
  const r = rollback({ profile, manifestBackup: pick });
  out(`已回滚 manifest ← ${r.restored}（${r.bytes}B，无 BOM）`);
  out('vendor 不随 manifest 回滚。可用的旧产物副本：');
  const prevDir = path.join(profile, '.relay-ops', 'vendor-prev');
  out(exists(prevDir) ? fs.readdirSync(prevDir).sort().map((d) => `  vendor-prev/${d}`).join('\n') : '  （无）');
  out('回滚后重启 DSH Desktop 生效。');
  return 0;
}

// ── uninstall ──────────────────────────────────────────────────────────────
async function cmdUninstall() {
  const src = resolveSource(sourceDir);
  const name = flag('name', src.name);
  const r = uninstall({ profile, name, source: sourceDir });
  const x = r.record;
  out(`卸载 ${name}`);
  out(`  manifest：${x.touched.length ? x.touched.join(' + ') : '未登记，跳过'}`);
  out(`  junction：${x.linkResult}`);
  out(`  vendor：${x.vendorResult}`);
  out('重启 DSH Desktop 生效。要恢复，跑 npm run rollback。');
  return 0;
}

// ── monitor ────────────────────────────────────────────────────────────────
async function cmdMonitor() {
  const merged = readMerged({ tail: Number(flag('tail', 400)) });
  const recent = sinceLastInstall(merged.events);
  const m = metrics(recent);
  const port = Number(flag('port', 43120));
  const status = has('no-http') ? { reachable: false, error: 'skipped' } : await probeStatus(port);
  const findings = evaluate(m, {
    sources: merged.sources, logExists: merged.exists, badLines: merged.bad,
    signedIn: status.reachable ? status.signedIn : undefined,
    modelsEmpty: status.reachable ? status.models === 0 : undefined,
  });
  const hosts = recentHostLogs(3);
  if (json) {
    out({ command: 'monitor', sources: merged.sources, bytes: merged.bytes, metrics: m, findings, status, hostLogs: hosts });
    return exitCode(findings);
  }
  out(`日志来源：${merged.sources.join(' , ')}`);
  out(`  （新：${guardLogPath()} / 旧：${legacyLogPath()}）`);
  out(formatMetrics(m, findings));
  out('');
  out(`WorkBuddy 状态：${status.reachable ? `HTTP ${status.status} ${status.json ? status.json.status : ''} / domain ${status.domain} / source ${status.source} / models ${status.models} / catalog ${status.catalogSource}` : `不可达（${status.error}）`}`);
  out(`宿主日志（仅作旁证；实测不含 11128 标记）：${hosts.length ? hosts.map((h) => `${path.basename(h.file)}(${h.bytes}B)`).join(', ') : '未找到'}`);
  out('');
  out(`结论：${findings.length === 0 ? '指标全部正常' : `${findings.filter((f) => f.level === 'blocker').length} 个 blocker / ${findings.filter((f) => f.level === 'warn').length} 个 warn`}`);
  return exitCode(findings);
}

// ── doctor ─────────────────────────────────────────────────────────────────
async function cmdDoctor() {
  const a = await cmdPreflight();
  out(`\n${'─'.repeat(64)}\n`);
  const b = await cmdVerify();
  out(`\n${'─'.repeat(64)}\n`);
  const c = await cmdMonitor();
  const worst = Math.max(a, b, c);
  out(`\n${'─'.repeat(64)}`);
  out(`doctor 总判定：${worst === 0 ? 'OK 全通过' : worst === 1 ? 'WARN 有提示项' : 'FAIL 有阻塞项'}`);
  return worst;
}

function cmdHelp() {
  out(`dsh-super-relay-ops — ${TARGET} 的构建 / 部署 / 监控流水线

用法：node bin/ops.mjs <命令> [--profile <路径>] [--json]

  preflight   环境预检（Node engines / profile / manifest BOM / DSH app / 日志目录）
  plan        安装计划预演，不动文件
  install     部署：处置旧插件 → 拷产物 → 建 junction → 产物自测 → 写 manifest → 装后自检
  verify      部署一致性校验（BOM / deps / bundles / 产物 hash / junction / 旧插件残留）
  monitor     读插件 JSONL + /ai/status，出指标与阈值判定
  doctor      preflight + verify + monitor 串跑
  rollback    manifest 回滚（--list 列备份，--backup <文件> 指定）
  uninstall   卸载（--name 覆盖包名）

其他开关：--source <目录> 指定产物源（默认 ${sourceDir}）
          --keep-legacy 保留旧插件登记（会报冲突）
          --force 跳过预检 / 冲突检查
          --port <端口> 默认 43120；--tail <行数> 默认 400；--no-http 跳过状态探测

退出码：0 全通过 / 1 有 warn / 2 有 blocker
默认 profile：${defaultProfile()}`);
  return 0;
}

const table = {
  preflight: cmdPreflight,
  plan: cmdPlan,
  install: cmdInstall,
  verify: cmdVerify,
  monitor: cmdMonitor,
  doctor: cmdDoctor,
  rollback: cmdRollback,
  uninstall: cmdUninstall,
  help: cmdHelp,
};

const fn = table[cmd];
if (!fn) {
  out(`未知命令：${cmd}（可用：${Object.keys(table).join(', ')}）`);
  process.exitCode = 2;
} else {
  process.exitCode = await fn();
}
