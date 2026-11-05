// 环境预检：把"能不能装"这件事在动手前判定完，并用退出码表达。
// 所有判定都返回 { ok, level, detail, fix }，CLI 只负责排版。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { dshHome, defaultProfile, readRaw, parseManifest, satisfies, exists, lexists, isJunction } from './manifest.mjs';

export const PLUGIN_NAME = 'dsh-super-relay';
export const SUPPORTED_NODE = '^22.19.0 || >=24.0.0';

function check(level, id, detail, fix) {
  return { level, id, detail, fix: fix || null };
}

export function probeEnvironment(options = {}) {
  const profile = options.profile || defaultProfile();
  const home = dshHome();
  const out = {
    profile,
    dshHome: home,
    node: process.version,
    checks: [],
  };

  // 1. Node engines
  out.checks.push(
    satisfies(process.version.replace(/^v/, ''), SUPPORTED_NODE)
      ? check('ok', 'node-engines', `node ${process.version} 满足 ${SUPPORTED_NODE}`)
      : check('blocker', 'node-engines', `node ${process.version} 不满足 ${SUPPORTED_NODE}`, '升级到 Node 22.19+ 或 24+ 后重跑'),
  );

  // 2. profile 目录
  if (!exists(profile)) {
    out.checks.push(check('blocker', 'profile-missing', `profile 目录不存在：${profile}`, `先启动一次 DSH Desktop 生成 profile，或显式 --profile <路径>`));
    out.ok = false;
    return out;
  }
  out.checks.push(check('ok', 'profile-present', `profile：${profile}`));

  // 3. manifest 可读、无 BOM
  const manifestPath = path.join(profile, 'package.json');
  if (!exists(manifestPath)) {
    out.checks.push(check('blocker', 'manifest-missing', `缺少 ${manifestPath}`, '这是 profile 根清单，缺失说明 profile 未初始化'));
    out.ok = false;
    return out;
  }
  let parsed;
  try {
    parsed = parseManifest(manifestPath);
  } catch (error) {
    out.checks.push(check('blocker', 'manifest-unreadable', error.message, '用 Node 重写一份合法 JSON，或从 package.json.bak-* 恢复'));
    out.ok = false;
    return out;
  }
  out.manifest = parsed;
  out.manifestPath = manifestPath;
  if (parsed.hasBOM) {
    out.checks.push(check('blocker', 'manifest-bom', `${manifestPath} 带 UTF-8 BOM（DSH 会报 SyntaxError: Unexpected token 'ï»¿'）`, '用 Node fs 重写为无 BOM UTF-8'));
  } else {
    out.checks.push(check('ok', 'manifest-clean', `manifest ${parsed.bytes}B，无 BOM`));
  }
  if (parsed.text.includes('\uFFFD')) {
    out.checks.push(check('blocker', 'manifest-mojibake', 'manifest 里已有 U+FFFD 替换字符（中文路径已被 GBK 误码）', '从 package.json.bak-* 恢复后再装'));
  }

  // 4. DSH Desktop 安装（决定 peer 解析来源）
  const appDirs = [
    'D:/dsh2/DSH Desktop/resources/app',
    'C:/Program Files/DSH Desktop/resources/app',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DSH Desktop', 'resources', 'app'),
  ].filter(Boolean);
  const found = appDirs.find((d) => exists(path.join(d, 'package.json')));
  if (found) {
    let ver = 'unknown';
    try {
      ver = JSON.parse(fs.readFileSync(path.join(found, 'package.json'), 'utf8')).version;
    } catch { /* 版本读不到不影响主流程 */ }
    out.appDir = found;
    out.appVersion = ver;
    out.checks.push(check('ok', 'dsh-app', `DSH Desktop app ${ver} @ ${found}`));
  } else {
    out.checks.push(check('warn', 'dsh-app', '未在常见路径找到 DSH Desktop app 目录', '若 DSH 装在自定义路径，peer 依赖由该 app 解析，需人工确认'));
  }

  // 5. profile node_modules 可写
  const nm = path.join(profile, 'node_modules');
  try {
    fs.accessSync(profile, fs.constants.W_OK);
    out.checks.push(check('ok', 'profile-writable', `可写：${profile}`));
  } catch {
    out.checks.push(check('blocker', 'profile-readonly', `不可写：${profile}`, '检查目录 ACL 或用管理员身份运行'));
  }
  out.checks.push(exists(nm) ? check('ok', 'node-modules', `node_modules 存在`) : check('warn', 'node-modules', 'node_modules 不存在，junction 目标父目录会缺失', '先让 DSH 正常启动一次完成依赖安装'));

  // 6. 旧插件残留
  out.legacyPaths = {
    connect: path.join(nm, 'dsh-workbuddy-connect'),
    guardVendor: path.join(profile, 'vendor', 'dsh-wb400-guard'),
    guardLink: path.join(nm, 'dsh-wb400-guard'),
    cnFixVendor: path.join(profile, 'vendor', 'dsh-workbuddy-cn-fix'),
    cnFixLink: path.join(nm, 'dsh-workbuddy-cn-fix'),
  };

  // 7. 日志目录
  const logsDir = path.join(home, 'logs');
  out.logsDir = logsDir;
  out.guardLog = path.join(logsDir, 'dsh-wb400-guard.jsonl');
  out.checks.push(
    exists(logsDir)
      ? check('ok', 'logs-dir', `日志目录：${logsDir}`)
      : check('warn', 'logs-dir', `日志目录不存在：${logsDir}`, '安装完成后由插件首次写入时自动创建'),
  );

  out.ok = !out.checks.some((c) => c.level === 'blocker');
  return out;
}

export function summarize(env) {
  const blockers = env.checks.filter((c) => c.level === 'blocker');
  const warns = env.checks.filter((c) => c.level === 'warn');
  return { blockers, warns, ok: env.ok };
}

export function formatEnvironment(env) {
  const lines = [];
  const mark = { ok: 'PASS', warn: 'WARN', blocker: 'FAIL' };
  lines.push(`环境：node ${env.node} / profile ${env.profile}`);
  for (const c of env.checks) {
    lines.push(`  [${mark[c.level]}] ${c.id.padEnd(18)} ${c.detail}`);
    if (c.fix) lines.push(`         ↳ 处理：${c.fix}`);
  }
  return lines.join('\n');
}

export { isJunction, lexists };
