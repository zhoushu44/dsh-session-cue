/**
 * 离线自测：不装进 DSH，用假的 ctx 把插件跑一遍。
 *
 *   node test/selftest.mjs
 *
 * 验证三件事：
 *   1. 命令能注册、能列出会话
 *   2. 能按标题匹配并装载一个真实会话
 *   3. agent/pre-step 只注入一次（用完即弃，不跨轮累积）
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const here = import.meta.dirname;
const modPath = path.join(here, '..', 'lib', 'index.js');
const mod = await import(pathToFileURL(modPath).href);

console.log('导出：', Object.keys(mod).join(', '));
console.log('name =', mod.name, '| inject =', JSON.stringify(mod.inject));

let registered = null;
let preStep = null;

const ctx = {
  get: (k) => (k === 'commands' ? { register: (def) => { registered = def; } } : null),
  on: (evt, fn, opts) => {
    if (evt === 'agent/pre-step') preStep = fn;
    console.log(`ctx.on(${evt}) opts=${JSON.stringify(opts)}`);
    return () => {};
  },
};

mod.apply(ctx);
console.log('命令已注册：', registered && registered.name, '| pre-step 已挂：', !!preStep);

if (!registered || !preStep) {
  console.error('❌ 注册失败');
  process.exit(1);
}

const call = (rawInput) => registered.handler({ rawInput, sessionId: 'session-selftest-not-real' });

console.log('\n===== /cue list =====');
let r = await call('list');
console.log(r.kind, '\n' + String(r.text).slice(0, 600));

console.log('\n===== /cue list 关键词 =====');
const firstTitle = (String(r.text).match(/\]\s*(.+)$/m) || [])[1];
if (firstTitle) {
  r = await call(`list ${firstTitle.trim().slice(0, 4)}`);
  console.log(r.kind, '\n' + String(r.text).slice(0, 400));
}

console.log('\n===== /cue 装载一个真实会话 =====');
const kw = process.argv[2] || (firstTitle ? firstTitle.trim().slice(0, 6) : '');
r = await call(kw);
console.log(r.kind, '\n' + String(r.text));

console.log('\n===== 跑 pre-step（应注入 1 条）=====');
const next = async () => ({
  messages: [{ role: 'user', content: [{ type: 'text', text: '（用户这一轮真正说的话）' }] }],
});
// 真实签名是 (payload, next)，payload 里放点东西证明它被正确忽略
const payload = { session: { id: 'selftest' }, turn: 1 };
const d1 = await preStep(payload, next);
console.log('注入后消息条数：', d1.messages.length);
const head = d1.messages[0];
console.log('第一条 role =', head.role, '| source =', JSON.stringify(head.source));
console.log('第一条正文前 300 字：\n' + String(head.content?.[0]?.text || '').slice(0, 300));

console.log('\n===== 再跑一次 pre-step（应该不再注入）=====');
const d2 = await preStep(payload, next);
console.log('消息条数：', d2.messages.length, d2.messages.length === 1 ? '✅ 用完即弃生效' : '❌ 还在累积');

console.log('\n===== 兼容老签名 preStep(next) =====');
const d3 = await preStep(next);
console.log('不报错，消息条数：', d3.messages.length, d3.messages.length === 1 ? '✅ 兼容' : '⚠️ 又注入了');
