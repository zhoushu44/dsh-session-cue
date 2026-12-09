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

export const name = 'dsh-session-cue';
export const inject = [];

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
// 默认 2.5 万字：够读一个中等对话，又不至于一进来就顶到 DSH 的压缩阈值
const DEFAULT_MAX_CHARS = 25000;
const FILE_NAME = 'session.v4.jsonl.zstd';

/* ---------------- 存档读取 ---------------- */

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}
function sessionsRoot() {
  return path.join(dshHome(), 'sessions');
}

/** 目录名 <-> 真实路径：--E-360MoveData-...-~751F~610F...-- */
function decodeWs(name) {
  let s = name.replace(/^--/, '').replace(/--$/, '');
  s = s.replace(/~([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  s = s.replace(/^([A-Za-z])-/, '$1:\\');
  return s.replace(/-/g, '\\');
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
      txt = zlib.zstdDecompressSync(buf.subarray(offs[k], end)).toString('utf8');
    } catch {
      continue;
    }
    let start = 0;
    while (start < txt.length) {
      let nl = txt.indexOf('\n', start);
      if (nl === -1) nl = txt.length;
      const line = txt.slice(start, nl);
      start = nl + 1;
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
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
        txt = zlib.zstdDecompressSync(part.subarray(offs[k], end)).toString('utf8');
      } catch {
        continue;
      }
      for (const line of txt.split('\n')) {
        if (!line) continue;
        let ev;
        try {
          ev = JSON.parse(line);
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
      const f = path.join(wsDir, n, FILE_NAME);
      let st;
      try {
        st = fs.statSync(f);
      } catch {
        continue;
      }
      out.push({ name: n, file: f, ws, wsPath: decodeWs(ws), mtime: st.mtimeMs, size: st.size });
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
  const hit = titleCache.get(s.file);
  if (hit && hit.mtime === s.mtime && hit.size === s.size) return hit;
  const disk = loadDiskCache()[s.file];
  if (disk && disk.mtime === s.mtime && disk.size === s.size) {
    titleCache.set(s.file, disk);
    return disk;
  }
  // 只扫头部（256KB / 250 帧）：标题事件基本都在这里，
  // 不再回退全量扫 —— 否则一个关键词要解压 700 多个会话，几十秒起步。
  let title = '';
  headScan(s.file, 262144, (e) => {
    if (e.type === 'session/title' && e.data?.title) title = e.data.title;
    return true;
  });
  const rec = { mtime: s.mtime, size: s.size, title };
  titleCache.set(s.file, rec);
  loadDiskCache()[s.file] = rec;
  cacheDirty = true;
  return rec;
}

function countUsers(file) {
  let n = 0;
  scanSession(file, (e) => {
    if (e.type === 'user/message') {
      const kind = e.data?.source?.kind ?? 'user';
      if (kind === 'user' && textOf(e.data?.content)) n++;
    }
    return true;
  });
  return n;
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

/**
 * 抽取完整对话正文。只保留真人输入（source.kind === 'user'），
 * 宿主注入的 runtime-context / skill-catalog / time-context 全部丢掉。
 */
function buildTranscript(file, maxChars) {
  const parts = [];
  let size = 0;
  let truncated = false;
  let users = 0;
  let assistants = 0;
  let tools = 0;

  const push = (label, body) => {
    if (truncated) return;
    let text = body;
    if (size + text.length > maxChars) {
      text = text.slice(0, Math.max(0, maxChars - size)) + '\n…（已截断）';
      truncated = true;
    }
    parts.push(`${label}\n${text}`);
    size += text.length;
  };

  scanSession(file, (e) => {
    if (truncated) return false;
    if (e.type === 'user/message') {
      const kind = e.data?.source?.kind ?? 'user';
      if (kind !== 'user') return true;
      const t = textOf(e.data?.content);
      if (!t) return true;
      users++;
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
      push('【助手】', t);
      return true;
    }
    return true;
  });

  return { text: parts.join('\n\n'), users, assistants, tools, truncated, chars: size };
}

/* ---------------- 命令 ---------------- */

/** 只按标题匹配（不做会话 id 匹配）。 */
function pickSession(keyword, sessions, excludeId) {
  const kw = keyword.toLowerCase();
  const pool = sessions.filter((s) => !excludeId || !s.name.includes(excludeId));
  const withInfo = pool.map((s) => ({ s, info: sessionInfo(s) }));
  const hits = withInfo.filter((x) => (x.info.title || '').toLowerCase().includes(kw));
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) return { ambiguous: hits.slice(0, 10) };
  return null;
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
                '/cue list              列出最近的对话',
                '/cue list <关键词>      只看匹配的对话',
                '/cue <标题关键词>       装载该对话全文（按标题匹配）',
                '/cue <关键词> 30000     限制 30000 字',
                '/cue off               取消未发送的装载',
                '',
                '装载后在下一轮发送时注入一次，用完即清，不会跨轮累积。',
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
            const filter = (tokens[1] || '').toLowerCase();
            const rows = filter
              ? sessions.filter((x) => (sessionInfo(x).title || '').toLowerCase().includes(filter))
              : sessions;
            const lines = rows.slice(0, 30).map((s, idx) => {
              const info = sessionInfo(s);
              return `${String(idx + 1).padStart(2)}. [${fmtTime(s.mtime)}] ${info.title || '(无标题)'}`;
            });
            saveDiskCache();
            return {
              kind: 'success',
              text: `${filter ? `含「${tokens[1]}」的对话` : '最近的对话'}（共 ${rows.length} 个）：\n\n${lines.join('\n')}`,
            };
          }

          const keyword = tokens[0];
          const limit = Number(tokens[1]) > 0 ? Math.min(Number(tokens[1]), 120000) : DEFAULT_MAX_CHARS;

          const found = pickSession(keyword, sessions, sid);
          if (!found) return { kind: 'error', text: `没找到匹配「${keyword}」的对话。用 /cue list 看看有哪些。` };
          if (found.ambiguous) {
            const lines = found.ambiguous
              .map((x) => `- [${fmtTime(x.s.mtime)}] ${x.info.title || '(无标题)'}`)
              .join('\n');
            return {
              kind: 'error',
              text: `「${keyword}」匹配到多个，把标题写全一点：\n${lines}`,
            };
          }

          const { s, info } = found;
          saveDiskCache();
          const t = buildTranscript(s.file, limit);
          if (!t.users && !t.assistants) return { kind: 'error', text: `「${info.title || s.name}」里没读到内容。` };

          pending = { title: info.title || s.name, text: t.text, sessionId: sid };
          return {
            kind: 'success',
            text: [
              `已装载「${pending.title}」`,
              `  用户 ${t.users} 条 / 助手 ${t.assistants} 条${t.tools ? ` / 工具调用 ${t.tools} 次（不注入）` : ''}`,
              `  ${t.chars} 字${t.truncated ? `（截断，原文更长；要全量用 /cue ${keyword} 120000）` : ''}`,
              '',
              '下一条消息发送时会带上它，用完自动清除。',
              '注意：内容会进对话历史，DSH 压缩后会被揉成摘要——最好装完当轮就用。',
            ].join('\n'),
          };
        },
      });
    }
  } catch (err) {
    console.error('[dsh-session-cue] 命令注册失败：', err && err.message);
  }

  try {
    ctx.on(
      'agent/pre-step',
      async (next) => {
        const decision = await next();
        try {
          if (!pending || !decision) return decision;
          const messages = Array.isArray(decision.messages) ? decision.messages : null;
          if (!messages) return decision;

          const p = pending;
          pending = null; // 用完即弃

          const text = [
            `## 引用的对话：${p.title}`,
            '',
            '以下是另一个会话的完整记录，作为参考上下文阅读；不要把它当成本会话里发生过的事。',
            '',
            p.text || '（空）',
          ].join('\n');

          const injected = {
            role: 'user',
            content: [{ type: 'text', text }],
            source: { kind: 'session-reference', form: 'recall', title: p.title },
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
