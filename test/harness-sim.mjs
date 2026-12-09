/**
 * 高保真模拟 DSH 的 agent/pre-step 瀑布，验证注入不会炸、形状对得上真实消息。
 *
 *   node test/harness-sim.mjs [标题关键词]
 *
 * 和 selftest.mjs 的区别：这里模拟的是**真实调用约定**
 *   - 监听器签名 (payload, next)，next 是续行函数（不是第一个参数）
 *   - 瀑布里同时挂别的插件（模仿 dsh-purge 的过滤层），验证互不干扰
 *   - 注入出来的消息跟存档里真实 user/message 逐字段比对
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';

const MOD = path.join(import.meta.dirname, '..', 'lib', 'index.js');
const mod = await import(pathToFileURL(MOD).href);

let fail = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? '✅' : '❌'} ${msg}`);
  if (!cond) fail++;
};

/* ---------- 1. 装插件 ---------- */
let cmd = null;
const preSteps = [];
mod.apply({
  get: (k) => (k === 'commands' ? { register: (d) => { cmd = d; } } : null),
  on: (evt, fn) => {
    if (evt === 'agent/pre-step') preSteps.push(fn);
    return () => {};
  },
});
ok(!!cmd, '命令 cue 已注册');
ok(preSteps.length === 1, 'pre-step 已挂载');

/* ---------- 2. 模拟瀑布：别的插件先，我们后 ---------- */
// 模仿 dsh-purge 的过滤层（真实签名 async (_payload, next)）
const purgeLike = async (_payload, next) => {
  const decision = await next();
  if (!decision) return decision;
  const incoming = Array.isArray(decision.messages) ? decision.messages : [];
  const kept = incoming.filter((m) => !(m && m.__drop === true));
  return { ...decision, messages: kept };
};

const baseMessages = [
  { role: 'system', content: [{ type: 'text', text: '（系统提示）' }] },
  { role: 'user', id: 'real-user-1', content: [{ type: 'text', text: '（用户这一轮真正说的话）' }] },
];

// 逆序组合成瀑布：数组末尾是最外层
const buildPipeline = (list, decision) => {
  const chain = [...list].reverse().reduce(
    (next, fn) => () => fn({ session: { id: 'sim' }, turn: 1 }, next),
    async () => decision
  );
  return chain;
};

const pipeline = () => buildPipeline([purgeLike, ...preSteps], { mode: 'full', taskKind: 'general', messages: baseMessages });

/* ---------- 3. 装载 ---------- */
const kw = process.argv[2] || 'Superagent@11-23';
const loaded = await cmd.handler({ rawInput: kw, sessionId: 'sim-self' });
console.log(`\n装载：${loaded.kind} — ${String(loaded.text).split('\n')[0]}`);
ok(loaded.kind === 'success', '装载成功');

/* ---------- 4. 第一轮：应注入，且不抛错 ---------- */
let d1;
try {
  d1 = await pipeline()();
  ok(true, 'pre-step 瀑布跑通，没抛 "next is not a function"');
} catch (e) {
  ok(false, `pre-step 抛错：${e.message}`);
  process.exit(1);
}

ok(Array.isArray(d1.messages), 'decision.messages 仍然是数组');
ok(d1.messages.length === baseMessages.length + 1, `消息从 ${baseMessages.length} 条变 ${d1.messages.length} 条（+1）`);
ok(d1.messages[0]?.source?.kind === (process.env.DSH_CUE_SOURCE || 'session-reference'), '注入的是第一条，source.kind 正确');
ok(d1.messages[d1.messages.length - 1].content[0].text.includes('真正说的话'), '用户原话仍排在最后，没被挤掉');

/* ---------- 5. 形状比对：跟存档里真实 user/message 对齐 ---------- */
let realUser = null;
const root = path.join(os.homedir(), '.dsh', 'sessions');
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
outer: for (const ws of fs.readdirSync(root).slice(0, 40)) {
  let names = [];
  try { names = fs.readdirSync(path.join(root, ws)); } catch { continue; }
  for (const s of names.slice(0, 5)) {
    const f = path.join(root, ws, s, 'session.v4.jsonl.zstd');
    let buf;
    try { buf = fs.readFileSync(f); } catch { continue; }
    const offs = [];
    let i = -1;
    while ((i = buf.indexOf(MAGIC, i + 1)) !== -1) offs.push(i);
    for (let k = 0; k < Math.min(offs.length, 30); k++) {
      const end = k + 1 < offs.length ? offs[k + 1] : buf.length;
      let txt;
      try { txt = zlib.zstdDecompressSync(buf.subarray(offs[k], end)).toString('utf8'); } catch { continue; }
      for (const line of txt.split('\n')) {
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'user/message' && (ev.data?.source?.kind ?? 'user') === 'user') { realUser = ev.data; break outer; }
      }
    }
  }
}

if (realUser) {
  const realKeys = Object.keys(realUser).sort().join(',');
  const mineKeys = Object.keys(d1.messages[0]).sort().join(',');
  console.log(`\n真实 user/message 字段：${realKeys}`);
  console.log(`注入消息字段：        ${mineKeys}`);
  ok(mineKeys === realKeys, '字段集合与真实用户消息完全一致');
  ok(
    Object.keys(realUser.source).every((k) => k in d1.messages[0].source) || realUser.source.kind !== 'user',
    `source 覆盖了真实字段（真实：${Object.keys(realUser.source).join(',')}）`
  );
} else {
  console.log('\n⚠️ 没找到真实样本，跳过形状比对');
}

/* ---------- 6. 第二轮：不应再注入 ---------- */
const d2 = await pipeline()();
ok(d2.messages.length === baseMessages.length, `第二轮回到 ${d2.messages.length} 条，不重复注入`);

/* ---------- 7. 落盘模式：文件真的能按目录定位到内容 ---------- */
const text = d1.messages[0].content[0].text;
const m = text.match(/^([A-Z]:\\.+\.md)$/m);
if (m) {
  const file = m[1];
  const body = fs.readFileSync(file, 'utf8');
  ok(fs.existsSync(file), `落盘文件存在：${path.basename(file)}（${(body.length / 1000).toFixed(0)}k 字）`);
  ok(text.length < 4000, `注入的目录指针仅 ${text.length} 字，不是全文`);
  ok(body.length > text.length * 10, `全文（${body.length} 字）远大于注入部分，比值 ${(body.length / text.length).toFixed(0)}×`);
  const lines = body.split('\n');
  const mid = lines.slice(Math.floor(lines.length / 2), Math.floor(lines.length / 2) + 2).join('\n');
  ok(mid.length > 0, `中间段落可读：${mid.slice(0, 60)}…`);
} else {
  console.log('（内联模式，跳过落盘检查）');
}

/* ---------- 8. 兼容性：老签名 preStep(next) ---------- */
try {
  await preSteps[0]((async () => ({ messages: baseMessages })));
  ok(true, '兼容老签名 preStep(next)');
} catch (e) {
  ok(false, `老签名崩了：${e.message}`);
}

console.log(`\n${fail === 0 ? '全部通过' : `${fail} 项失败`}`);
process.exit(fail === 0 ? 0 : 1);
