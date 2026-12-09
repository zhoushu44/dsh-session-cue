/**
 * dsh-session-cue — 把另一个对话的完整内容注入当前对话
 *
 * 用法（在任意对话的输入框里）：
 *   /cue list              列出最近的对话
 *   /cue 淘宝上架           把标题含「淘宝上架」的那个对话全文装载进来
 *   /cue 淘宝上架 30000     同上，限制 30000 字
 *   /cue off               取消已装载但还没发出去的内容
 *
 * 设计：命令只"装填"，真正的注入发生在下一轮发送时的 agent/pre-step 里，
 * 且注入一次就清空 —— 不常驻、不跨轮累积。
 * 零依赖：只用 Node 内置模块，读会话靠 zlib.zstdDecompressSync 逐帧解压。
 */
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

export const name = 'dsh-session-cue';
export const inject = [];

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
// 小对话直接内联；超过这个字数就落盘，只注入目录指针，避免大段内容进入对话历史
const INLINE_LIMIT = 6000;
// v4 是当前格式；v3 是旧存档（本机还有 136 个），事件结构一致，同样能读
const FILE_NAMES = ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd'];

/* ---------------- 存档读取 ---------------- */

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}
function sessionsRoot() {
  return path.join(dshHome(), 'sessions');
}

/**
 * DSH 归档 = 删掉存档文件、目录留空。标题只剩在
 * storages/session_projcache/sessions/session-<uuid>.json 的 record.rows.title.val。
 */
function projCacheTitle(sessionName) {
  const f = path.join(dshHome(), 'storages', 'session_projcache', 'sessions', `${sessionName}.json`);
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    const t = j?.record?.rows?.title?.val;
    if (typeof t === 'string' && t.trim()) return t.trim();
  } catch {
    /* 读不到就算了 */
  }
  return '(已归档)';
}

/** 目录名 <-> 真实路径：--E-360MoveData-...-~751F~610F...-- */
function decodeWs(name) {
  let s = name.replace(/^--/, '').replace(/--$/, '');
  s = s.replace(/~([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  s = s.replace(/^([A-Za-z])-/, '$1:\\');
  return s.replace(/-/g, '\\');
}

/**
 * 我们只关心这三种事件，其余（tool/call、tool/result 等）占了 95% 的字节。
 * 直接在 Buffer 上预筛，命中才 toString + JSON.parse ——
 * 一个 10MB 存档解压出 66MB，全转字符串再解析要好几秒。
 */
const B_USER = Buffer.from('"type":"user/message"');
const B_ASSIST = Buffer.from('"type":"assistant/message"');
const B_TITLE = Buffer.from('"type":"session/title"');
const NL_BYTE = 0x0a;

/** 一行是否可能是我们关心的事件（只看前 200 字节） */
function interesting(buf, s, e) {
  const probe = buf.subarray(s, Math.min(e, s + 200));
  return probe.indexOf(B_USER) !== -1 || probe.indexOf(B_ASSIST) !== -1 || probe.indexOf(B_TITLE) !== -1;
}

/** 逐帧解压，onEvent 返回 false 可提前停止 */
function scanSession(file, onEvent) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return;
  }
  const offs = [];
  let i = -1;
  while ((i = buf.indexOf(MAGIC, i + 1)) !== -1) offs.push(i);
  for (let k = 0; k < offs.length; k++) {
    const end = k + 1 < offs.length ? offs[k + 1] : buf.length;
    let txt;
    try {
      txt = zlib.zstdDecompressSync(buf.subarray(offs[k], end)); // 保持 Buffer
    } catch {
      continue;
    }
    let start = 0;
    while (start < txt.length) {
      let nl = txt.indexOf(NL_BYTE, start);
      if (nl === -1) nl = txt.length;
      const s = start;
      start = nl + 1;
      if (nl <= s) continue;
      if (!interesting(txt, s, nl)) continue;
      let ev;
      try {
        ev = JSON.parse(txt.toString('utf8', s, nl));
      } catch {
        continue;
      }
      if (onEvent(ev) === false) return;
    }
  }
}

/** 只读文件头若干字节解帧（尾部被截断的帧自动跳过）。用于快速取标题。 */
function headScan(file, maxBytes, onEvent, maxFrames = 250) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    const part = buf.subarray(0, n);
    const offs = [];
    let i = -1;
    while ((i = part.indexOf(MAGIC, i + 1)) !== -1) offs.push(i);
    const stop = Math.min(offs.length, maxFrames);
    for (let k = 0; k < stop; k++) {
      const end = k + 1 < offs.length ? offs[k + 1] : part.length;
      let txt;
      try {
        txt = zlib.zstdDecompressSync(part.subarray(offs[k], end));
      } catch {
        continue;
      }
      let start = 0;
      while (start < txt.length) {
        let nl = txt.indexOf(NL_BYTE, start);
        if (nl === -1) nl = txt.length;
        const s = start;
        start = nl + 1;
        if (nl <= s) continue;
        if (!interesting(txt, s, nl)) continue;
        let ev;
        try {
          ev = JSON.parse(txt.toString('utf8', s, nl));
        } catch {
          continue;
        }
        if (onEvent(ev) === false) return;
      }
    }
  } catch {
    /* 读不到就当没有 */
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function listSessions() {
  const root = sessionsRoot();
  const out = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return out;
  }
  for (const ws of dirs) {
    const wsDir = path.join(root, ws);
    let names = [];
    try {
      if (!fs.statSync(wsDir).isDirectory()) continue;
      names = fs.readdirSync(wsDir);
    } catch {
      continue;
    }
    for (const n of names) {
      const dir = path.join(wsDir, n);
      let file = null;
      for (const fn of FILE_NAMES) {
        const f = path.join(dir, fn);
        try {
          const st = fs.statSync(f);
          file = f;
          out.push({ name: n, file: f, ws, wsPath: decodeWs(ws), mtime: st.mtimeMs, size: st.size });
          break;
        } catch {
          /* 试下一个格式 */
        }
      }
      if (file) continue;
      // 两个格式都没有 —— DSH 归档会把存档文件删掉、只留空目录。
      // 标题还在 session_projcache 里，所以列表能显示，但正文读不到。
      try {
        if (!fs.statSync(dir).isDirectory()) continue;
        const st = fs.statSync(dir);
        out.push({ name: n, file: null, dir, ws, wsPath: decodeWs(ws), mtime: st.mtimeMs, size: 0, archived: true });
      } catch {
        /* ignore */
      }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

const titleCache = new Map();
const CACHE_FILE = path.join(dshHome(), 'plugins', 'dsh-session-cue', '.title-cache.json');
let diskCache = null;
let cacheDirty = false;

function loadDiskCache() {
  if (diskCache) return diskCache;
  try {
    diskCache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  } catch {
    diskCache = {};
  }
  return diskCache;
}
function saveDiskCache() {
  if (!cacheDirty) return;
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(diskCache), 'utf8');
    cacheDirty = false;
  } catch {
    /* 缓存写不进去不影响功能 */
  }
}

/**
 * 取标题。注意：session/title 可能出现多次 —— 先是兜底标题（截断的首句），
 * 之后才被 LLM 改写成正经标题。所以要扫完取**最后一条**，不能扫到就停。
 */
function sessionInfo(s) {
  const key = s.file || s.dir;
  const hit = titleCache.get(key);
  if (hit && hit.mtime === s.mtime && hit.size === s.size) return hit;
  const disk = loadDiskCache()[key];
  if (disk && disk.mtime === s.mtime && disk.size === s.size) {
    titleCache.set(key, disk);
    return disk;
  }

  // 归档会话没有存档文件了，标题只剩在 session_projcache 里
  if (!s.file) {
    const rec = { mtime: s.mtime, size: s.size, title: projCacheTitle(s.name), archived: true };
    titleCache.set(key, rec);
    loadDiskCache()[key] = rec;
    cacheDirty = true;
    return rec;
  }

  // 只扫头部（256KB / 250 帧）：标题事件基本都在这里，
  // 不再回退全量扫 —— 否则一个关键词要解压 700 多个会话，几十秒起步。
  let title = '';
  headScan(s.file, 262144, (e) => {
    if (e.type === 'session/title' && e.data?.title) title = e.data.title;
    return true;
  });
  const rec = { mtime: s.mtime, size: s.size, title };
  titleCache.set(key, rec);
  loadDiskCache()[key] = rec;
  cacheDirty = true;
  return rec;
}

function oneLine(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

function clip(s, n) {
  const t = oneLine(s);
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/**
 * 单遍遍历：一边写落盘文件，一边留内联前缀，一边统计。
 * 不把整段内容攒在内存里 —— 一个 10MB 存档能解压出 66MB，攒下来就是灾难。
 */
function collect(file, opts = {}) {
  const inlineLimit = opts.inlineLimit || 0;
  const dumpFile = opts.dumpFile || '';
  let fd = null;
  if (dumpFile) {
    fs.mkdirSync(path.dirname(dumpFile), { recursive: true });
    fd = fs.openSync(dumpFile, 'w');
    if (opts.header) fs.writeSync(fd, opts.header);
  }

  const parts = [];
  const outline = [];
  let chars = 0;
  let users = 0;
  let assistants = 0;
  let tools = 0;
  let size = 0;
  let truncated = false;

  const push = (label, body) => {
    const chunk = `${label}\n${body}\n\n`;
    if (fd) fs.writeSync(fd, chunk);
    if (size >= inlineLimit) {
      if (inlineLimit > 0) truncated = true;
      return;
    }
    if (size + chunk.length > inlineLimit) {
      parts.push(chunk.slice(0, Math.max(0, inlineLimit - size)) + '…（已截断）');
      size = inlineLimit;
      truncated = true;
      return;
    }
    parts.push(chunk);
    size += chunk.length;
  };

  try {
    scanSession(file, (e) => {
      if (e.type === 'user/message') {
        const kind = e.data?.source?.kind ?? 'user';
        if (kind !== 'user') return true;
        const t = textOf(e.data?.content);
        if (!t) return true;
        users++;
        chars += t.length;
        outline.push({ n: users, head: clip(t, 70) });
        push('【你】', t);
        return true;
      }
      if (e.type === 'assistant/message') {
        const content = e.data?.message?.content;
        if (!Array.isArray(content)) return true;
        for (const c of content) {
          if (c && c.type === 'tool-call') tools++;
        }
        const t = textOf(content);
        if (!t) return true;
        assistants++;
        chars += t.length;
        push('【助手】', t);
        return true;
      }
      return true;
    });
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }

  return { text: parts.join(''), outline, chars, users, assistants, tools, truncated, size, dumpFile };
}

/* ---------------- 落盘（长对话用） ---------------- */

function dumpDir() {
  return path.join(dshHome(), 'tmp', 'cue');
}

/** 保留最近 20 个导出文件，超出的删掉，避免无限堆积 */
function pruneDumps(dir) {
  try {
    const rows = fs
      .readdirSync(dir)
      .map((n) => {
        try {
          return { n, m: fs.statSync(path.join(dir, n)).mtimeMs };
        } catch {
          return { n, m: 0 };
        }
      })
      .sort((a, b) => b.m - a.m);
    for (const x of rows.slice(20)) {
      try {
        fs.unlinkSync(path.join(dir, x.n));
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

/** 目录太长时只留头尾，中间用省略行带过 */
function outlineText(outline, headCount = 40, tailCount = 20) {
  if (outline.length <= headCount + tailCount) {
    return outline.map((x) => `${String(x.n).padStart(3)}. ${x.head}`).join('\n');
  }
  const head = outline.slice(0, headCount).map((x) => `${String(x.n).padStart(3)}. ${x.head}`);
  const tail = outline.slice(-tailCount).map((x) => `${String(x.n).padStart(3)}. ${x.head}`);
  const skipped = outline.length - headCount - tailCount;
  return [...head, `     …（省略 ${skipped} 轮，需要就看文件）…`, ...tail].join('\n');
}

function textOf(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n')
    .trim();
}

function fmtTime(ms) {
  const d = new Date(ms || 0);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* ---------------- 命令 ---------------- */

/**
 * 只按标题匹配。标题会重名（实测有 10 个同名会话），所以：
 *   命中多个 → 默认取最新的那个，并告诉用户还有几个
 *   想精确定位 → 在关键词后面加 @月-日，例如 "Superagent@11-23"
 */
function pickSession(keyword, sessions, excludeId) {
  let kw = keyword.toLowerCase();
  let dateFilter = '';
  const at = kw.match(/@(\d{1,2}-\d{1,2})$/);
  if (at) {
    dateFilter = at[1];
    kw = kw.slice(0, at.index).trim();
  }
  const pool = sessions.filter((s) => !excludeId || !s.name.includes(excludeId));
  const withInfo = pool.map((s) => ({ s, info: sessionInfo(s) }));
  let hits = withInfo.filter((x) => (x.info.title || '').toLowerCase().includes(kw));
  if (dateFilter) hits = hits.filter((x) => fmtTime(x.s.mtime).includes(dateFilter));
  if (!hits.length) return null;
  // 活的优先，其次按时间：同名的归档会话不该盖过能读的那条
  hits.sort((a, b) => {
    const aa = a.s.archived ? 1 : 0;
    const bb = b.s.archived ? 1 : 0;
    return aa - bb || b.s.mtime - a.s.mtime;
  });
  return { best: hits[0], others: hits.slice(1, 6), total: hits.length };
}

export function apply(ctx) {
  /** 已装填待注入的内容；只在下一轮用一次 */
  let pending = null;

  try {
    const commands = ctx.get ? ctx.get('commands') : null;
    if (commands) {
      commands.register({
        name: 'cue',
        description: '把另一个对话的完整内容注入下一轮（/cue list | /cue <标题关键词> [字数上限] | /cue off）',
        input: { hint: 'list | <标题关键词> [字数上限] | off' },
        handler: async (invocation) => {
          const raw = String(invocation?.rawInput ?? '').trim();
          const sid = String(
            invocation?.sessionId || invocation?.session?.id || invocation?.session?.header?.id || ''
          );

          if (!raw || raw === 'help') {
            return {
              kind: 'success',
              text: [
                '/cue list              列出最近的对话（不含已归档）',
                '/cue list <关键词>      只看匹配的对话',
                '/cue list all          连已归档一起列（归档的正文已删，装不了）',
                '/cue <标题关键词>       装载该对话（按标题匹配）',
                '/cue <关键词> 20000     把内联上限提到 2 万字',
                '/cue off               取消未发送的装载',
                '',
                `短对话（不到 ${INLINE_LIMIT} 字）直接内联；更长的落盘成 md，只注入目录 + 路径，`,
                '需要细节时用 read 工具分段读——大段内容不进对话历史。',
                '装载后在下一轮发送时注入一次，用完即清。',
              ].join('\n'),
            };
          }
          if (raw === 'off') {
            const had = !!pending;
            pending = null;
            return { kind: 'success', text: had ? '已取消装载。' : '当前没有装载内容。' };
          }

          const sessions = listSessions();
          if (!sessions.length) return { kind: 'error', text: `找不到会话目录：${sessionsRoot()}` };

          const tokens = raw.split(/\s+/);
          if (tokens[0] === 'list' || tokens[0] === 'ls') {
            const arg = (tokens[1] || '').toLowerCase();
            const onlyArchived = arg === '归档' || arg === 'archived';
            const showAll = arg === 'all' || onlyArchived;
            const filter = showAll ? '' : arg;

            let pool = sessions;
            if (filter) pool = pool.filter((x) => (sessionInfo(x).title || '').toLowerCase().includes(filter));

            // 默认不显示归档（正文已经没了）；/cue list all 全列，/cue list 归档 只看归档
            const hidden = pool.filter((x) => x.archived).length;
            const rows = onlyArchived
              ? pool.filter((x) => x.archived)
              : showAll
                ? pool
                : pool.filter((x) => !x.archived);

            const lines = rows.slice(0, 30).map((s, idx) => {
              const info = sessionInfo(s);
              const tag = s.archived ? '[已归档] ' : '';
              return `${String(idx + 1).padStart(2)}. [${fmtTime(s.mtime)}] ${tag}${info.title || '(无标题)'}`;
            });
            saveDiskCache();

            const head = onlyArchived
              ? '已归档的对话'
              : filter
                ? `含「${tokens[1]}」的对话`
                : '最近的对话';

            const tail = [];
            if (rows.length > 30) tail.push(`\n… 还有 ${rows.length - 30} 条，用关键词缩小范围`);
            if (!showAll && hidden > 0) tail.push(`（另有 ${hidden} 条已归档，正文已删，用 /cue list 归档 查看）`);

            return {
              kind: 'success',
              text: `${head}（共 ${rows.length} 个）：\n\n${lines.join('\n')}${tail.join('')}`,
            };
          }

          const keyword = tokens[0];
          // 可选的第二个参数 = 内联字数上限（默认 INLINE_LIMIT）；超过就落盘走目录模式
          const inlineLimit = Number(tokens[1]) > 0 ? Math.min(Number(tokens[1]), 200000) : INLINE_LIMIT;

          const found = pickSession(keyword, sessions, sid);
          if (!found) {
            const arc = sessions.filter(
              (x) => x.archived && (sessionInfo(x).title || '').toLowerCase().includes(keyword.toLowerCase())
            );
            if (arc.length) {
              return {
                kind: 'error',
                text: `「${keyword}」只匹配到已归档的对话（DSH 归档时把正文删了，读不到内容）。\n` +
                  arc.slice(0, 5).map((x) => `  [${fmtTime(x.mtime)}] ${sessionInfo(x).title}`).join('\n'),
              };
            }
            return { kind: 'error', text: `没找到匹配「${keyword}」的对话。用 /cue list 看看有哪些。` };
          }

          const { s, info } = found.best;
          if (s.archived) {
            saveDiskCache();
            return {
              kind: 'error',
              text:
                `「${info.title}」已归档 —— DSH 归档是把存档文件删掉，正文没了，装不进来。\n` +
                `目录里只剩一个空文件夹，标题还在 session_projcache 里。`,
            };
          }
          saveDiskCache();

          const title = info.title || s.name;
          const dumpFile = path.join(dumpDir(), `${s.name}.md`);
          const header = `# ${title}\n\n> 由 dsh-session-cue 导出。用 read 工具分段读取，支持 offset / limit。\n\n`;

          // 只扫一遍：边扫边写盘，同时留内联前缀
          const head = collect(s.file, { inlineLimit, dumpFile, header });
          if (!head.users && !head.assistants) {
            try {
              fs.unlinkSync(dumpFile);
            } catch {
              /* ignore */
            }
            return { kind: 'error', text: `「${title}」里没读到内容。` };
          }

          let mode;
          if (head.chars <= inlineLimit) {
            mode = 'inline';
            try {
              fs.unlinkSync(dumpFile); // 内联模式用不上，别留垃圾
            } catch {
              /* ignore */
            }
            pending = { mode, title, text: head.text, stats: head };
          } else {
            mode = 'pointer';
            pruneDumps(dumpDir());
            pending = { mode, title, file: dumpFile, outline: head.outline, stats: head };
          }

          const lines = [
            `已装载「${title}」`,
            `  用户 ${head.users} 轮 / 助手 ${head.assistants} 条${head.tools ? ` / 工具调用 ${head.tools} 次（不注入）` : ''}`,
            `  共 ${head.chars} 字`,
          ];
          if (mode === 'inline') {
            lines.push(`  方式：内联（不到 ${inlineLimit} 字，直接进上下文）`);
            lines.push('', '下一条消息发送时带上它，用完自动清除。');
          } else {
            lines.push(`  方式：落盘 + 目录（${head.chars} 字，超过 ${inlineLimit} 字内联上限）`);
            lines.push(`  全文：${dumpFile}`);
            lines.push('', '下一轮只带「目录 + 这个路径」，需要细节时用 read 工具分段读。');
            lines.push('大段内容不进对话历史，归档时也就没有残留。');
          }

          if (found.total > 1) {
            const alts = [s, ...found.others.map((x) => x.s)]
              .map((x) => fmtTime(x.mtime).slice(0, 5))
              .join(' / ');
            lines.push('');
            lines.push(`同名会话共 ${found.total} 个，装载的是最新的 [${fmtTime(s.mtime)}]。`);
            lines.push(`要别的加日期：/cue ${keyword}@11-23   （可选日期：${alts}）`);
          }
          return { kind: 'success', text: lines.join('\n') };
        },
      });
    }
  } catch (err) {
    console.error('[dsh-session-cue] 命令注册失败：', err && err.message);
  }

  try {
    ctx.on(
      'agent/pre-step',
      // 真实签名是 (payload, next)，next 是瀑布的续行函数。
      // 用 (...args) 兜住两种签名：老版本监听器只收 next。
      async (...args) => {
        const next = [...args].reverse().find((a) => typeof a === 'function');
        const decision = next
          ? await next()
          : args.find((a) => a && typeof a === 'object' && Array.isArray(a.messages)) || null;
        try {
          if (!pending || !decision) return decision;
          const messages = Array.isArray(decision.messages) ? decision.messages : null;
          if (!messages) return decision;

          const p = pending;
          pending = null; // 用完即弃

          let text;
          if (p.mode === 'inline') {
            text = [
              `## 引用的对话：${p.title}`,
              '',
              '以下是另一个会话的完整记录，作为参考上下文阅读；不要把它当成本会话里发生过的事。',
              '',
              p.text || '（空）',
            ].join('\n');
          } else {
            const st = p.stats || {};
            text = [
              `## 引用的对话：${p.title}`,
              '',
              `这是一个长对话（你 ${st.users || '?'} 轮 / 助手 ${st.assistants || '?'} 条 / 共 ${st.chars || '?'} 字），`,
              '正文没有内联（避免撑爆上下文），已导出成文件：',
              '',
              p.file,
              '',
              '需要细节时用 read 工具读这个文件，支持 offset/limit 分段；不要凭空猜内容。',
              '只有在你需要的时候才去读，别一次性全读进来。',
              '',
              '### 目录（每一轮你说的话）',
              outlineText(p.outline || []),
            ].join('\n');
          }

          // 对齐真实 user/message 的形状：{ content, source:{kind,rpcId,clientTimeZone}, role, id }
          // 实测存档里真实用户消息就是这四个字段；缺 id 可能影响持久化与去重。
          // 若某个版本不认 session-reference，设环境变量 DSH_CUE_SOURCE=user 退回普通用户消息。
          const kind = process.env.DSH_CUE_SOURCE || 'session-reference';
          const injected = {
            role: 'user',
            id: randomUUID(),
            content: [{ type: 'text', text }],
            source: {
              kind,
              form: 'recall',
              title: p.title,
              rpcId: randomUUID(),
              clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            },
          };
          return { ...decision, messages: [injected, ...messages] };
        } catch (err) {
          console.error('[dsh-session-cue] 注入失败：', err && err.message);
          return decision;
        }
      },
      { global: true, prepend: true }
    );
  } catch (err) {
    console.error('[dsh-session-cue] pre-step 挂载失败：', err && err.message);
  }
}

const plugin = { name, inject, apply };
export default plugin;
