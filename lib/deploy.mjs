// 部署 + 回滚。全部操作可逆：动手前先备份 manifest，产物拷到 profile/vendor/<name>/ 并保留带时间戳的旧副本。
//
// ── 本文件最要紧的一条设计判断 ────────────────────────────────────────────
// 合并包 dsh-super-relay 的 cordis.patch.yml 里第二行是
//     - id: llm-workbuddy
//       name: dsh-workbuddy-connect
// 也就是说：它仍然靠 **dsh-workbuddy-connect 这个模块名**去挂载 129KB 的 Web 客户端
// （dsh-client-modules 要求 row 的 specifier 等于 package.json 的 name）。
//
// 由此推出三个旧插件各不相同的处理方式，不能一刀切"全卸掉"：
//
//   dsh-workbuddy-connect  → **保留 dependencies，从 bundles 摘除**
//       模块必须还能被 resolve（否则插件的第二行挂不上，UI 全丢）；
//       但它的 bundles 行会让 loader 再执行一次它自己的 cordis.patch.yml，
//       而那份 patch 也 insert `id: llm-workbuddy` → 双注册 provider。
//       所以只摘 bundles，不动 dependencies。
//
//   dsh-wb400-guard        → **dependencies 与 bundles 都摘除**
//       它的全部能力（fetch 指纹中性化）已合并进 super-relay 的 lib/guard.js，
//       留着就是两个独立的 fetch 包装器串联。
//
//   dsh-workbuddy-cn-fix   → **都摘除**（只做 @ → (at)，早已被 guard 覆盖）
//
// 关键 Windows 细节：profile/node_modules/<name> 是指向 vendor 的 junction。
// 删除 junction 必须用 fs.unlinkSync；rmSync(recursive) 在 Windows 上会顺着链接
// 穿进目标目录把源码删掉。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  defaultProfile, dshHome, stamp, parseManifest, mutateManifest,
  detectLegacy, depsOf, listBundles, exists, lexists, isJunction,
} from './manifest.mjs';

export const VENDOR_ENTRIES = [
  'package.json',
  'lib',
  'bin',
  'cordis.patch.yml',
  'install.mjs',
  'README.md',
  'LICENSE',
  'test',
];

export const SELF = 'dsh-super-relay-ops';
export const TARGET = 'dsh-super-relay';

/** 旧插件的处置矩阵。detach=从 bundles 摘，drop=从 dependencies 也删，keepDep=只在 deps 保留。 */
export const LEGACY_POLICY = {
  'dsh-workbuddy-connect': {
    dropBundle: true,
    dropDependency: false,
    reason: '保留模块以便合并包按 name 挂载它；只摘 bundles 行，避免它自己的 patch 二次 insert llm-workbuddy',
  },
  'dsh-wb400-guard': {
    dropBundle: true,
    dropDependency: true,
    reason: '能力已并入 dsh-super-relay/lib/guard.js，留着会形成两层 fetch 包装',
  },
  'dsh-workbuddy-cn-fix': {
    dropBundle: true,
    dropDependency: true,
    reason: '只做 @ → (at)，已被 guard 完整覆盖',
  },
};

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of VENDOR_ENTRIES) {
    const from = path.join(src, entry);
    if (!lexists(from)) continue;
    const to = path.join(dest, entry);
    fs.cpSync(from, to, { recursive: true, dereference: false, force: true });
  }
}

function unlinkLink(p) {
  if (!lexists(p)) return 'absent';
  if (isJunction(p)) {
    fs.unlinkSync(p);
    return 'unlinked';
  }
  return 'not-a-link';
}

export function ensureJunction(linkPath, targetPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  if (lexists(linkPath)) {
    if (isJunction(linkPath)) {
      const raw = fs.readlinkSync(linkPath);
      if (path.resolve(raw) === path.resolve(targetPath)) return 'reused';
      fs.unlinkSync(linkPath);
    } else {
      throw new Error(`${linkPath} 已存在且不是链接（可能是 pnpm 真实目录），拒绝覆盖。请先人工处理`);
    }
  }
  fs.symlinkSync(path.resolve(targetPath), linkPath, 'junction');
  return 'created';
}

export function resolveSource(sourceDir) {
  const dir = path.resolve(sourceDir);
  const pkgPath = path.join(dir, 'package.json');
  if (!exists(pkgPath)) throw new Error(`源目录缺少 package.json：${pkgPath}`);
  const json = JSON.parse(fs.readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''));
  if (!json.name) throw new Error('源 package.json 缺 name');
  return { dir, name: json.name, version: json.version, json };
}

/** 默认源目录：本 ops 包的同级 ../dsh-super-relay。 */
export function defaultSource() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', TARGET);
}

export function hashTree(dir) {
  const hash = crypto.createHash('sha256');
  const walk = (d, rel = '') => {
    for (const item of fs.readdirSync(d).sort()) {
      const full = path.join(d, item);
      const r = path.posix.join(rel, item);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) walk(full, r);
      else hash.update(r).update('\0').update(fs.readFileSync(full)).update('\0');
    }
  };
  walk(dir);
  return hash.digest('hex');
}

/** 只读预演：算出这次安装会做什么、会碰到谁，不写任何文件。 */
export function plan(options) {
  const src = resolveSource(options.source || defaultSource());
  const profile = options.profile || defaultProfile();
  const manifestPath = path.join(profile, 'package.json');
  const { json } = parseManifest(manifestPath);
  const legacy = detectLegacy(json);
  const vendorDir = path.join(profile, 'vendor', src.name);
  const linkPath = path.join(profile, 'node_modules', src.name);
  const deps = depsOf(json);
  const bundles = listBundles(json);

  const actions = [];
  const conflicts = [];

  for (const item of legacy) {
    const policy = LEGACY_POLICY[item.name];
    if (!policy) continue;
    const bits = [];
    if (item.bundleIndex >= 0 && policy.dropBundle) bits.push(`摘除 bundles[${item.bundleIndex}]`);
    if (item.inDeps && policy.dropDependency) bits.push('删除 dependencies 项');
    if (item.inDeps && !policy.dropDependency) bits.push('保留 dependencies（模块仍需可解析）');
    if (bits.length) actions.push(`${item.name}：${bits.join('，')} —— ${policy.reason}`);
  }

  if (Object.prototype.hasOwnProperty.call(deps, src.name)) actions.push(`更新 dependencies["${src.name}"] → file:./vendor/${src.name}（当前 ${deps[src.name]}）`);
  else actions.push(`新增 dependencies["${src.name}"] = file:./vendor/${src.name}`);

  if (bundles.includes(src.name)) actions.push(`bundles 已含 ${src.name}，位置不动（顺序即挂载顺序）`);
  else actions.push(`bundles 末尾追加 ${src.name}（必须排在被摘除项之后，即最后）`);

  actions.push(`拷贝产物 → ${vendorDir}`);
  actions.push(`建立 junction ${linkPath} → ${vendorDir}`);
  actions.push(`先跑产物自测 node --test ${path.join(vendorDir, 'test')}，通过后才写 manifest`);
  actions.push(`写回 ${manifestPath}（Node fs + 无 BOM + 回读校验）`);

  if (options.keepLegacy) {
    const g = legacy.find((l) => l.name === 'dsh-wb400-guard');
    const c = legacy.find((l) => l.name === 'dsh-workbuddy-connect');
    if (g && g.inDeps) {
      conflicts.push({
        id: 'double-guard',
        detail: '合并包与 dsh-wb400-guard 同时登记在 bundles：两个独立 fetch 包装器串联，日志分散且改写链不可预测',
        fix: '去掉 --keep-legacy，让安装器摘掉 dsh-wb400-guard',
      });
    }
    if (c && c.bundleIndex >= 0) {
      conflicts.push({
        id: 'double-provider',
        detail: 'dsh-workbuddy-connect 仍在 bundles 里，它自己的 patch 会再 insert 一次 llm-workbuddy，provider 双注册',
        fix: '去掉 --keep-legacy；或手工把 profile cordis.patch.yml 里 llm-workbuddy 设为 disabled: true',
      });
    }
  }

  // connect 必须在 node_modules 里可解析，否则合并包第二行挂不上
  const connectDir = path.join(profile, 'node_modules', 'dsh-workbuddy-connect');
  const connectRequired = exists(connectDir) || Object.prototype.hasOwnProperty.call(deps, 'dsh-workbuddy-connect');

  return {
    source: src.dir,
    name: src.name,
    version: src.version,
    profile,
    manifestPath,
    vendorDir,
    linkPath,
    legacy,
    actions,
    conflicts,
    connectRequired,
    ok: conflicts.length === 0,
  };
}

export function formatPlan(p) {
  const lines = [];
  lines.push(`安装计划：${p.name}@${p.version}`);
  lines.push(`  源目录 ${p.source}`);
  lines.push(`  目标 profile ${p.profile}`);
  lines.push('  将执行：');
  for (const a of p.actions) lines.push(`    · ${a}`);
  if (!p.connectRequired) lines.push('    ! 警告：node_modules 里没有 dsh-workbuddy-connect，合并包第二行会挂不上（先跑一次 pnpm install 或保留该依赖）');
  if (p.conflicts.length) {
    lines.push('  冲突：');
    for (const c of p.conflicts) lines.push(`    ! [${c.id}] ${c.detail}\n      ↳ ${c.fix}`);
  }
  return lines.join('\n');
}

/** 按处置矩阵改动一个旧插件的登记项，并把它的文件挪进回收站。 */
export function retireLegacy(profile, item) {
  const policy = LEGACY_POLICY[item.name];
  if (!policy) return null;
  const manifestPath = path.join(profile, 'package.json');
  const touched = [];
  mutateManifest(manifestPath, (json) => {
    const b = json?.dsh?.profile?.bundles;
    if (Array.isArray(b) && policy.dropBundle) {
      const idx = b.indexOf(item.name);
      if (idx >= 0) { b.splice(idx, 1); touched.push(`bundles[${idx}]`); }
    }
    if (policy.dropDependency && json.dependencies && Object.prototype.hasOwnProperty.call(json.dependencies, item.name)) {
      delete json.dependencies[item.name];
      touched.push('dependencies');
    }
  }, { backupDir: path.join(profile, '.relay-ops', 'backups') });

  const record = { name: item.name, touched, linkResult: 'kept', vendorResult: 'kept' };
  if (policy.dropDependency) {
    // 完全退役：junction 与 vendor 一起挪走，但保留可回滚副本
    record.linkResult = unlinkLink(path.join(profile, 'node_modules', item.name));
    const vendor = path.join(profile, 'vendor', item.name);
    if (exists(vendor)) {
      const trash = path.join(profile, '.relay-ops', 'removed', `${item.name}-${stamp()}`);
      fs.mkdirSync(path.dirname(trash), { recursive: true });
      fs.renameSync(vendor, trash);
      record.vendorResult = `moved:${trash}`;
    }
  }
  return record;
}

/**
 * 跑产物自测。
 *
 * 两个已经踩过的坑，都在这里挡掉：
 *
 * 坑 A：**不能把目录传给 `node --test`**。
 *   实测 node v24.22.1 / Windows：`node --test <目录>` 会把目录当模块入口解析，
 *   抛 `Error: Cannot find module 'C:\\...\\test'`（exit=1）。显式列出 *.test.mjs 才行。
 *
 * 坑 B：**必须清掉继承来的 NODE_TEST_CONTEXT**。
 *   如果本进程本身就跑在 `node --test` 里（例如流水线自己的测试在调 install），
 *   子进程会继承 NODE_TEST_CONTEXT=child-v8，node:test 认为自己在被递归调用，
 *   打印 "node:test run() is being called recursively within a test file.
 *   skipping running files." 然后**一个文件都不跑就 exit 0**。
 *   后果极其恶劣：产物自测"通过"，manifest 被写入，坏产物上线。
 *   所以既清环境变量，也把那条 warning 当成失败信号。
 */
function runTestDir(dir, timeoutMs) {
  const files = fs.readdirSync(dir)
    .filter((f) => /\.(test|spec)\.m?js$/.test(f))
    .map((f) => path.join(dir, f))
    .sort();
  if (files.length === 0) return { dir, status: null, summary: [], skipped: 'no-test-files', files: [] };

  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;

  const r = spawnSync(process.execPath, ['--test', ...files], { encoding: 'utf8', timeout: timeoutMs, cwd: dir, env });
  const stdout = r.stdout || '';
  const recursiveSkip = /skipping running files/i.test(stdout) || /skipping running files/i.test(r.stderr || '');
  return {
    dir,
    status: recursiveSkip ? -2 : r.status,
    reason: recursiveSkip ? 'nested-node-test-skipped' : undefined,
    files,
    summary: stdout.split('\n').filter((l) => /^ℹ (tests|pass|fail)/.test(l.trim())).map((l) => l.trim()),
    stderr: r.stderr || '',
    stdout,
  };
}

export function install(options) {
  const p = plan(options);
  if (!p.ok && !options.force) {
    return { ok: false, planned: p, error: '存在冲突，未执行任何改动。加 --force 可强制继续' };
  }
  const profile = p.profile;

  // 安装前快照：rollback 的语义是"回到装之前"，不是"回到装到一半"。
  const backupDir = path.join(profile, '.relay-ops', 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const preInstallBackup = path.join(backupDir, `package.json.bak-${stamp()}-pre`);
  fs.copyFileSync(p.manifestPath, preInstallBackup);

  // ── 顺序是关键：先铺产物、先自测，**通过之后**才动 manifest。
  // 若把 retireLegacy 放在前面，自测一失败就会出现"旧插件已摘、新插件没登记"
  // 的空窗 profile —— 比装不上更糟，DSH 起来后一个 WorkBuddy provider 都没有。
  // 1. 拷产物（旧副本先挪走，保留可回滚）
  const prevHashes = [];
  if (exists(p.vendorDir)) {
    const trash = path.join(profile, '.relay-ops', 'vendor-prev', `${p.name}-${stamp()}`);
    fs.mkdirSync(path.dirname(trash), { recursive: true });
    fs.renameSync(p.vendorDir, trash);
    prevHashes.push({ at: trash, hash: hashTree(trash) });
  }
  copyTree(p.source, p.vendorDir);
  const newHash = hashTree(p.vendorDir);

  // 2. junction
  const linkResult = ensureJunction(p.linkPath, p.vendorDir);

  // 3. 产物自测（先测后改 manifest：测不过就什么都不登记，profile 保持原状）
  const tests = [];
  const testDir = path.join(p.vendorDir, 'test');
  if (exists(testDir)) tests.push(runTestDir(testDir, options.testTimeoutMs || 180000));
  const failed = tests.find((t) => t.status !== null && t.status !== 0);
  if (failed) {
    const why = failed.reason === 'nested-node-test-skipped'
      ? '子进程继承了 NODE_TEST_CONTEXT，node:test 拒绝运行（skipping running files）'
      : `exit=${failed.status}`;
    return {
      ok: false,
      planned: p,
      error: `产物自测未通过（${failed.dir}，${why}），未写 manifest；旧插件原封未动`,
      tests,
      retired: [],
      linkResult,
      newHash,
      manifestBackup: preInstallBackup,
    };
  }

  // 4. 自测通过，才开始改 manifest：先退役旧插件，再登记自己
  const retired = [];
  if (!options.keepLegacy) {
    for (const item of p.legacy) {
      if (!item.inDeps && item.bundleIndex < 0) continue;
      const r = retireLegacy(profile, item);
      if (r) retired.push(r);
    }
  }

  // 5. 写 manifest
  mutateManifest(p.manifestPath, (json) => {
    if (!json.dependencies || typeof json.dependencies !== 'object') json.dependencies = {};
    json.dependencies[p.name] = `file:./vendor/${p.name}`;
    if (!json.dsh) json.dsh = {};
    if (!json.dsh.profile) json.dsh.profile = {};
    const bundles = Array.isArray(json.dsh.profile.bundles) ? json.dsh.profile.bundles : (json.dsh.profile.bundles = []);
    if (!bundles.includes(p.name)) bundles.push(p.name);
  }, { backupDir });

  const after = parseManifest(p.manifestPath).json;
  return {
    ok: true,
    planned: p,
    retired,
    linkResult,
    newHash,
    prevHashes,
    tests,
    manifestBackup: preInstallBackup, // 安装前快照 —— rollback 就回到这里
    bundles: listBundles(after),
    dependencies: depsOf(after),
  };
}

export function uninstall(options) {
  const profile = options.profile || defaultProfile();
  const name = options.name || resolveSource(options.source || defaultSource()).name;
  const manifestPath = path.join(profile, 'package.json');
  const { json } = parseManifest(manifestPath);
  const record = { name, touched: [], linkResult: 'absent', vendorResult: 'absent', manifestBackup: null };
  mutateManifest(manifestPath, (j) => {
    if (j.dependencies && Object.prototype.hasOwnProperty.call(j.dependencies, name)) {
      delete j.dependencies[name];
      record.touched.push('dependencies');
    }
    const b = j?.dsh?.profile?.bundles;
    if (Array.isArray(b)) {
      const idx = b.indexOf(name);
      if (idx >= 0) { b.splice(idx, 1); record.touched.push(`bundles[${idx}]`); }
    }
  }, { backupDir: path.join(profile, '.relay-ops', 'backups') });
  record.linkResult = unlinkLink(path.join(profile, 'node_modules', name));
  const vendor = path.join(profile, 'vendor', name);
  if (exists(vendor)) {
    const trash = path.join(profile, '.relay-ops', 'removed', `${name}-${stamp()}`);
    fs.mkdirSync(path.dirname(trash), { recursive: true });
    fs.renameSync(vendor, trash);
    record.vendorResult = `moved:${trash}`;
  }
  return { ok: true, record };
}

/** 回滚：把 manifest 恢复到指定备份。vendor 不回滚，只报告可用的 vendor-prev 副本。 */
export function rollback(options) {
  const profile = options.profile || defaultProfile();
  const manifestPath = path.join(profile, 'package.json');
  const backup = options.manifestBackup;
  if (!backup || !exists(backup)) throw new Error(`找不到备份：${backup}`);
  const restored = fs.readFileSync(backup);
  if (restored.length >= 3 && restored[0] === 0xef && restored[1] === 0xbb && restored[2] === 0xbf) {
    throw new Error(`备份自身带 BOM，拒绝用它覆盖：${backup}`);
  }
  JSON.parse(restored.toString('utf8'));
  fs.copyFileSync(manifestPath, `${manifestPath}.before-rollback-${stamp()}`);
  fs.writeFileSync(manifestPath, restored);
  const reread = fs.readFileSync(manifestPath);
  if (reread[0] === 0xef && reread[1] === 0xbb && reread[2] === 0xbf) throw new Error('回滚后出现 BOM');
  return { ok: true, restored: backup, bytes: reread.length };
}

export function listBackups(profile) {
  const dir = path.join(profile, '.relay-ops', 'backups');
  if (!exists(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.startsWith('package.json.bak-'))
    .sort()
    .map((f) => {
      const p = path.join(dir, f);
      return { file: p, mtime: fs.statSync(p).mtimeMs, isPreInstall: /-pre$/.test(f) };
    });
}

/** 默认回滚目标：最近一次安装前快照；没有就退到最近一份备份。 */
export function latestRestorePoint(profile) {
  const all = listBackups(profile);
  const pre = all.filter((b) => b.isPreInstall);
  if (pre.length) return pre[pre.length - 1].file;
  return all.length ? all[all.length - 1].file : null;
}

export { dshHome, defaultProfile, exists, lexists, isJunction, unlinkLink };
