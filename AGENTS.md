# AGENTS.md — adapter-matrix

`@linquebot/adapter-matrix`：用 `matrix-bot-sdk` 实现的 Koishi / Satori Matrix 适配器。
架构、映射表、MSC4391 细节都在 `README.md`，这里只记「改代码必须遵守」的东西。

## 常用命令

```fish
pnpm install
pnpm typecheck        # tsc --noEmit
pnpm test             # node --test test/**/*.test.ts
pnpm build            # tsc -p tsconfig.build.json → dist/（不入库）
```

## `dist/` 不入库

`dist/` 是构建产物，**不要提交**（已在 `.gitignore` 里）。包发布/安装时由 `prepare` 现场构建：

```json
"scripts": { "build": "tsc -p tsconfig.build.json", "prepare": "tsc -p tsconfig.build.json" }
```

所以：

- 本地改完 `src/` 想跑 `node` 验证，先 `pnpm build`（`pnpm typecheck` / `pnpm test` 不需要）
- `main` / `exports` 指向 `dist/`，所以**没 build 直接 `import` 本地包会失败**（`node_modules` 里那份由 pnpm 装的时候自动 build）
- 消费方（比如 `issuebot`）从 git 装本包时，pnpm 会跑 `prepare`，但**要求消费方在 `pnpm-workspace.yaml` 的 `allowBuilds` 里放行**，key 是带 commit hash 的 tarball URL：

```yaml
allowBuilds:
  '@linquebot/adapter-matrix@https://codeload.github.com/Lhcfl/adapter-matrix/tar.gz/<full-sha>': true
```

  所以**每次升级 pin，消费方要么改这个 key，要么跑 `pnpm approve-builds --all`**。这是 pnpm 10+ 的硬性要求，换不来豁免。

发布新版本后，下游要显式升 pin：

```fish
pnpm add @linquebot/adapter-matrix@github:Lhcfl/adapter-matrix#<新 commit>
pnpm approve-builds --all   # 刷新 allowBuilds 的 key
```

## 渲染相关的硬约束

`formatted_body` 是 HTML，客户端会折叠空白：

- 文本里的 `\n` 必须转成 `<br/>`（`MatrixRenderer.text()` 里做），否则多行消息在客户端显示成一整段
- `<pre>` 内例外：那里保留字面换行（`preDepth` 计数控制），否则会出现双倍换行
- `br` 元素在 body 里是 `\n`、在 html 里是 `<br/>`
- `body` 侧是 markdown 风格的降级文本，`html` 侧是真 HTML；两边各自独立渲染两遍，别一边拼两个缓冲

## 其它踩过的坑

1. **`Promise.all` 之后才 filter**。`.map()` 返回 Promise、全是 truthy，`filter(Boolean)` 放到 await 前面等于没过滤，`getMessageList` 就会漏出 `undefined`（成员/状态/redaction 事件），调用方在 `page.data[i].timestamp` 上崩。
2. **timeline 事件没有 `room_id` 字段**。要用分发时的 `roomId` 补齐，否则 `getMessage()` 拿到 `undefined`。
3. **`client.getEvent()` 返回 `RoomEvent` 类实例**，只有 `eventId`/`timestamp` 这类 getter，需要 `.event_id` 时从 `.raw` 取。
4. **被引用的消息不能塞进 content**。Satori 约定是 `message.quote`，拼进 content 会让下游命令前缀匹配不上。
5. **增量 sync 不会重发停机期间的邀请**，启动时要主动做一次不带 `since` 的 sync 补拉（`connection.pendingInvites()`）。
6. **MSC4391 命令描述是状态事件**，房间 `state_default`（通常 50）不够时 `publishCommandDescriptions()` 静默跳过（debug 级别日志），不是 bug。
7. 源码不能用 TS 的 `namespace` 和构造函数参数属性（Node 只有 strip-types）；cordis 的配置校验用 `static Config`，不是 TS namespace。

## 测试约定

- `node:test` + `node:assert/strict`，不引测试框架
- `renderer` / `decoder` / `msc4391` 都有对应测试；改渲染或解码行为必须补测试（尤其是 `formatted_body` 的换行、实体转义、MSC4391 的 state_key）
- 测试里用最小 stub 顶掉 `bot`（只给 `connection.mediaUrl`），不要连真 homeserver

## 发布与版本

- `version` 是 0.1.x，还没上 npm；消费方按 commit pin
- 提交风格：`fix:` / `feat:` / `docs:` + 一句话说清「为什么」，不写「改了什么文件」


## 架构

```
Koishi 命令/中间件
    ↓  h.Fragment（Satori 元素树，不是 markdown）
MatrixMessageEncoder → MatrixRenderer ──→ { body, html, mentions, replyTo }
    ↓                                        ↓
MatrixConnection（重试 / 媒体 / 内容构造）→ matrix-bot-sdk → homeserver
    ↑
sync 事件 → decoder（formatted_body HTML → Satori 元素）→ Session → bot.dispatch()
```

| 文件 | 职责 |
|---|---|
| `src/connection.ts` | Matrix API 薄封装：退避重试、mxc→媒体 URL、消息内容构造、房间/成员操作 |
| `src/renderer.ts` | 元素树 → body + formatted_body（两遍渲染，body 遍收集待上传媒体） |
| `src/encoder.ts` | `MessageEncoder`：先发文本，再逐个上传并发媒体 |
| `src/decoder.ts` | formatted_body HTML → 元素树；事件 → Session |
| `src/bot.ts` | `MatrixBot`（Satori Bot 接口）+ `MatrixAdapter`（sync 事件桥接） |
| `src/msc4391.ts` | MSC4391 命令块编解码、命令描述状态事件 |
| `src/types.ts` | 只声明用到的 Matrix content 类型 |

## Matrix ↔ Satori 映射

| Matrix | Satori |
|---|---|
| 房间（`m.room`） | `guild.id = channel.id = roomId` |
| DM 房间 | `isDirect = true`，`guildId` 不填 |
| `m.space` | guild 的 channel 列表来自 `m.space.child` |
| `m.text` / `m.notice` | text（`m.notice` 走 notice 语义） |
| `m.image` / `m.file` / `m.audio` / `m.video` | img / file / record / video |
| `m.mentions` + matrix.to 用户链接 | `<at id=.../>`；`@room` 走 `mentions.room` |
| `m.in_reply_to` | `<quote id=.../>` |
| `m.replace` | `message-updated` |
| redaction | `message-deleted` |
| `m.reaction` | `reaction-added` |
| `m.room.member` | `guild-member-added` / `-removed` |
| invite | `guild-request`（`autoJoin` 时自动接受） |
| `m.room.name/topic/avatar` | `guild-updated` |
| power levels | 成员 `roles[].id` 就是权限等级；`muteGuildMember` 把等级压到 -1 |

## MSC4391：房间内结构化命令

实现了[这个未稳定提案](https://github.com/Gnuxie/matrix-doc/blob/gnuxie/simplified-in-room-bot-commands/proposals/4391-simplified-in-room-bot-commands.md)，按 spec 用 unstable prefix：

| 方向 | 事件 / 内容 |
|---|---|
| 发布 | `org.matrix.msc4391.command_description` 状态事件（`MatrixBot.updateCommands()`，koishi 在 `ready` / `bot-status-updated` 时自动调用） |
| 接收 | `content["org.matrix.msc4391.command"]` = `{ command, arguments }`，decoder 还原成 `<at id="bot"/> command args` 走 koishi 的 appel 匹配 |

- `state_key = base64(sha256(command + mxid))`，不同 bot 的同名命令不冲突（有测试锁死期望值）
- 参数对象还原：`{room_id, via}` → 房间 ID（有 `event_id` 时优先）、数组按空格展开、`boolean` → `true`/`false`
- 默认关闭，需要 `advertiseCommands: true`；`advertiseCommandsRooms` 可灰度
- 命令块可以和 `m.in_reply_to` 共存，两条解码路径共用 `resolveQuote()`

## 开发环境：Node + pnpm

**不要用 Bun**：

1. `matrix-bot-sdk` 0.12 用 undici 的 `response.body.bytes()`，Bun 把裸标识符 `undici` 解析成内置 polyfill，没有 `bytes()`，第一次 API 调用就抛 `response.body.bytes is not a function`
2. Node 26 只有 strip-types（没有 transform-types），所以源码不能用 TS 的 `namespace` 和构造函数参数属性

`@satorijs/@koishijs` 的 ESM 伞包入口在 Node 下有问题，宿主直接依赖 `@koishijs/core`。
