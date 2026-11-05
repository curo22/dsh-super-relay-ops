import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { install, plan } from './lib/deploy.mjs';
import { parseManifest, readRaw, listBundles } from './lib/manifest.mjs';

const real = 'C:/Users/罗雨/.dsh/profiles/desktop/package.json';
const dry = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-rehearsal-'));
fs.mkdirSync(path.join(dry, 'node_modules'), { recursive: true });
fs.mkdirSync(path.join(dry, 'vendor'), { recursive: true });
// 用真实 manifest 原字节拷贝，保证含 24 项 bundles 与中文 link 依赖
fs.copyFileSync(real, path.join(dry, 'package.json'));
// connect 必须可解析
fs.mkdirSync(path.join(dry, 'node_modules', 'dsh-workbuddy-connect'), { recursive: true });
fs.writeFileSync(path.join(dry, 'node_modules', 'dsh-workbuddy-connect', 'package.json'), '{"name":"dsh-workbuddy-connect","version":"0.7.6"}');

const before = parseManifest(path.join(dry, 'package.json')).json;
console.log('RIAL profile 演练副本：' + dry);
console.log('原始 bundles=' + listBundles(before).length + '，末三项=' + JSON.stringify(listBundles(before).slice(-3)));
console.log('中文依赖值=' + JSON.stringify(before.dependencies['@local/dsh-whale-maid-preset']));
console.log('');

const p = plan({ profile: dry, source: 'C:/Users/罗雨/新目录/dsh-super-relay' });
console.log('plan.ok=' + p.ok + ' conflicts=' + JSON.stringify(p.conflicts));
console.log('');

const r = install({ profile: dry, source: 'C:/Users/罗雨/新目录/dsh-super-relay' });
console.log('install.ok=' + r.ok);
if (!r.ok) { console.log('error=' + r.error); process.exit(1); }
console.log('linkResult=' + r.linkResult + '  newHash=' + r.newHash.slice(0, 16) + '…');
console.log('retired=' + JSON.stringify(r.retired, null, 2));
console.log('tests=' + JSON.stringify(r.tests.map(t => ({ status: t.status, files: t.files?.length, summary: t.summary })), null, 2));
console.log('');

const after = parseManifest(path.join(dry, 'package.json')).json;
const raw = readRaw(path.join(dry, 'package.json'));
console.log('安装后 bundles(' + listBundles(after).length + ')=' + JSON.stringify(listBundles(after).slice(-4)));
console.log('connect 依赖=' + JSON.stringify(after.dependencies['dsh-workbuddy-connect']));
console.log('wb400 依赖=' + JSON.stringify(after.dependencies['dsh-wb400-guard']));
console.log('super-relay 依赖=' + JSON.stringify(after.dependencies['dsh-super-relay']));
console.log('中文依赖值=' + JSON.stringify(after.dependencies['@local/dsh-whale-maid-preset']));
console.log('BOM=' + raw.hasBOM + '  U+FFFD=' + raw.text.includes('\uFFFD') + '  bytes=' + raw.bytes);
console.log('备份=' + r.manifestBackup);
