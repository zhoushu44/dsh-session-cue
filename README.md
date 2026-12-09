# dsh-session-cue

把**另一个对话**搬进当前对话。一个 `/cue` 命令，读整套历史记录（你的话 + 助手回复），下一轮注入一次，用完即清。

短对话直接内联；长对话落盘成 md，只注入**目录 + 路径**——大段内容不进对话历史。

> 给 [DSH](https://github.com/deepseek-ai)（DeepSeek Desktop）用的 cordis 插件。零依赖，只用 Node 内置模块。

---

## 它解决什么问题

DSH 原生能"引用另一个会话"，但只能引用**要点**，而且挑选的是**你发出的那几句**，助手的回复折叠不可选。想搬一个完整对话（比如"昨天那个淘宝上架的排查过程"）到新对话里接着干，没有现成手段。

这个插件把 `.zstd` 存档逐帧解开、还原成可读对话，整段交给模型。

## 安装

### 方式一：`dsh plugin add`（有 CLI 时）

```bash
dsh plugin add github:zhoushu44/dsh-session-cue
```

### 方式二：手动（没有 CLI 时）

1. 放进插件目录：

```bash
git clone https://github.com/zhoushu44/dsh-session-cue \
  ~/.dsh/plugins/dsh-session-cue
```

2. 链接进 profile。Windows 用 junction：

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

```
/cue list                 最近的 30 个对话（时间 + 标题）
/cue list 淘宝             只看标题含「淘宝」的
/cue 淘宝上架知识库         装载该对话
/cue 淘宝上架知识库 20000   把内联上限提到 2 万字
/cue Superagent@11-23      标题重名时，用 @月-日 指定哪一个
/cue list 归档             只看已归档的（正文已删，装不了）
/cue off                  取消还没发出去的装载
```

### 两种模式

| 对话长度 | 行为 |
|---|---|
| ≤ 6,000 字 | **内联**：整段文字进上下文 |
| > 6,000 字 | **落盘 + 目录**：全文写到 `~/.dsh/tmp/cue/<会话id>.md`，上下文里只放"目录（每轮你说了什么）+ 文件路径"，需要细节时用 `read` 工具分段取 |

实测一个 876 轮、89.6 万字的对话：落盘 1.47 MB，**注入历史的部分只有 1,579 字符**。

### 归档的对话

DSH 的「归档」是**真删**：`session.v4.jsonl.zstd` 被删掉，目录留个空的，标题只剩在
`~/.dsh/storages/session_projcache/sessions/<会话id>.json` 里。

所以：

- `/cue list` **默认不显示**归档的，只在末尾提示"另有 N 条已归档"
- `/cue list 归档` 能看见它们（标 `[已归档]`），但**装不进来**——正文没了
- `/cue <已归档标题>` 会明确告诉你「已归档，正文已被删」，不会含糊地说"没找到"

同名时优先活的：一条归档的「贵州茅台股票诊断」不会盖过还能读的那条。

## 工作原理

```
/cue 标题
   ↓ 读 $DSH_HOME/sessions/<workspace>/<session>/session.v4.jsonl.zstd
     （v3 旧存档 session.v3.jsonl.zstd 同样支持，事件结构一致）
   ↓ 按魔数 28 B5 2F FD 逐帧解压（zlib.zstdDecompressSync 只认第一帧，必须自己切帧）
   ↓ 在 Buffer 上前 200 字节预筛，只对 user/message、assistant/message、
     session/title 三种事件做 JSON.parse
   ↓ 过滤 user/message：只留 source.kind === 'user'，丢掉宿主注入的 runtime-context /
     skill-catalog / time-context
   ↓ 一遍扫完：边写落盘文件、边留内联前缀、边统计
   ↓ 存进内存 pending
下一轮发送
   ↓ agent/pre-step 瀑布：pending 非空就在 messages 最前面插一条
   ↓ 插完立刻置空
```

几个踩过的坑：

- **标题取最后一条 `session/title`**。DSH 会先写一条兜底标题（截断的首句），之后才被 LLM 改写成正经标题——扫到第一条就停会拿到半句废话。
- **索引只读文件头 256KB / 250 帧**，命中不了也不回退全量扫。回退的话一个关键词要解压几百个会话，39 秒起步。索引落盘到 `.title-cache.json`，按 `mtime + size` 失效。
- **标题会重名**。实测有 10 个会话都叫「Superagent 多类目 HTTP 上架卡点处理」。所以命中多个时默认取最新的，并提示用 `@月-日` 精确指定。
- **不要先 `toString()` 再 parse**。一个 10MB 存档能解压出 66MB，全转字符串再逐行 JSON.parse 要 5 秒；改成保留 Buffer、按 200 字节预筛后才转，同样的活儿 0.57 秒。
- **注入消息照抄真实 user/message 的形状**：`{content, id, role, source:{kind, rpcId, clientTimeZone}}`，字段集合与存档里真实用户消息逐字一致。如果某个版本不认 `session-reference` 这个 kind，设环境变量 `DSH_CUE_SOURCE=user` 退回普通用户消息：

  ```bash
  DSH_CUE_SOURCE=user  # 或写进 DSH 的启动环境
  ```

- **`agent/pre-step` 的签名是 `(payload, next)`**，`next` 是第二个参数不是第一个。按 `(next)` 写会把 payload 当函数调用，每轮报 `next is not a function`，整个回合失败。插件里用 `(...args)` 找最后一个函数兜住了两种签名。

## 关于"会不会越积越多"

这是设计的核心目标，分三层：

| | 行为 |
|---|---|
| 上下文 | 一轮最多进 6,000 字；长对话只进 ~1.5k 字的目录指针。**注入一次即清，不跨轮累积** |
| 对话历史 | 上面这点内容会写进会话存档。DSH 有原生 `compaction`（`start → summary → prune(shadowedSeqs) → end`，最后插一条 `source.kind = "compact-checkpoint"` 的摘要），到期会把它揉成摘要 |
| 磁盘 | 落盘文件在 `~/.dsh/tmp/cue/`，**保留最近 20 个**，更早的自动删。想全清直接删目录即可 |

因为大头根本不在历史里，所以归档时也没什么可残留的。

## 已知限制

- **工具调用只计数，不注入**。一个 4,802 次工具调用的对话，正文里只有 `工具调用 4802 次（不注入）` 一行。要看细节请读落盘的 md（里面同样不含工具调用，只有你的话和助手的文字回复）。
- **无标题的对话选不中**（按标题匹配，`(无标题)` 没有选择入口）。
- **图片、附件搬不过去**，只搬文本。
- 落盘模式依赖当前 agent 会主动 `read` 那个文件；不读的话它只知道目录。

## 和 dsh-cue-plugin 的区别

[unnnnoooo/dsh-cue-plugin](https://github.com/unnnnoooo/dsh-cue-plugin) 是图形化选节点引用，但**只搬用户消息**，助手回复折叠不可选，每个节点还带一段前后文窗口。

本项目是命令行式、**整段搬运**（含助手回复），不依赖客户端 UI 代码，也不需要 React 构建。

## 排错

**输入框打 `/` 看不到 `cue`**
插件没加载。依次检查：profile 的 `node_modules` 里能否解析到、`package.json` 依赖有没有加、有没有真正重启。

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
node test/selftest.mjs                 # 用标题前缀猜一个会话
node test/selftest.mjs 淘宝上架知识库    # 指定关键词
```

会打印 `/cue list`、装载一个真实会话、并验证 pre-step **只注入一次**。

还有一个更严格的模拟，按真实调用约定跑（瀑布里同时挂别的插件、逐字段比对真实消息形状）：

```bash
node test/harness-sim.mjs Superagent@11-23
```

15 项断言，全过说明注入不会炸、形状对得上、目录指针能定位到全文。

## License

MIT
