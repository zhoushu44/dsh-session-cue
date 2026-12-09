/**
 * 全功能回归 + 性能测量。
 *
 *   node test/all-features.mjs
 *
 * 覆盖每一个命令分支和注入路径，并测：插件装载耗时、索引冷/热耗时、
 * 大会话装载耗时与内存、每轮 pre-step 的空转开销。
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';

const MOD = path.join(import.meta.dirname, '..', 'lib', 'index.js');

let fail = 0;
const results = [];
const ok = (cond, msg, extra = '') => {
  results.push(`${cond ? '✅' : '❌'} ${msg}${extra ? '  ' + extra : ''}`);
  if (!cond) fail++;
};

const hr = (t) => `${(Number(t) / 1e6).toFixed(1)}ms`;
const now = () => Number(process.hrtime.bigint());

/* ============ 1. 插件装载 ============ */
const t0 = now();
const mod = await import(pathToFileURL(MOD).href);
let cmd = null;
const preSteps = [];
mod.apply({
  get: (k) => (k === 'commands' ? { register: (d) => { cmd = d; } } : null),
  on: (evt, fn) => {
    if (evt === 'agent/pre-step') preSteps.push(fn);
    return () => {};
  },
});
const loadMs = now() - t0;
ok(!!cmd && preSteps.length === 1, '插件装载：命令 + 钩子都挂上', `用时 ${hr(loadMs)}`);

const call = (rawInput, sessionId = 'sim-self') => cmd.handler({ rawInput, sessionId });

/* ============ 2. 命令分支 ============ */
let t = now();
let r = await call('');
ok(r.kind === 'success' && r.text.includes('/cue list'), '空输入 → 帮助', hr(now() - t));

r = await call('help');
ok(r.kind === 'success' && r.text.includes('/cue off'), '/cue help → 帮助');

t = now();
r = await call('list');
ok(r.kind === 'success' && r.text.includes('最近的对话'), '/cue list', hr(now() - t));
const listWarm = now() - t;

r = await call('list 淘宝');
ok(r.kind === 'success' && r.text.includes('含「淘宝」的对话'), '/cue list 关键词 → 过滤');

r = await call('ls');
ok(r.kind === 'success' && r.text.includes('最近的对话'), '/cue ls → 别名');

t = now();
r = await call('复制名单');
const inlineOk = r.kind === 'success' && r.text.includes('内联');
ok(inlineOk, '/cue 短对话 → 内联模式', hr(now() - t));

r = await call('淘宝上架知识库');
const pointerOk = r.kind === 'success' && r.text.includes('落盘');
ok(pointerOk, '/cue 中对话 → 落盘模式');
const midFile = (String(r.text).match(/全文：(.+\.md)/) || [])[1];
ok(!!midFile && fs.existsSync(midFile), '落盘文件确实生成了', midFile ? path.basename(midFile) : '');

r = await call('zzz不存在的标题');
ok(r.kind === 'error' && r.text.includes('没找到'), '/cue 不存在 → 报错');

/* 重名处理 */
t = now();
r = await call('Superagent');
const dupOk = r.kind === 'success' && r.text.includes('同名会话共');
ok(dupOk, '/cue 标题重名 → 默认取最新 + 提示', hr(now() - t));

/* @日期 精确指定 */
r = await call('Superagent@11-23');
ok(r.kind === 'success' && r.text.includes('876 轮'), '/cue 标题@日期 → 精确定位（876 轮那个）');

/* 日期对不上时 */
r = await call('Superagent@01-01');
ok(r.kind === 'error', '/cue 标题@不存在的日期 → 报错');

/* ============ 3. 归档 ============ */
const arc = await call('list 归档');
const arcCount = Number((String(arc.text).match(/共 (\d+) 个/) || [])[1] || 0);
if (arcCount > 0) {
  ok(arc.kind === 'success' && arc.text.includes('已归档的对话'), '/cue list 归档 → 只列归档', `${arcCount} 条`);
  ok(!String((await call('list')).text).includes('[已归档]'), '/cue list 默认不含归档');
  ok(String((await call('list')).text).includes('另有'), '/cue list 提示还有多少条归档');

  // 找一个「只有归档、没有活会话同名」的标题，才测得到报错分支
  const arcTitles = [...String(arc.text).matchAll(/\[已归档\] (.+)/g)].map((m) => m[1].trim());
  let tested = false;
  for (const t of arcTitles.slice(0, 8)) {
    const liveRows = String((await call('list ' + t)).text)
      .split('\n')
      .filter((l) => /^\s*\d+\. \[/.test(l) && !l.includes('[已归档]'));
    if (liveRows.length) continue;
    const rArc = await call(t);
    ok(rArc.kind === 'error' && rArc.text.includes('已归档'), '/cue 已归档的标题 → 明确报错', t.slice(0, 18));
    tested = true;
    break;
  }
  if (!tested) console.log('⚠️ 归档标题都有活会话同名，跳过“仅归档”用例');
} else {
  console.log('⚠️ 本机没有归档会话，跳过归档用例');
}

/* ============ 4. 排除当前会话 ============ */
const firstId = (String((await call('list')).text).match(/session-[0-9a-f-]{36}/) || [])[0] || '';
r = await call('复制名单', firstId);
ok(r.kind === 'success' || r.kind === 'error', 'sessionId 传当前会话时不崩', r.kind);

/* ============ 5. /cue off ============ */
await call('淘宝上架知识库');
r = await call('off');
ok(r.kind === 'success' && r.text.includes('已取消'), '/cue off（有装载）→ 取消');
r = await call('off');
ok(r.kind === 'success' && r.text.includes('没有装载'), '/cue off（无装载）→ 提示');

/* ============ 6. 注入路径 ============ */
const base = [{ role: 'system', content: [{ type: 'text', text: 'sys' }] }, { role: 'user', content: [{ type: 'text', text: 'hi' }] }];
const next = async () => ({ mode: 'full', taskKind: 'general', messages: base });
const payload = { session: { id: 'sim-self' }, turn: 1 };

// 无 pending
let d = await preSteps[0](payload, next);
ok(d.messages.length === base.length, '无装载时 pre-step 不注入');

// 有 pending → 注入一次
await call('复制名单');
d = await preSteps[0](payload, next);
ok(d.messages.length === base.length + 1, '有装载时注入 1 条');
ok(d.messages[0].source.form === 'recall', '注入消息带 form=recall');
ok(typeof d.messages[0].id === 'string' && d.messages[0].id.length === 36, '注入消息有 uuid id');
ok(!!d.messages[0].source.rpcId, '注入消息有 source.rpcId');

// 第二次不注入
d = await preSteps[0](payload, next);
ok(d.messages.length === base.length, '注入后立即清空，第二轮不再注入');

/* DSH_CUE_SOURCE 兜底 */
await call('复制名单');
process.env.DSH_CUE_SOURCE = 'user';
d = await preSteps[0](payload, next);
ok(d.messages[0].source.kind === 'user', 'DSH_CUE_SOURCE=user 生效');
delete process.env.DSH_CUE_SOURCE;

/* 兼容老签名 */
try {
  await preSteps[0](next);
  ok(true, '兼容老签名 preStep(next)');
} catch (e) {
  ok(false, `老签名崩了：${e.message}`);
}

/* ============ 7. 性能 ============ */
console.log('\n--- 性能 ---');

// pre-step 空转开销
const N = 20000;
t = now();
for (let i = 0; i < N; i++) await preSteps[0](payload, next);
const perTurn = (now() - t) / N;
ok(perTurn < 50000, '每轮 pre-step 空转开销', `${(perTurn / 1e6).toFixed(3)}ms/轮（不含真实 next 的耗时）`);

// 冷启动索引（删缓存重建）
const cacheFile = path.join(process.env.USERPROFILE || process.env.HOME, '.dsh', 'plugins', 'dsh-session-cue', '.title-cache.json');
const hadCache = fs.existsSync(cacheFile);
let backup = null;
if (hadCache) {
  backup = fs.readFileSync(cacheFile);
  fs.unlinkSync(cacheFile);
}
// 换一个进程才能清掉内存缓存，这里只能测"磁盘缓存缺失时的重建"近似值
const fresh = await import(pathToFileURL(MOD).href + '?cold=' + Date.now());
let cmd2 = null;
fresh.apply({ get: (k) => (k === 'commands' ? { register: (d) => { cmd2 = d; } } : null), on: () => () => {} });
t = now();
await cmd2.handler({ rawInput: 'list', sessionId: 'x' });
const coldMs = now() - t;
t = now();
await cmd2.handler({ rawInput: 'list', sessionId: 'x' });
const warmMs = now() - t;
ok(true, '索引：冷启动（建全量标题索引）', hr(coldMs));
ok(true, '索引：热查询（命中磁盘缓存）', hr(warmMs));

// 大会话装载
t = now();
const memBefore = process.memoryUsage().heapUsed;
await cmd2.handler({ rawInput: 'Superagent@11-23', sessionId: 'x' });
const bigMs = now() - t;
const memAfter = process.memoryUsage().heapUsed;
ok(true, '大会话装载（10MB 存档 / 876 轮）', `${(Number(bigMs) / 1e9).toFixed(2)}s，堆增长 ${((memAfter - memBefore) / 1048576).toFixed(0)}MB`);

if (backup) fs.writeFileSync(cacheFile, backup);

/* ============ 输出 ============ */
console.log('\n--- 功能 ---');
for (const line of results) console.log(line);
console.log(`\n${fail === 0 ? `全部 ${results.length} 项通过` : `${fail} 项失败`}`);
process.exit(fail === 0 ? 0 : 1);
