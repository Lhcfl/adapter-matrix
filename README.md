# @lhcfl/adapter-matrix

Koishi / Satori 的 **Matrix 协议适配器**，基于 [`matrix-bot-sdk`](https://github.com/tulir/matrix-bot-sdk)。

用普通 bot 账号 + access token 接入，**不需要 Application Service、不需要给每个用户注册 puppet**。发出去的是真正的富消息：HTML 正文、会真 ping 人的 @、原生回复引用、编辑、删除、表态。

> ⚠️ 这个仓库正在积极开发中（当前 `0.0.1`），**接口和配置项随时可能变动**，暂不承诺 semver 兼容。

## 安装

需要 Node ≥ 24 和 pnpm。

```fish
pnpm add @lhcfl/adapter-matrix
pnpm add @koishijs/core @koishijs/plugin-http
```

想跟还没发布的代码，就从 git 按 commit 装：

```fish
pnpm add @lhcfl/adapter-matrix@github:Lhcfl/adapter-matrix#<commit>
```

git 装多一步：`dist/` 不入库，安装时由包的 `prepare` 脚本现场构建，所以 pnpm 10+ 要求你在消费方放行它，否则报 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`：

```yaml
# 消费方的 pnpm-workspace.yaml
allowBuilds:
  '@lhcfl/adapter-matrix@https://codeload.github.com/Lhcfl/adapter-matrix/tar.gz/<full-sha>': true
```

嫌麻烦就跑 `pnpm approve-builds --all`，它会自动写这一项（换 commit 后要重跑）。从 npm 装不需要这些。

## 30 秒跑起来

```ts
import { Context } from '@koishijs/core'
import { HTTP } from '@koishijs/plugin-http'
import MatrixBot from '@lhcfl/adapter-matrix'

const ctx = new Context({ prefix: ['/'], prefixMode: 'auto' })

// 隐性前置：适配器用 ctx.http 下载/上传媒体，缺了它会一直挂住不启动
ctx.plugin(HTTP)

ctx.plugin(MatrixBot, {
  homeserverUrl: 'https://matrix.example.org',
  accessToken: process.env.MATRIX_ACCESS_TOKEN!,
})

ctx.command('ping', '测试').action(() => 'pong')

await ctx.start()
```

跑对了是这样。第一行是 Matrix SDK 抱怨账号数据（`m.direct` 之类）还没建立，属于良性噪音；第二行说明 sync 起来了。

```
MatrixHttpClient (REQ-3) { errcode: 'M_NOT_FOUND', error: 'Account data not found' }
[I] matrix syncing as @mybot:matrix.example.org
```

然后在房间里发 `/ping`，bot 回 `pong`。

两点注意：只依赖 `@koishijs/core`，**不要** import `koishi` 伞包；Matrix 房间 ID 就是 Satori 的 `channelId`，命令里直接用 `session.channelId` 比对。

## 配置

配置就是上面 `ctx.plugin(MatrixBot, { ... })` 的第二个参数——写在你自己的 Koishi 应用源码里（比如 `src/index.ts`）。如果你用 `@koishijs/cli` 启动，它对应 `koishi.yml` 插件树里这个插件的配置节：

```yaml
plugins:
  adapter-matrix:
    homeserverUrl: https://matrix.example.org
    accessToken: xxx
    dataDir: ./data
```

字段的**权威定义**在 [`src/bot.ts` 的 `MatrixConfigSchema`](./src/bot.ts)，可选项、默认值、校验都以那里为准；下表是速查：

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `homeserverUrl` | string | — | **必填** |
| `accessToken` | string | — | **必填**，bot 账号的 access token |
| `dataDir` | string | 无 | sync token / 房间缓存目录。**不填则只用内存**，每次重启都从头同步，可能重复触发 |
| `autoJoin` | boolean | `true` | 收到邀请自动进房 |
| `debugLog` | string | 无 | 把收到的消息以 JSONL 追加到该文件（**含消息正文**，排查用） |
| `advertiseCommands` | boolean | `false` | 按 MSC4391 把命令描述作为房间状态事件发布 |
| `advertiseCommandsRooms` | string[] | 全部已加入房间 | 只在这些房间发布命令描述，便于灰度 |

`ctx.http` 的配置项（`timeout`、`proxyAgent` 等）会透传给 [`@koishijs/plugin-http`](https://koishi.chat/plugins/adapter/http.html)。

## 能力矩阵

状态词：✅ 支持 · ⚠️ 可用但有已知问题 · 🧪 未稳定提案 / 默认关闭 · ❌ 不支持

| 能力 | 状态 | 怎么实现的 / 你会观察到什么 |
|---|---|---|
| 文本、notice | ✅ | notice 走 Satori 的 notice 语义 |
| 富文本 | ✅ | `body`（markdown 风格降级）+ `formatted_body`（真 HTML），换行渲染成 `<br/>` |
| @ 提及 | ✅ | `m.mentions.user_ids` + matrix.to 链接，客户端会真的 ping 人；`@room` 走 `mentions.room` |
| 回复引用 | ✅ | `m.relates_to.m.in_reply_to`，收发双向，客户端显示原生回复气泡 |
| 编辑 | ✅ | `m.replace` + `m.new_content` |
| 删除 | ✅ | redaction |
| 表态 | ✅ | `m.reaction`；取消表态用撤回实现 |
| 图片 / 文件 / 音频 / 视频 | ⚠️ | 收发可用；下载走未鉴权媒体端点，authenticated media 的服务器上会 403 |
| space → 频道列表 | ✅ | 按 `m.space.child` 展开子房间；非 space 退回自身 |
| 成员 / 邀请 / 房间名 / topic / 头像 | ✅ | 邀请映射成 `guild-request`，`autoJoin` 为真时自动接受 |
| power level | ✅ | 数值映射成成员 `roles[].id`；`muteGuildMember` 把等级压到 -1 |
| typing（正在输入） | ⚠️ | 只能发，收不到（SDK 不暴露 ephemeral 事件） |
| 房间内结构化命令（MSC4391） | 🧪 | 未稳定提案，默认关闭；发布的是状态事件，需要 bot 在该房间有 `state_default`（通常 50）以上权限 |
| 端到端加密（E2EE） | ❌ | `m.room.encrypted` 被忽略，加密房间里收不到内容 |
| thread（`m.thread`） | ❌ | 只处理 `m.in_reply_to` |
| Application Service / puppet | ❌ | 不支持，也不计划 |

## 兼容性

| | 版本 |
|---|---|
| Node | ≥ 24（源码用 `@types/node`，不用 TS `namespace` / 构造参数属性） |
| `@koishijs/core` | 4.18.x |
| `@satorijs/core` | 4.6.x（peer） |
| `@vector-im/matrix-bot-sdk` | 0.12.x |
| homeserver | 任意标准 Matrix 服务器（Synapse / Dendrite / Conduit），需要 Client-Server API v1.1+ |

**不要用 Bun。** SDK 调 undici 的 `response.body.bytes()`，Bun 把 `undici` 解析成内置 polyfill，没有这个方法，你会看到：

```
TypeError: response.body.bytes is not a function
```

## 失败与运维语义

| 情况 | 行为 |
|---|---|
| 429 限流 / 5xx | 按响应的 `retry_after_ms` 指数退避重试，不会丢消息 |
| 发消息没权限 | 抛 `M_FORBIDDEN`（带 errcode），不会静默吞掉 |
| 被引用的事件取不到（404） | 保留 `quote.id`，用 `m.mentions` 或富回复里的 `@user` 推断被回复者，打日志 |
| 加密房间 | 消息被忽略 + debug 日志，sync 不中断 |
| 媒体下载 403 | 抛错，那条消息只剩文本部分 |
| MSC4391 状态事件写不进去 | debug 级日志里跳过，不影响其它功能 |
| 重启 | 靠 `dataDir` 里的 sync token 去重；**没配 `dataDir` 或首次同步**会忽略启动前的历史事件 |

## 和 `@satorijs/adapter-matrix` 的区别

| | 官方适配器 | 这个 |
|---|---|---|
| 接入 | Application Service + 为每个用户注册 puppet | 普通账号 + access token |
| @ 提及 | body 里塞 `@id` 文本，不会真 ping | `m.mentions`，会真 ping |
| 回复 | 正文拼 `> <@user> ...` | 原生 `m.in_reply_to` |
| 编辑 / 删除 / 表态 | 基本没有 | 收发都支持 |
| 频道列表 | 返回所有房间 | 按 space 的 `m.space.child` 展开 |
| 限流 / 重连 | 无 | 退避重试，继承 SDK 的 sync 循环 |

需要 E2EE、thread 或 puppet 语义的话，请用别的方案。

## 常见问题

| 现象 | 原因 / 下一步 |
|---|---|
| 启动就挂住，没任何日志 | 忘了 `ctx.plugin(HTTP)`，或没 `await ctx.start()` |
| `M_NOT_FOUND Account data not found` | 良性噪音，账号的 `m.direct` 之类还没建立 |
| bot 在房间里不回应 | 检查 `session.channelId` 是房间 ID；前缀配置是否匹配；房间成员列表里有没有它 |
| 收到的消息只有纯文本、带一堆 `&lt;` | 对方没发 `formatted_body`，解码按 body 兜底 |
| 图片 / 文件收不到 | authenticated media 403，本适配器暂时走未鉴权端点 |
| `response.body.bytes is not a function` | 你在 Bun 上跑 |
| 重启后同一条消息又触发了一次 | 没配 `dataDir`，sync token 没保存 |

## 文档

| 想知道什么 | 去哪看 |
|---|---|
| 配置项的精确定义与校验 | [`src/bot.ts`](./src/bot.ts) 的 `MatrixConfigSchema` |
| Matrix ↔ Satori 字段级映射、内部架构（decoder/encoder/renderer）、MSC4391 细节、HTML 渲染约束、开发与发布流程 | [AGENTS.md](./AGENTS.md) |
| 行为边界 | [`test/`](./test) 下的用例就是最准的说明 |

## License

MIT
