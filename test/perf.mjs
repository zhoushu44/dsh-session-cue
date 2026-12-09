/**
 * 真实场景性能测量：不清缓存，模拟重启后第一次用 /cue 的完整体验。
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';

const MOD = path.join(import.meta.dirname, '..', 'lib', 'index.js');
const cacheFile = path.join(os.homedir(), '.dsh', 'plugins', 'dsh-session-cue', '.title-cache.json');

const ms = (t) => `${(Number(t) / 1e6).toFixed(0)}ms`;
const now = () => Number(process.hrtime.bigint());

async function boot(tag) {
  const mod = await import(pathToFileURL(MOD).href + `?${tag}=${Date.now()}`);
  let cmd = null;
  mod.apply({ get: (k) => (k === 'commands' ? { register: (d) => { cmd = d; } } : null), on: () => () => {} });
  return cmd;
}

const cacheSize = fs.existsSync(cacheFile) ? (fs.statSync(cacheFile).size / 1024).toFixed(0) + 'KB' : '无';
console.log(`标题缓存：${cacheSize}\n`);

/* ---- 场景 A：重启后（进程内冷、磁盘缓存热） ---- */
let cmd = await boot('A');
let t = now();
await cmd.handler({ rawInput: 'list', sessionId: 'x' });
console.log(`A 重启后第 1 次 /cue list        ${ms(now() - t)}`);

t = now();
await cmd.handler({ rawInput: 'list', sessionId: 'x' });
console.log(`A 第 2 次 /cue list（内存热）    ${ms(now() - t)}`);

t = now();
const r = await cmd.handler({ rawInput: '复制名单', sessionId: 'x' });
console.log(`A 装载小对话（3.4k 字，内联）     ${ms(now() - t)}`);

t = now();
const r2 = await cmd.handler({ rawInput: '淘宝上架知识库', sessionId: 'x' });
console.log(`A 装载中对话（20.7k 字，落盘）    ${ms(now() - t)}`);
const f2 = (String(r2.text).match(/全文：(.+\.md)/) || [])[1];
if (f2) console.log(`   → 落盘 ${(fs.statSync(f2).size / 1024).toFixed(0)}KB`);

/* ---- 场景 B：大会话 ---- */
t = now();
const r3 = await cmd.handler({ rawInput: 'Superagent@11-23', sessionId: 'x' });
const bigMs = now() - t;
const f3 = (String(r3.text).match(/全文：(.+\.md)/) || [])[1];
console.log(`A 装载大会话（89.6 万字，落盘）    ${ms(bigMs)}`);
if (f3) console.log(`   → 落盘 ${(fs.statSync(f3).size / 1048576).toFixed(2)}MB，${(fs.statSync(f3).size / 1024 / 1024).toFixed(1)}MB 写盘`);

/* ---- 场景 C：完全没有缓存（首次使用 / 缓存被删） ---- */
if (fs.existsSync(cacheFile)) fs.unlinkSync(cacheFile);
cmd = await boot('C');
t = now();
await cmd.handler({ rawInput: '复制名单', sessionId: 'x' });
console.log(`C 首次使用（无缓存，建全量索引）  ${ms(now() - t)}`);
t = now();
await cmd.handler({ rawInput: '复制名单', sessionId: 'x' });
console.log(`C 之后每次 /cue（索引已就绪）     ${ms(now() - t)}`);

/* ---- 场景 D：每轮预注入钩子的空转成本 ---- */
const mod = await import(pathToFileURL(MOD).href);
const hooks = [];
mod.apply({ get: () => null, on: (e, f) => (e === 'agent/pre-step' ? hooks.push(f) : 0) || (() => {}) });
const next = async () => ({ mode: 'full', taskKind: 'general', messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] });
const N = 50000;
t = now();
for (let i = 0; i < N; i++) await hooks[0]({ session: { id: 'x' } }, next);
const per = Number(now() - t) / N;
console.log(`\nD 每轮钩子开销（无装载时）        ${(per / 1e6).toFixed(4)}ms/轮  → 5 万轮累计 ${(per * N / 1e9).toFixed(2)}s`);
