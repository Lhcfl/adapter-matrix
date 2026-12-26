# adapter-matrix 功能与能力

`@lhcfl/adapter-matrix`：用普通 Matrix 账号接入 homeserver 的 Koishi / Satori 适配器。
本文面向使用者，讲「能用什么、怎么映射、边界在哪」；组件内部设计见 [`architecture.md`](./architecture.md)。

## 1. 接入

| 项 | 说明 |
|---|---|
| 凭证（二选一） | ① access token；② 用户 id + 密码 + 恢复密钥 |
| 设备验证 | 首次登录必须完成设备交叉签名验证（密码模式需要恢复密钥），验证通过前不派发任何事件、不上线；失败即报致命错误 |
| 持久化 | `dataDir` 下保存 sync token、过滤条件、会话、crypto 快照（权限 0600）；重启自动沿用 |
| 媒体代理 | bot 自带 `/media` 内部路由，`mxc://` 统一转成 Satori 可用的代理 URL |

## 2. 身份与层级映射

| Satori | Matrix |
|---|---|
| 平台标识 `matrix` | — |
| 用户 | `@user:server`，显示名/头像来自 profile |
| 群（guild） | 房间 `!room:server`（含普通房间与空间） |
| 频道（channel） | 非空间的普通房间即自身频道；空间下的子房间是其频道 |
| 群目录 | 所有已加入且非 DM 的房间（DM 汇总为特殊群 `dm`） |
| 私聊 | 特殊群 `dm` 下的直接对话房间，成员 = 对话对方 |
| 权限等级 | Matrix power level 直接映射为 Satori 权限数值；静音实现为把对方压到 `events_default` 以下 |

空间支持嵌套：空间 A ⊃ 子房间 B 表达为 群 A 下有频道 B（`getChannelList` / `getSpaceChildren` / `isSpace`）。

## 3. 支持的功能（Satori API）

### 3.1 消息

| 能力 | 说明 |
|---|---|
| 收发文本 / 富文本 | body + `formatted_body`（HTML）双通道 |
| @ 提及、`@room` | 出站自动生成 `m.mentions`（MSC3952）；入站解析为 `<at>` |
| 原生回复引用 | `m.in_reply_to` ↔ `<quote>`（含被引用消息降级猜测） |
| 编辑 | `m.replace` + `m.new_content`（仅文本/富文本；含媒体直接报错） |
| 删除 / 撤回 | redaction；表情回应删除同理 |
| 表情回应 | `m.annotation` ↔ `createReaction` / `deleteReaction` |
| 媒体收发 | 图片 / 文件 / 音频 / 视频：出站先全部上传再发（部分失败保留已成功部分），入站经代理 URL |
| 多图画廊（MSC4274） | 多张媒体合成单个 `dm.filament.gallery`（`m.gallery` unstable）事件，`itemtypes` 数组 + 整组 caption；单张媒体即使带文本也发普通 `m.image`/`m.video`/`m.audio`/`m.file` 事件，文本作为 `body`/`formatted_body` caption，`filename` 保留；入站识别 unstable/stable msgtype 并展开为媒体元素 |
| 每消息 profile（MSC4144） | `com.beeper.per_message_profile`（`m.per_message_profile` unstable）：按消息覆盖发送者显示名/头像；入站按定义去除 body / HTML fallback 并替换用户资料（不含加密头像） |
| 图片包与自定义表情（MSC2545） | 已稳定：`m.room.image_pack` 状态事件与 `m.image_pack.rooms` 账号数据缓存；内联自定义表情 `<img data-mx-emoticon>` ↔ `<emoji>`；`m.sticker` 收发 |
| 消息历史 | 分页 `getMessageList`（`before`/`after`、升/降序） |
| 上传 | `createUpload`，返回代理 URL 供下游使用 |

### 3.2 查询

用户信息、好友（DM 汇总）、群列表、群详情（空间/成员/权限/头像）、频道列表、群成员列表与单成员（含 power level）、空间子房间。

### 3.3 管理

| 能力 | 实现 |
|---|---|
| 踢人 / 封禁 / 解封 | `kickGuildMember(permanent)` / `muteGuildMember`（压 power level） |
| 邀请审批 | `handleGuildRequest`（approve = join + 登记 m.direct；reject = leave） |
| 自动进房 | 配置 `autoJoin` 时收到邀请自动加入 |
| 私聊建立 | `createDirectChannel`（复用已有 DM 房间或新建 + 写 m.direct） |

### 3.4 命令（MSC4391）

- 指令列表变化时（`updateCommands`）把命令描述作为 `org.matrix.msc4391.command_description` 状态事件发布到所有已加入房间（无权限的房间跳过并记日志）
- 入站接受 `m.bot.command` 命令块，解析为 Satori 命令会话
- 可通过配置关闭或限定房间（`advertiseCommands` / `advertiseCommandsRooms`）

### 3.5 其它

- 加入/离开/被踢/邀请等成员与房间事件 → Satori 标准会话（guild-member-*、guild-request 等）
- 自动进房后补发命令描述
- 重启不重放历史：首次同步前的历史被屏蔽，增量同步事件去重

## 4. 消息格式支持

### 4.1 出站：Satori 元素 → Matrix（formatted_body）

| 元素 | 渲染 |
|---|---|
| 文本 `/ text` | 转义后进 body 与 HTML |
| `b` / `strong`、`i` / `em`、`u` / `ins`、`s` / `del`、`sup`、`sub`、`code` | 保留原始标签名（body 侧仍是 markdown 风格降级） |
| `u` / `ins`、`s` / `del`、`sup`、`sub`、`code` | 对应语义标签 |
| `a(href)` | `<a href>`，`@room`、房间链接会转成 `matrix.to` 链接 |
| `at(id)` | 提及：HTML 链接 + `m.mentions.user_ids` |
| `sharp(id)` | 房间链接（`matrix.to`） |
| `br` | body 里 `\n`、HTML 里 `<br/>`；多行文本自动换 `<br/>`（`<pre>` 内保留字面换行） |
| `p` | 段落 |
| `pre` / `code` | `<pre>`，块内不插 `<br/>` 避免双倍换行 |
| `quote` | `m.in_reply_to` 原生回复（不是拼进正文） |
| `img` / `image`、`video`、`audio` / `record`、`file` | `m.image` / `m.video` / `m.audio` / `m.file`，先上传 `mxc` 再发送 |
| `emoji`（或带 `data-mx-emoticon` 的 `img`） | 内联自定义表情：body `:shortcode:`，HTML `<img data-mx-emoticon src="mxc://..." alt title height="32"/>` |
| 任意其他 HTML 元素 | 原样透传标签与属性到 `formatted_body`（由 Matrix 客户端 sanitize）；body 只渲染子内容 |

### 4.2 入站：Matrix → Satori 元素

| Matrix | Satori |
|---|---|
| `m.text` / `m.notice` | 文本元素 |
| `m.emote` | `<i>` 斜体文本 |
| `formatted_body`（HTML） | 解析为 `b / i / s / u / code / pre / a / br / p / img / blockquote / 列表` 等元素，媒体 href 经代理 URL |
| `<img data-mx-emoticon>` | 仅接受 `mxc://`，解析为带 `data-mx-emoticon` 的自定义表情 `img`（其他 scheme 不渲染） |
| `m.image` / `m.video` / `m.audio` / `m.file` | `img` / `video` / `record` / `file` |
| `m.sticker` | 图片消息（`<img>`） |
| `m.in_reply_to` | `<quote>`（优先取被引用消息构造完整引用，取不到时降级为猜测引用的发送者） |
| `m.replace` 编辑 | 按编辑后内容解码 |
| `m.per_message_profile` | 覆盖发送者显示名/头像；`has_fallback` 时去除 `displayname: ` 前缀和 `data-mx-profile-fallback` 标签 |
| 加密事件（`m.room.encrypted`） | 忽略并记日志（v1 不支持 E2EE 解密） |
| 未知 msgtype | 忽略 |

## 5. 明确不支持（v1）

- **端到端加密聊天**：只做设备验证（signed），不解密加密房间消息、不发送加密消息
- Thread（`m.thread`）建模：thread 内消息按普通消息处理
- Presence / 已读回执 / typing
- 轮询、通话等非消息事件
- 角色管理 API（`setGuildMemberRole` 等）、入群申请审批（`handleGuildMemberRequest`）、好友管理（`deleteFriend`）、频道管理（`createChannel` 等）
- Application Service / puppet / 多账号

## 6. 配置项速览

| 配置 | 说明 |
|---|---|
| `homeserverUrl` | homeserver 地址 |
| `accessToken` 或 `userId` + `password` + `recoveryKey` | 凭证（二选一，敏感字段标 secret） |
| `dataDir` | 持久化目录（密码模式下必需） |
| `autoJoin` | 收到邀请自动加入 |
| `advertiseCommands` / `advertiseCommandsRooms` | MSC4391 命令描述发布开关与限定房间 |

## 7. 验证状态

- 单测（翻译、sender、crypto 快照/回放等）全绿，`pnpm test` 可跑
- 真实 homeserver 端到端测试已编写（`test/client/index.test.ts`），由 `MATRIX_TEST_ACCOUNT_FILE` 等环境变量门控；配置后运行 `pnpm test:e2e` 才真正执行