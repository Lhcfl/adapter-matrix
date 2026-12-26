# @lhcfl/adapter-matrix

Koishi / Satori 的 **Matrix 协议适配器**，基于 [`matrix-js-sdk`](https://github.com/matrix-org/matrix-js-sdk)。

用普通用户账号接入（access token，或 密码 + 恢复密钥），**不需要 Application Service、不需要给每个用户注册 puppet**。密码登录会用恢复密钥完成设备交叉签名验证，避免客户端把 bot 设备显示成「未验证」。发出去的是真正的富消息：HTML 正文、会真 ping 人的 @、原生回复引用、编辑、删除、表情回应（reaction）。

> ⚠️ 这个仓库正在积极开发中，**接口和配置项随时可能变动**，暂不承诺 semver 兼容。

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
  dataDir: './data',
})

ctx.command('ping', '测试').action(() => 'pong')

await ctx.start()
```

然后在房间里发 `/ping`，bot 回 `pong`。

两点注意：只依赖 `@koishijs/core`，**不要** import `koishi` 伞包；Matrix 房间 ID 就是 Satori 的 `channelId`，命令里直接用 `session.channelId` 比对。

## 配置

配置就是 `ctx.plugin(MatrixBot, { ... })` 的第二个参数（`koishi.yml` 里对应插件节点）。字段的**权威定义**在 [`src/config.ts`](./src/config.ts) 的 `MatrixConfigSchema`，可选项、默认值、校验以那里为准；下表是速查：

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `homeserverUrl` | string | — | **必填**，homeserver 地址 |
| `accessToken` | string | — | 已有账号的 access token；与 `password + recoveryKey` 二选一 |
| `userId` | string | — | 完整 Matrix 用户 id（`@name:server`）；密码模式必填，token 模式可选（用于校验 token 归属） |
| `password` | string | — | 密码登录用；必须和 `recoveryKey` 一起提供 |
| `recoveryKey` | string | — | secret storage 恢复密钥，用于交叉签名验证当前设备；必须和 `password` 一起提供 |
| `dataDir` | string | 无 | 保存 `storage.json`（sync token、会话凭证）和密码模式的 `crypto/store.bin`；**密码模式必填**；token 模式不填则每次重启都从头同步 |
| `autoJoin` | boolean | `true` | 收到邀请自动进房 |
| `advertiseCommands` | boolean | `false` | 按 MSC4391 把命令描述作为房间状态事件发布 |
| `advertiseCommandsRooms` | string[] | 全部已加入房间 | 只在这些房间发布命令描述，便于灰度 |

`ctx.http` 的配置项（`timeout`、`proxyAgent` 等）会透传给 [`@koishijs/plugin-http`](https://koishi.chat/plugins/adapter/http.html)。

### 密码 + 恢复密钥模式

```yaml
plugins:
  adapter-matrix:
    homeserverUrl: https://matrix.example.org
    userId: '@mybot:matrix.example.org'
    password: ...
    recoveryKey: '.... .... .... ....'
    dataDir: ./data
```

流程：

1. 优先复用 `dataDir` 里仍有效的会话（access token / userId / deviceId），不重复登录、不换设备。
2. 没有会话时用密码登录，立刻把会话凭证写入 `storage.json`（权限 0600）。
3. 初始化 Rust crypto，把状态快照到 `dataDir/crypto/store.bin`；设备密钥跨重启保持不变。
4. 首次 sync 完成后用恢复密钥解锁 secret storage、导入交叉签名私钥、给当前设备签名并检查验证状态；通过前不派发任何事件。
5. 验证失败（恢复密钥错误、账号没设置 secret storage / 交叉签名等）会直接启动失败并停止同步，不会静默以「未验证」状态运行。

`password`、`recoveryKey`、`accessToken` 都标为 secret，不写日志、不落盘；`storage.json` 只保存会话 token、userId、deviceId 以及 sync token / filter id。

## 能力矩阵

状态词：✅ 支持 · ⚠️ 可用但有已知问题 · 🧪 未稳定提案 / 默认关闭 · ❌ 不支持

| 能力 | 状态 | 怎么实现的 / 你会观察到什么 |
|---|---|---|
| 文本、notice | ✅ | notice 走 Satori 的 notice 语义 |
| 富文本 | ✅ | `body`（markdown 风格降级）+ `formatted_body`（真 HTML），换行渲染成 `<br/>` |
| @ 提及 | ✅ | `m.mentions.user_ids` + matrix.to 链接，客户端会真的 ping 人；`@room` 走 `mentions.room` |
| 回复引用 | ✅ | `m.relates_to.m.in_reply_to`，收发双向；引用放在 `message.quote`，不拼进正文 |
| 编辑 | ✅ | `m.replace` + `m.new_content` |
| 删除 | ✅ | redaction |
| 表情回应（reaction） | ✅ | `m.reaction`；取消表情回应用撤回自己那条 reaction 实现 |
| 图片 / 文件 / 音频 / 视频 | ✅ | 收发可用；下载走适配器内部代理路由，代理里优先 authenticated media，旧服务器回落到未鉴权直链 |
| space → 频道列表 | ✅ | 空间作为群，频道来自已加入的 `m.space.child` 子房间；空间自己的房间不列频道、消息不翻译 |
| 私聊（DM） | ✅ | 所有私聊挂在特殊群 `dm`（名字 `DM`）下为 DIRECT 频道；以 `m.direct` 为准 |
| 成员 / 邀请 / 房间名 / topic / 头像 | ✅ | 邀请映射成 `guild-request`，`autoJoin` 为真时自动接受；接受直接对话邀请后登记 `m.direct` |
| power level | ✅ | 数值映射成成员 `roles[].id`（权限等级字符串）；`muteGuildMember` 把等级压到 -1 |
| 设备验证（密码模式） | ✅ | 用恢复密钥恢复交叉签名并给当前设备签名；access token 模式不改变 token 所属设备的验证状态 |
| 房间内结构化命令（MSC4391） | 🧪 | 未稳定提案，默认关闭；发布的是状态事件，需要 bot 在该房间有 `state_default`（通常 50）以上权限 |
| 每消息 profile（MSC4144） | 🧪 | 支持 `com.beeper.per_message_profile` 收发与 fallback 去除；不包含端到端加密头像 |
| 图片包 / 自定义表情 / sticker（MSC2545） | ✅ | 已稳定：读取缓存 `m.room.image_pack` 与 `m.image_pack.rooms`，支持内联自定义表情收发、`m.sticker` 收发与图片包优先级查询 |
| 端到端加密聊天（E2EE） | ❌ | 不处理加密聊天消息（`m.room.encrypted` 忽略并打日志）；crypto 栈只用于密码登录的设备验证 |
| thread（`m.thread`） | ❌ | 只处理 `m.in_reply_to`，thread 内消息按普通房间消息处理 |
| typing / 已读回执 / presence | ❌ | v1 不做 |
| Application Service / puppet | ❌ | 不支持，也不计划 |

## 测试

```fish
pnpm test             # Vitest；不连真实 homeserver，缺测试账号时自动跳过集成测试
pnpm test:watch       # Vitest watch 模式
pnpm test:e2e         # 只跑真实 homeserver 集成测试
pnpm lint             # Biome lint + format 检查
pnpm format           # Biome 格式化
```

真实 homeserver 集成测试支持两种配置方式：

- `MATRIX_TEST_ACCOUNT_FILE=dev_account.json`：JSON 包含 `id`、`token`，密码模式再加 `password`、`recoveryKey`（`dev_account.json` 已加入 `.gitignore`，不要提交）
- 或环境变量：`MATRIX_TEST_HOMESERVER`、`MATRIX_TEST_USER_ID`、`MATRIX_TEST_ACCESS_TOKEN`，密码模式加 `MATRIX_TEST_PASSWORD`、`MATRIX_TEST_RECOVERY_KEY`

集成测试会创建临时房间并在结束后 leave + forget；密码模式产生的新设备会用登录密码完成 UIA 后删除，测试结束时核对设备列表回到基线。缺少配置时整套真实服务器测试跳过。

## 兼容性

| | 版本 |
|---|---|
| Node | ≥ 24（源码用 `@types/node`，不用 TS `namespace` / 构造参数属性） |
| `@koishijs/core` | 4.18.x |
| `@satorijs/core` | 4.6.x（peer） |
| `matrix-js-sdk` | 45.x |
| homeserver | 任意标准 Matrix 服务器（Synapse / Dendrite / Conduit），需要 Client-Server API v1.1+ |

**开发/测试以 Node ≥ 24 为准**，不在 Bun 上验证。源码用 Node 的 strip-types 直接运行，不能写 TS `namespace` 和构造函数参数属性。

## 失败与运维语义

| 情况 | 行为 |
|---|---|
| 429 限流 / 5xx | 按响应的 `retry_after_ms` / 指数退避重试；发送重试复用固定事务 id |
| 发消息没权限 | 抛 `M_FORBIDDEN`（带 errcode），不会静默吞掉；媒体上传失败则不发出任何消息 |
| 被引用的事件取不到（404） | 保留 `quote.id`，用 `m.mentions` 或富回复里的 `@user` 推断被回复者，打日志 |
| 加密房间消息 | 忽略 + debug 日志，sync 不中断 |
| 媒体下载 | 优先 authenticated media，旧服务器回落未鉴权直链；都失败才抛错 |
| MSC4391 状态事件写不进去 | debug 级日志里跳过，不影响其它功能 |
| 重启 | 靠 `dataDir` 里的 sync token 去重；没配 `dataDir` 或首次同步会忽略启动前的历史事件 |
| 密码模式验证失败 | 启动失败并停止同步，不把 bot 标成 online |
| 不认识的凭证组合 | `accessToken` 与 `password/recoveryKey` 必须二选一；密码模式缺 `userId`/`dataDir`/`recoveryKey` 直接报错 |

## 和 `@satorijs/adapter-matrix` 的区别

| | 官方适配器 | 这个 |
|---|---|---|
| 接入 | Application Service + 为每个用户注册 puppet | 普通账号：access token 或 密码+恢复密钥 |
| @ 提及 | body 里塞 `@id` 文本，不会真 ping | `m.mentions`，会真 ping |
| 回复 | 正文拼 `> <@user> ...` | 原生 `m.in_reply_to` |
| 编辑 / 删除 / 表情回应 | 基本没有 | 收发都支持 |
| 频道列表 | 返回所有房间 | 按 space 的 `m.space.child` 展开；私聊归到 `dm` 群 |
| 限流 / 重连 | 无 | 退避重试，继承 SDK 的 sync 循环 |

需要 E2EE 聊天、thread 或 puppet 语义的话，请用别的方案。

## 常见问题

| 现象 | 原因 / 下一步 |
|---|---|
| 启动就挂住，没任何日志 | 忘了 `ctx.plugin(HTTP)`，或没 `await ctx.start()` |
| 启动时 `m.direct` 返回 `M_NOT_FOUND` | 正常：账号还没有 DM 映射，适配器当空映射处理 |
| 密码模式启动报恢复密钥 / secret storage 错误 | 账号需要先设置 secret storage 和交叉签名；恢复密钥必须对应默认 secret storage key，且不能填错 |
| 密码模式重启后设备显示未验证 | 检查是否配置了固定 `dataDir`（crypto 快照在 `dataDir/crypto/store.bin`），以及恢复密钥是否正确 |
| bot 在房间里不回应 | 检查 `session.channelId` 是房间 ID；前缀配置是否匹配；房间成员列表里有没有它 |
| 收到的消息只有纯文本、带一堆 `&lt;` | 对方没发 `formatted_body`，解码按 body 兜底 |
| 重启后同一条消息又触发了一次 | 没配 `dataDir`，sync token 没保存 |

## 文档

| 想知道什么 | 去哪看 |
|---|---|
| 配置项的精确定义与校验 | [`src/config.ts`](./src/config.ts) 的 `MatrixConfigSchema` |
| 架构、映射规范、事件/媒体/错误/测试约定 | [docs/architecture.md](./docs/architecture.md) |
| 开发与发布约束、踩坑记录 | [AGENTS.md](./AGENTS.md) |
| 行为边界 | [`test/`](./test) 下的用例；真实 homeserver 测试在 `test/client/index.test.ts`，缺少环境变量时跳过 |

## License

MIT
