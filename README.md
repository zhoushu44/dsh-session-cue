# dsh-session-cue

把**另一个对话的完整内容**搬进当前对话。一个 `/cue` 命令，读整套历史记录（你的话 + 助手回复），下一轮发送时注入一次，用完即清。

> 给 [DSH](https://github.com/deepseek-ai)（DeepSeek Desktop）用的 cordis 插件。零依赖，只用 Node 内置模块。

---

## 它解决什么问题

DSH 原生能"引用另一个会话"，但只能引用**要点**，而且挑选的是**你发出的那几句**，助手的回复是折叠不可选的。想搬一个完整对话（比如"昨天那个淘宝上架的排查过程"）到新对话里继续干，没有现成手段。

这个插件把 `.zstd` 存档逐帧解开、还原成可读的对话，整段塞给模型。

## 安装

### 方式一：`dsh plugin add`（有 CLI 时）

```bash
dsh plugin add github:zhoushu44/dsh-session-cue
```

### 方式二：手动（没有 CLI 时）

```bash
# 1. 放进插件目录
git clone https://github.com/zhoushu44/dsh-session-cue \
  ~/.dsh/plugins/dsh-session-cue

# 2. 链接进 profile
#    Windows 用 junction，macOS/Linux 用 ln -s
```

Windows：

```powershell
cmd /c mklink /J "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-session-cue" `
                 "%USERPROFILE%\.dsh\plugins\dsh-session-cue"
```

macOS / Linux：

```bash
ln -s ~/.dsh/plugins/dsh-session-cue \
      ~/.dsh/profiles/desktop/node_modules/dsh-session-cue
```

3. 在 `~/.dsh/profiles/desktop/package.json` 的 `dependencies` 里加一行：

```jsonc
"dsh-session-cue": "file:../../plugins/dsh-session-cue"
```

4. **重启 DSH 桌面端**（托盘图标也要退干净）。

> 插件只在进程启动时装载。改完配置不重启，`/cue` 会被当成普通聊天消息发出去。

## 用法

在任意对话的输入框里：

```
/cue list                 最近的 30 个对话（时间 + 标题）
/cue list 淘宝             只看标题含「淘宝」的
/cue 淘宝上架知识库         装载该对话全文（按标题匹配）
/cue 淘宝上架知识库 120000  同上，放宽到 12 万字
/cue off                  取消还没发出去的装载
```

装载后**下一条消息发送时**才注入；注入一次就清空，不会每轮重复占上下文。

## 工作原理

```
/cue 标题
   ↓ 读 $DSH_HOME/sessions/<workspace>/<session>/session.v4.jsonl.zstd
   ↓ 按魔数 28 B5 2F FD 逐帧解压（zlib.zstdDecompressSync 只认第一帧，必须自己切帧）
   ↓ 过滤 user/message：只留 source.kind === 'user'，丢掉宿主注入的 runtime-context /
     skill-catalog / time-context
   ↓ 拼成【你】/【助手】交替的纯文本
   ↓ 存进内存 pending
下一轮发送
   ↓ agent/pre-step 瀑布：pending 非空就在 messages 最前面插一条
   ↓ 插完立刻置空
```

标题取**最后一条** `session/title`。DSH 会先写一条兜底标题（截断的首句），之后才被 LLM 改写成正经标题——扫到第一条就停会拿到半句废话。

索引只读文件头 **256KB / 250 帧**，命中不了也不回退全量扫（否则一个关键词要解压几百个会话，几十秒起步）。结果落盘到 `.title-cache.json`，按 `mtime + size` 失效，所以首次 `/cue` 约 5 秒建索引，之后 0.3 秒。

## 已知限制

- **长对话会截断**。默认上限 25,000 字，几百轮的对话只装得下开头。加字数额度能放宽，但会加速触发 DSH 的上下文压缩。
- **注入内容会进对话历史**。它不是临时上下文——`session.v4.jsonl.zstd` 里会留下这一段。DSH 的 `compaction` 之后会把它揉成摘要（见下）。
- **工具调用只计数，不注入**。一个 139 次工具调用的对话，正文里只有 `工具调用 139 次（不注入）` 一行。要细节请用命令行版工具导出。
- **无标题的对话选不中**。按标题匹配，`(无标题)` 的会话没有选择入口。
- **图片、附件搬不过去**，只搬文本。

### 关于"会不会越积越多"

分两层看：

| | 行为 |
|---|---|
| 磁盘 | **会一直留着**。注入的内容写进会话存档，不会自己消失 |
| 上下文 | **会被清**。DSH 有原生 `compaction`：`compaction/start` → `compaction/summary`（LLM 摘要）→ `compaction/prune`（把老消息标 `shadowedSeqs`）→ `compaction/end`，之后插一条 `source.kind = "compact-checkpoint"` 的摘要消息 |

所以不会撑爆上下文，但**别指望它长期留着**——大段注入会加速压缩，压完就只剩几句摘要。装完当轮就用。

## 和 dsh-cue-plugin 的区别

[unnnnoooo/dsh-cue-plugin](https://github.com/unnnnoooo/dsh-cue-plugin) 是另一个思路：图形化选节点引用，但**只搬用户消息**，助手回复折叠且不可选，每个节点还带一段前后文窗口。

本项目是命令行式、**整段搬运**（含助手回复），不依赖客户端 UI 代码。

## 排错

**输入框打 `/` 看不到 `cue`**
插件没加载。依次检查：`lib/index.js` 是否存在、profile 的 `node_modules` 里能否解析到、`package.json` 依赖有没有加、有没有真正重启。

```bash
# 在 profile 目录下应该能解析到插件路径
node -e "console.log(require.resolve('dsh-session-cue/package.json'))"
```

**重启后 DSH 起不来**
cordis 加载器遇到插件报错会整个起不来。删掉 profile `package.json` 里那行依赖即可恢复，或者给 `cordis.patch.yml` 加：

```yaml
- id: dsh-session-cue
  disabled: true
```

## 自测

不需要装进 DSH，用假 ctx 就能跑：

```bash
node test/selftest.mjs
```

会打印 `/cue list` 的结果、装载一个真实会话、并验证 pre-step **只注入一次**。

## License

MIT
