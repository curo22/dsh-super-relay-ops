// 只做一件事：安全读写 DSH profile 的 package.json。
// 背景坑（必须继承）：中文用户名（罗雨）下用 PowerShell 的 ConvertTo-Json | Set-Content
// 会把 UTF-8 当 GBK 解码再编码，路径变乱码并写 BOM，DSH 热重载报
// SyntaxError: Unexpected token 'ï»¿'。所以这里全程 Node Buffer + utf8，写完回读校验。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
export const REPLACEMENT = '\uFFFD';

export function stamp(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function dshHome() {
  const env = process.env.DSH_HOME;
  if (env && env.trim()) return env.trim();
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  return path.join(home, '.dsh');
}

export function defaultProfile() {
  const env = process.env.DSH_PROFILE_DIR;
  if (env && env.trim()) return env.trim();
  return path.join(dshHome(), 'profiles', 'desktop');
}

export function readRaw(file) {
  const buf = fs.readFileSync(file);
  const hasBOM = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  return { buf, hasBOM, text, bytes: buf.length };
}

export function parseManifest(file) {
  const { text, hasBOM, bytes } = readRaw(file);
  let json;
  try {
    json = JSON.parse(text);
  } catch (error) {
    const err = new Error(`manifest 解析失败:BOM=${hasBOM} bytes=${bytes} ${file} :: ${error.message}`);
    err.code = 'MANIFEST_PARSE';
    err.hasBOM = hasBOM;
    throw err;
  }
  return { json, hasBOM, bytes, text };
}

/** 收集所有非 ASCII 字符串值 + 它们在 JSON 里的落点，用于写回后逐字节校验。 */
export function nonAsciiValues(json) {
  const out = [];
  const walk = (node, at) => {
    if (typeof node === 'string') {
      if (/[^\x00-\x7f]/.test(node)) out.push({ at, value: node });
      return;
    }
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${at}[${i}]`));
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) walk(v, at ? `${at}.${k}` : k);
    }
  };
  walk(json, '');
  return out;
}

/** 读 → 改 → 写 → 回读校验。mutate 收到 json 后原地修改。 */
export function mutateManifest(file, mutate, options = {}) {
  const before = parseManifest(file);
  const guard = nonAsciiValues(before.json);
  const backupDir = options.backupDir;
  let backup = null;
  if (backupDir) {
    fs.mkdirSync(backupDir, { recursive: true });
    backup = path.join(backupDir, `package.json.bak-${stamp()}`);
    fs.copyFileSync(file, backup);
  }
  const json = before.json;
  mutate(json);
  const text = `${JSON.stringify(json, null, 2)}\n`;
  fs.writeFileSync(file, Buffer.from(text, 'utf8'));
  const after = readRaw(file);
  const problems = [];
  if (after.hasBOM) problems.push('写回后出现 UTF-8 BOM（EF BB BF）');
  if (after.text.includes(REPLACEMENT)) problems.push('写回后出现 U+FFFD 替换字符（编码已损坏）');
  let reparsed;
  try {
    reparsed = JSON.parse(after.text);
  } catch (error) {
    problems.push(`写回后无法再次 JSON.parse：${error.message}`);
  }
  if (reparsed) {
    const left = new Set(nonAsciiValues(reparsed).map((x) => x.value));
    for (const { at, value } of guard) {
      const stillThere = JSON.stringify(reparsed).includes(JSON.stringify(value).slice(1, -1));
      if (!stillThere) problems.push(`非 ASCII 值丢失：${at} = ${value}`);
      void left;
    }
  }
  if (problems.length) {
    if (backup) {
      fs.copyFileSync(backup, file);
      problems.push(`已自动回滚到备份 ${backup}`);
    }
    const err = new Error(`manifest 写回校验失败：\n- ${problems.join('\n- ')}`);
    err.code = 'MANIFEST_WRITE';
    err.problems = problems;
    throw err;
  }
  return { backup, before: before.json, after: reparsed, bytes: after.bytes };
}

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function listBundles(json) {
  const raw = json?.dsh?.profile?.bundles;
  return Array.isArray(raw) ? raw.slice() : [];
}

export function readBundles(json) {
  return listBundles(json);
}

export function depsOf(json) {
  return json && typeof json.dependencies === 'object' && json.dependencies ? json.dependencies : {};
}

export const LEGACY = [
  { name: 'dsh-workbuddy-connect', why: '旧 provider 注册方；与合并包同时启用会重复注册 llm-workbuddy' },
  { name: 'dsh-wb400-guard', why: '旧 fetch 清洗方；与合并包同时启用会二次改写（@ → (at) → 再扫）' },
  { name: 'dsh-workbuddy-cn-fix', why: '更早的 @ → (at) 实现，已被 wb400-guard 覆盖' },
];

export function detectLegacy(json) {
  const deps = depsOf(json);
  const bundles = listBundles(json);
  return LEGACY.map((item) => ({
    ...item,
    inDeps: Object.prototype.hasOwnProperty.call(deps, item.name),
    depSpec: Object.prototype.hasOwnProperty.call(deps, item.name) ? deps[item.name] : null,
    bundleIndex: bundles.indexOf(item.name),
  }));
}

export function isJunction(p) {
  try {
    const st = fs.lstatSync(p);
    return st.isSymbolicLink();
  } catch {
    return false;
  }
}

export function exists(p) {
  try {
    fs.statSync(p);
    return true;
  } catch {
    return false;
  }
}

export function lexists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** 简单的 engines 判定，只支持 "^A.B.C || >=D.0.0" 这类本仓库用到的写法。 */
export function satisfies(version, range) {
  const v = String(version).split('-')[0].split('.').map(Number);
  const cmp = (a, b) => {
    for (let i = 0; i < 3; i += 1) {
      const d = (a[i] || 0) - (b[i] || 0);
      if (d !== 0) return d < 0 ? -1 : 1;
    }
    return 0;
  };
  const parse = (s) => s.trim().split('.').map((n) => Number(n.replace(/[^0-9]/g, '')) || 0);
  return String(range)
    .split('||')
    .map((part) => part.trim())
    .some((part) => {
      if (!part) return false;
      if (part.startsWith('^')) {
        const t = parse(part.slice(1));
        if (cmp(v, t) < 0) return false;
        return t[0] > 0 ? v[0] === t[0] : t[1] > 0 ? v[0] === 0 && v[1] === t[1] : v[0] === 0 && v[1] === 0 && v[2] === t[2];
      }
      if (part.startsWith('>=')) return cmp(v, parse(part.slice(2))) >= 0;
      if (part.startsWith('>')) return cmp(v, parse(part.slice(1))) > 0;
      if (part.startsWith('<=')) return cmp(v, parse(part.slice(2))) <= 0;
      if (part.startsWith('<')) return cmp(v, parse(part.slice(1))) < 0;
      return cmp(v, parse(part)) === 0;
    });
}
