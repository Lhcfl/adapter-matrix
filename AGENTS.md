# AGENTS.md — adapter-matrix

`@lhcfl/adapter-matrix`：用 `matrix-js-sdk` 实现的 Koishi / Satori Matrix 适配器。
架构与映射规范在 [`docs/architecture.md`](./docs/architecture.md)，这里只记「改代码必须遵守」的东西。

## 常用命令

```fish
pnpm install
pnpm typecheck        # tsc --noEmit
pnpm test             # vitest run（单测；真实服务器测试缺 env 时跳过）
pnpm test:watch       # vitest watch
pnpm test:e2e         # 只跑真实 homeserver 集成测试（需 MATRIX_TEST_ACCOUNT_FILE 或 env）
pnpm lint             # biome check .
pnpm format           # biome format --write .
pnpm build            # tsc -p tsconfig.build.json → dist/（不入库）
```

## 测试账号

见 `.develop/account.json`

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
  '@lhcfl/adapter-matrix@https://codeload.github.com/Lhcfl/adapter-matrix/tar.gz/<full-sha>': true
```

  所以**每次升级 pin，消费方要么改这个 key，要么跑 `pnpm approve-builds --all`**。这是 pnpm 10+ 的硬性要求，换不来豁免。

发布新版本后，下游要显式升 pin：

```fish
pnpm add @lhcfl/adapter-matrix@github:Lhcfl/adapter-matrix#<新 commit>
pnpm approve-builds --all   # 刷新 allowBuilds 的 key
```

## 架构（两个主文件夹）

```
src/
  index.ts / config.ts / bot.ts / adapter.ts   插件入口、配置 schema、Satori 胶水
  client/                                      「和 Matrix 打交道」——只懂 Matrix 语言，不 import Satori
    index.ts        MatrixClient 门面：生命周期（create/start/close）、房间句柄入口、媒体、个人资料
    room.ts         RoomHandle：单个房间的一切操作（消息/媒体/成员/状态/邀请/权限）
    bootstrap.ts    matrix-js-sdk 客户端创建（MemoryStore、关掉 SDK scheduler、logger）
    auth.ts         凭证校验；access token / 密码+恢复密钥登录；会话持久化与复用
    verification.ts Rust crypto 初始化、持久化 IndexedDB、恢复密钥回调、交叉签名设备签名
    sync.ts         sync 桥接：事件快照、去重、首次同步历史屏蔽、房间队列、token 持久化
    events.ts       协议类型 + 稳定快照类型 + toRawEvent（深拷贝）
    rooms.ts        房间/成员/权限/空间子房间唯一缓存；并发加载合并；状态事件更新缓存
    dms.ts          m.direct 映射：读取、刷新、查找/复用/创建私聊
    relations.ts    回复/编辑/撤回/表情回应关系查找、quote 降级推断
    sender.ts       发送已构造好的 Matrix 事件：同房间 FIFO、固定事务 id、先上传全部媒体再发送
    media.ts        mxc 解析、上传、认证下载及旧服务器回落、代理 URL
    storage.ts      dataDir/storage.json：sync token/filter/session，权限 0600，保留未知字段
    errors.ts       可重试错误分类、429/5xx 退避
    logger.ts       SDK logger 适配 + 根 logger 降噪
  translation/                                 「两种模型互译」——纯函数，不碰 SDK/网络
    entities.ts     快照 → Satori 实体
    inbound.ts      事件 + 上下文 → 入站草稿（Session 由 Adapter 构造）
    outbound.ts     Satori 元素 → 已构造好的 Matrix 事件（OutboundEvent[]）
    html.ts         formatted_body HTML ↔ Satori 元素
    elements.ts     Satori 元素 → body + formatted_body（两遍渲染）
    commands.ts     MSC4391 命令描述/命令块编解码
    constants.ts    平台/特殊 ID/HTML 格式常量
```

依赖方向只能单向：`client` 不 import Satori/Koishi；`translation` 可以 import Satori 类型和 `client/events.ts` 的纯类型，但不 import matrix-js-sdk、不联网、不写日志；`bot.ts` / `adapter.ts` 是唯一同时认识两边的胶水层。matrix-js-sdk 类实例/原始事件不越过 `client/` 边界（用 `toRawEvent` 快照）。

## client/ 只理解 Matrix 语言（硬约束）

`src/client/` 的每一行代码只允许表达 Matrix 协议语义：事件/快照/状态事件/媒体 mxc/房间成员/同步/发送队列。**严禁出现任何 Satori 概念**：

- 不 import `@satorijs/*`、koishi，不出现 Satori 类型/术语（`segment`、`h.Fragment`、`Universal.*`、`Session`、平台「消息」抽象）
- 翻译层的中间产物与翻译逻辑不得落入 client：元素树的「发送计划/蓝图」不能定义或消费（如 `OutboundPlan`），「计划 → `m.room.message` content」的事件构造不得在 client 实现（sender 只发送已经构造好的 Matrix 事件）

翻译（Satori 语言 → Matrix 语言）必须由 `bot/` + `translation/` 一步完成到「Matrix 事件」为止；client 只消费 Matrix 事件语言（`RoomMessageContent` 等），它负责的永远是 Matrix 域操作：事件发送、媒体上传（mxc）、队列串行、事务幂等。任何把 Satori 语义带进 client 的改动都会被拒绝。

## 渲染相关的硬约束

`formatted_body` 是 HTML，客户端会折叠空白：

- 文本里的 `\n` 必须转成 `<br/>`（`translation/elements.ts` 的 `ElementsRenderer.text()` 里做），否则多行消息在客户端显示成一整段
- `<pre>` 内例外：那里保留字面换行（`preDepth` 计数控制），否则会出现双倍换行
- `br` 元素在 body 里是 `\n`、在 html 里是 `<br/>`
- `body` 侧是 markdown 风格的降级文本，`html` 侧是真 HTML；两边各自独立渲染两遍，别一边拼两个缓冲
- 编辑消息只支持文本/富文本；含媒体直接报错；`m.new_content` 和 `body` 的 `* ` 前缀在 `client/sender.ts` 构造

## 接入 / 认证 / 设备验证的硬约束

- 凭证只有两种组合：`accessToken`，或 `userId + password + recoveryKey`。互斥校验在 `client/auth.ts: resolveAuth()`，配置 schema 里敏感字段都标 `role('secret')`。
- **密码、恢复密钥、access token 不写日志、不进 `storage.json`、不进调试记录**。`storage.json` 只存 sync token/filter id/会话凭证（token/userId/deviceId），文件权限 0600。
- 密码模式必须配置 `dataDir`。Node 没有原生 IndexedDB，Rust crypto 使用 `fake-indexeddb` + `dataDir/crypto/store.bin` 的 v8 快照持久化；启动时自动回放，设备密钥必须跨重启保持一致（有离线测试覆盖快照/回放）。
- **设备交叉签名验证必须在首次 sync 完成之后做**：SDK 在 sync 完成后才上传设备密钥、拉取账号数据/secret storage；验证前用门闩挡住 Adapter 事件回调，通过后才 online/派发。验证失败要停 sync 并抛致命启动错误，不能静默以未验证状态跑。
- 验证流程：恢复密钥解码校验 → `secretStorage.getDefaultKeyId()` 非空 → `getCrossSigningStatus().privateKeysInSecretStorage` 为真（否则不自动生成新交叉签名）→ 实际解密 `m.cross_signing.master` 验证恢复密钥 → 缺本地私钥时 `bootstrapCrossSigning({ setupNewCrossSigning: false })` → `crossSignDevice(deviceId)` → `getDeviceVerificationStatus` 的 `signedByOwner`/`crossSigningVerified` 都为真。
- 复用会话时先 `whoami`：只有 token 失效（`M_UNKNOWN_TOKEN`/401）才清会话并重登，网络/5xx 错误直接抛，不清会话、不换设备；重登请求带上旧 `device_id`。

## 其它踩过的坑

1. **`Promise.all` 之后才 filter**。`.map()` 返回 Promise、全是 truthy，`filter(Boolean)` 放到 await 前面等于没过滤，`getMessageList` 就会漏出 `undefined`（成员/状态/redaction 事件），调用方在 `page.data[i].timestamp` 上崩。
2. **timeline 事件没有 `room_id` 字段**。要用分发时的 `roomId` 补齐，否则 `getMessage()` 拿到 `undefined`。
3. **matrix-js-sdk 的 `MatrixEvent` 会被原地改**。收到 redaction / `m.replace` 时 SDK 会删改原事件的 `content`；`toRawEvent()` 必须 `structuredClone` 一份快照再交给异步处理，否则已入队的事件会被同批次后续事件改掉。
4. **被引用的消息不能塞进 content**。Satori 约定是 `message.quote`，拼进 content 会让下游命令前缀匹配不上；`Session.content` 的 setter 会清掉 quote，Adapter 构造 session 时先填 `event.message` 再设 id。
5. **增量 sync 不会重发停机期间的邀请**，启动后要主动做一次不带 `since` 的 sync 补拉（`SyncService.fetchPendingInvites()`），并与 sync 推来的邀请按房间去重（`MatrixService.seenInvites`）；拒绝/离开后清掉去重记录允许再次被邀请。
6. **MSC4391 命令描述是状态事件**，房间 `state_default`（通常 50）不够时 `publishCommandDescriptions()` 静默跳过（debug 级别日志），不是 bug。
7. 源码不能用 TS 的 `namespace` 和构造函数参数属性（Node 只有 strip-types）；cordis 的配置校验用 `static Config`，不是 TS namespace。
8. **matrix-js-sdk 需要先知道 `userId` 才能 `startClient()`**。token 模式用 `whoami`、密码模式用 login response 填 `client.credentials.userId` / `client.deviceId`。
9. **matrix-js-sdk 没有内置的 DM 管理 / 文件 Store**。`m.direct` 由 `client/dms.ts` 自己读写 account data；`dataDir/storage.json` 的 sync token/filter id 由 `client/storage.ts` 持久化（保留旧文件未知字段，兼容旧版格式）。
10. **重试只能有一层**。`createClient` 传 `new MatrixScheduler(() => -1, () => null)` 关掉 SDK 自带的队列/重试，统一走 `client/errors.ts: retry()`；否则 429/5xx 会叠乘。发送计划的事务 id 在入队时固定，重试复用同一 id。
11. **传给 `createClient` 的 logger 盖不住模块级 logger**。matrix-js-sdk 内部的 `logger` 默认 DEBUG 直写 console，`client/logger.ts` 顶部已把根 logger 和 `getChild()` 压到 `warn`。
12. **同一个房间的出站操作必须串行**：`client/sender.ts` 按房间 FIFO 排队，不同房间并行；媒体先全部上传成功再发事件，上传失败不发任何消息；发送阶段部分失败保留已成功 id 并返回错误。
13. **状态缓存只归 `client/rooms.ts` / `client/dms.ts`**：所有状态事件（包括离线 sync 的 state 段、非时间线事件）都要调用 `rooms.applyStateEvent()`；首次同步历史用 `ignoreBefore` 屏蔽；`limited`/TimelineReset 要 `rooms.invalidate()`。不要每条消息各拉一次成员。
14. **`baseDraft` / 翻译是纯函数**：quote 解析、成员信息、房间快照必须由 Adapter/Bot 在调用 translation 前从 client 取齐；translation 内不联网、不读缓存。

## 测试约定

- 测试框架用 **Vitest**（`vitest.config.ts`）；单测断言可用 `node:assert/strict`，真实服务器集成测试用 Vitest hooks + `expect`。不要写一次性测试脚本，所有验证都进 `test/`。
- 测试目录结构与 `src/` 对齐：`test/client/*.test.ts` 对应 `src/client/`，`test/translation/*.test.ts` 对应 `src/translation/`；改渲染、解码、验证、缓存或发送行为必须补对应测试
- 真实 homeserver 测试在 `test/client/index.test.ts`，全部由配置门控：优先用 `MATRIX_TEST_ACCOUNT_FILE`（JSON：`id`/`token`/`password`/`recoveryKey`，本地文件 `dev_account.json` 已 gitignore）或 `MATRIX_TEST_HOMESERVER` + `MATRIX_TEST_USER_ID` + `MATRIX_TEST_ACCESS_TOKEN` + 密码模式 `MATRIX_TEST_PASSWORD`/`MATRIX_TEST_RECOVERY_KEY`。缺配置跳过，不伪造通过
- 真实服务器测试会创建临时房间并在 `afterAll` leave+forget；密码模式产生的新设备通过登录密码完成 UIA 后调用 `DELETE /devices/{id}` 删除，并在清理阶段核对设备列表回到基线、临时目录删除；测试过程中不得打印 token/密码/恢复密钥
- 单测不触发真实网络/重试等待（注入 stub、`sleep`、固定 id）；验证 crypto 快照/回放用离线 `fake-indexeddb` 测试，不启动真实 homeserver
- 实测得到的硬约束：密码验证在 `crossSignDevice` 后必须 `getUserDeviceInfo([userId], true)` 强制刷新本地设备 keys（必要时小步重试），否则 Rust crypto 本地缓存可能仍是未签名状态；sync 启动用 `lazyLoadMembers: true` 避免大房间全量成员 state 拖慢首次同步；补拉邀请的 `/sync` 用 `not_rooms` 排除已加入房间；`SyncService.stop()` 要把当前 `client.store.getSyncToken()` 再落盘一次

## 发布与版本

- `version` 从 `0.0.1` 开始（0.x 不承诺兼容），npm 上同名包已发布
- 提交风格：`fix:` / `feat:` / `docs:` + 一句话说清「为什么」，不写「改了什么文件」

## 开发环境：Node + pnpm

**不要用 Bun**（项目以 Node ≥ 24 + pnpm 开发和验证，matrix-js-sdk 在 Bun 下未验证）：

- Node 26 只有 strip-types（没有 transform-types），所以源码不能用 TS 的 `namespace` 和构造函数参数属性
- `matrix-js-sdk` 要求 Node ≥ 22，使用全局 `fetch`；项目 `engines` 要求 ≥ 24
- `@satorijs/@koishijs` 的 ESM 伞包入口在 Node 下有问题，宿主直接依赖 `@koishijs/core`
