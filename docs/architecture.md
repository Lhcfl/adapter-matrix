# adapter-matrix 架构与映射规范

状态：已按本规范完成重写（尚未用真实 homeserver 跑 §8.3 集成测试）

本文是 `@lhcfl/adapter-matrix` 重写时的规范文档：先定边界和映射，再写代码。后续实现、评审、测试都以本文为准；改行为先改这里。

## 1. 定位

一个 Koishi / Satori 的 Matrix 适配器：

- 接入方式：普通用户账号，不走 Application Service，不做 puppet；凭证支持二选一：
  - access token；或
  - 用户 id + 密码 + 恢复密钥（用于完成设备交叉签名验证，避免客户端显示「未验证」）。
- 向上：实现 Satori 的实体、事件、能力接口和消息编码约定，让 Koishi 只看到标准世界。
- 向下：用 matrix-js-sdk 连接 homeserver，封装 Matrix 的同步、状态、重试、媒体、权限等协议细节。

一句话：**把 Matrix 翻译成 Satori，把 Matrix 的复杂性关在适配器内部。**

## 2. 范围

### 2.1 本期做

- 文本 / 富文本 / @ 提及 / `@room` / 原生回复引用
- 消息编辑、删除、表情回应（reaction）
- 图片 / 文件 / 音频 / 视频收发
- 群（房间）/ 频道 / 成员 / 权限等级查询
- 空间 → 群 + 子房间频道
- 私聊 → 特殊群 DM 下的频道
- 邀请、自动进房、成员变动、房间元数据变更
- 接入与设备验证：access token，或 密码 + 恢复密钥 登录并通过交叉签名为当前设备签名（避免显示未验证）
- MSC4391：房间内结构化命令（命令描述发布 + 命令块接收）
- sync token / 会话 / crypto 状态持久化、断线重试、重启去重
- 真实 homeserver 的集成测试

### 2.2 明确不做（v1）

- 端到端加密消息收发（E2EE 聊天）：v1 翻译层仍不处理加密房间消息（加密事件忽略并打日志，不发送加密消息）。注意：密码登录的设备验证需要初始化 crypto 栈（设备密钥、secret storage、交叉签名），但这不等于承诺解密聊天消息。
- Application Service / puppet / 多账号代理
- Thread（`m.thread`）语义：thread 内消息按普通房间消息处理，不建模 thread
- Presence（在线状态）、已读回执、typing 事件
- 轮询（poll）、贴纸、通话等非消息事件

这些边界要写死在文档和测试里，不假装支持。

## 3. 架构

### 3.1 两个主文件夹

代码按职责分成两个主目录，根目录只放插件接入和胶水：

```
src/
  index.ts                 插件导出、Session 类型增强
  config.ts                配置项与 schema
  bot.ts                   Satori Bot 接口：参数整理 + 调用 client / translation
  adapter.ts               Satori Adapter：client 事件 → translation → Session → dispatch

  client/                  「和 Matrix 打交道」的全部内容
    index.ts               对外门面：连接生命周期、状态查询、操作
    bootstrap.ts           matrix-js-sdk 客户端创建、whoami、日志、重试/调度配置
    auth.ts                凭证模式（access token / 密码+恢复密钥）、登录、会话持久化与恢复
    verification.ts        Rust crypto 初始化、恢复密钥解锁 secret storage、交叉签名、设备签名与验证状态检查
    sync.ts                同步生命周期、事件订阅、去重、过滤、按房间排队
    events.ts              Matrix 侧规范化事件类型（判别联合，不暴露 SDK 类型）
    rooms.ts               房间目录：房间快照、成员、权限、空间子房间、缓存与失效
    dms.ts                 m.direct 私聊映射：读取、更新、查找/创建私聊房间
    relations.ts           回复引用、编辑、撤回、表情回应（reaction）的查询与解析
    sender.ts              出站发送：发送计划执行、队列、幂等事务、重试
    media.ts               mxc 解析、上传、鉴权下载代理
    storage.ts             dataDir 持久化：会话凭证、crypto 存储位置、sync token、filter id
    errors.ts              错误分类与重试判定
    logger.ts              SDK logger 适配与全局 logger 降噪

  translation/             「两种模型互译」的全部内容（纯逻辑，不联网、不碰 SDK）
    entities.ts            房间/用户/成员/空间/DM 快照 → Satori 实体
    inbound.ts             Matrix 事件 + 上下文 → Session 草稿
    outbound.ts            Satori 元素树 → Matrix 发送计划
    html.ts                Matrix formatted_body HTML ↔ Satori 元素
    elements.ts            Satori 元素树 → 纯文本 body + 富文本 html 规则
    commands.ts            MSC4391 命令描述/命令块编解码
    constants.ts           特殊 ID（如 DM 群 id）与平台常量
```

### 3.2 依赖方向

- `client/` 可以 import matrix-js-sdk、Node 内置模块、自己的类型；**不 import Satori/Koishi**。
- `translation/` 可以 import `@satorijs/*` 类型和 `client/` 的**纯数据类型**；**不 import matrix-js-sdk、不联网、不读缓存、不写日志副作用**。
- `bot.ts` / `adapter.ts` 是唯一同时认识两边的胶水层。
- matrix-js-sdk 的类实例和原始 JSON 不允许越过 `client/` 边界；进入 translation 的必须是 `client/events.ts`、`client/rooms.ts` 等定义的稳定快照类型。
- 依赖只能单向：`translation → client 类型`、`bot/adapter → client + translation`；`client` 和 `translation` 互不依赖对方的运行时逻辑。

### 3.3 三条硬规则

1. **状态只有一个 owner**：房间/成员/权限/空间/DM 信息归 `client/rooms.ts` 和 `client/dms.ts`；同步位置归 `client/storage.ts`。Bot、Adapter、translation 不各自藏缓存。
2. **翻译是纯函数**：需要成员昵称、房间名、被引用消息等上下文时，由 Adapter 在进入 translation 之前向 client 取齐；translation 内不发起任何网络请求。
3. **发送幂等**：每条出站事件在进入队列时确定事务 id，重试复用同一个；网络重试不允许产生重复消息。

## 4. 身份与层级映射

保留 Satori 的「群 → 频道 → 成员」层级。

### 4.1 平台与标识

| 概念 | 映射 |
|---|---|
| 平台名 | `matrix` |
| 机器人自身 id | Matrix 用户 id（`@bot:server`） |
| 用户 id | Matrix 用户 id（MXID） |
| 频道 id | Matrix 房间 id（`!room:server`） |
| 群 id（普通房间 / 空间） | 房间自己的 id |
| 群 id（私聊） | 固定保留值 `dm`（Matrix 房间 id 以 `!` 开头，不会冲突） |
| 私聊群名字 | `DM` |
| 私聊群头像 | 无 |

### 4.2 普通房间

- 一个已加入的普通房间 R：
  - 群：id = R，名字/头像取房间的 name/avatar
  - 频道：id = R，类型为文本频道，名字取房间名
  - 群列表里包含它；该群下的频道列表只有它自己
- 普通房间里的消息事件：session 的群 id 和频道 id 都是 R。

### 4.3 空间

- 一个已加入的空间 S：
  - 作为**一个群**：群 id = S，名字/头像取空间房间的 name/avatar
  - 该群下的**频道列表** = S 的 `m.space.child` 指向、且机器人已加入的子房间；每个子房间对应一个文本频道，频道 id = 子房间 id
  - **空间自己的房间不作为频道列出**；空间房间里的消息不翻译（空间通常只是容器）
- 子房间 C 本身仍然可以独立作为普通房间存在：群 C、频道 C。空间只是额外提供一个「按空间浏览频道」的群视图。
- 子房间里发生的消息/成员事件，其群 id 仍按房间自己的群 C（或 DM 群）计算，不按父空间计算；Matrix 房间可以有多个父空间，不存在唯一的父群。
- 嵌套空间作为子房间出现在上层空间的频道列表里；它自己也仍是一个群。
- 空间子房间列表变化（`m.space.child` 变化）→ 触发该空间群的 `guild-updated`。

### 4.4 私聊

- 所有私聊房间都放在**特殊群 DM** 下：
  - 群 id = `dm`，名字 = `DM`
  - 每个私聊房间是 DM 群下的一个频道：频道 id = 房间 id，频道类型 = 直接对话（DIRECT）
- Satori 的 `isDirect` 由频道类型决定，所以私聊频道自动是直接对话；同时它有 `guildId = dm`。
- 私聊房间的判定以 Matrix 账号数据里的 `m.direct` 映射为准：
  - 启动时从服务器读取；本地缓存是只读副本，不单独落盘
  - 收到账号数据更新时刷新
  - 收到带「直接对话」标记的邀请并接受后，把该房间登记进映射
- `createDirectChannel(userId)`：
  - 在映射里找目标用户、且双方仍在房间里的现有房间，复用
  - 没有则创建 Matrix 私聊房间（带直接对话标记并邀请对方），写入映射
  - 返回 DM 群下的 DIRECT 频道
- `getFriendList`：由已加入的私聊房间推导出对方用户列表。
- DM 群始终存在且可查询；`getChannelList(dm)` 返回所有已加入的私聊频道。
- DM 群和 DM 频道的成员/会话事件按 `guildId = dm` 处理（频道类型为 DIRECT）。

### 4.5 群 / 频道列表接口行为

| 接口 | 行为 |
|---|---|
| 群列表 | 所有已加入的非私聊房间（含空间）+ 特殊群 DM |
| 群信息 | DM 群返回固定信息；房间群按房间名/头像返回 |
| 频道列表（普通房间） | 返回该房间自己一个频道 |
| 频道列表（空间） | 返回已加入的子房间频道；没有则空列表 |
| 频道列表（DM 群） | 返回所有已加入的私聊频道 |
| 单频道查询 | 按房间 id 返回频道；私聊房间为 DIRECT 类型，其余为文本类型 |

### 4.6 用户、成员、权限

- 用户：id = MXID；name/nick = 房间外显示名或原始 id；avatar = 经媒体模块解析后的头像地址；isBot = 已登录机器人列表中是否存在该 id。
- 成员：user + 房间内显示名（displayname 或 MXID）+ 头像；roles 用权限等级表达时，role id = 权限等级数值字符串（没有权限信息时为空）。
- 静音：Matrix 没有临时静音，`muteGuildMember` 把对方权限压到 -1（持续时间参数在 v1 忽略，为已知语义差异）。
- 踢人/永久踢：普通踢人走 Matrix kick，永久踢走 ban。

### 4.7 接入、登录与设备验证

接入始终使用普通用户账号。配置必须且只能选择以下一种凭证组合：

1. **access token**
   - 直接使用已有 access token；启动时通过 whoami 获取自身用户 id（device id 如需要也从 token 所属设备信息取得）。
   - 不创建新设备。该会话在客户端显示为已验证还是未验证，取决于这个 token 所属设备此前是否已完成验证；适配器不改变它。
2. **密码 + 恢复密钥**
   - 配置项：用户 id（完整 Matrix 用户 id）、密码、恢复密钥（secret storage recovery key）。
   - 目标：用密码登录得到的新设备必须完成交叉签名，让 Element 等客户端看到的是已验证设备，而不是「未验证会话」。

密码 + 恢复密钥的登录与验证流程：

1. 优先复用 `dataDir` 中已保存且仍然有效的会话（access token、用户 id、device id、crypto 状态），后续启动不重复登录，也不更换设备。
2. 没有有效会话时，用用户 id + 密码走标准密码登录，拿到 access token、用户 id、device id，并立刻持久化。
3. 初始化 matrix-js-sdk 的 Rust crypto（设备密钥、交叉签名、secret storage 能力），并把 crypto 状态持久化在 `dataDir` 下；没有持久 crypto 状态就不能稳定保持已验证，因此**密码模式要求配置 `dataDir`**。
   - 实现方式：Node 没有原生 IndexedDB，使用 `fake-indexeddb` 提供 IndexedDB 实现，并把数据库内容快照到 `dataDir/crypto/store.bin`；启动后自动回放快照，设备密钥跨重启保持不变。快照文件权限仅当前用户可读。
4. 注册 secret storage 取密钥回调：把配置的恢复密钥解码后提供给 SDK，用于解锁 secret storage。恢复密钥只存在内存，不落盘、不进日志。
5. 开始同步并等待首次 sync 完成（此时 SDK 已上传设备密钥、拉取账号数据和 secret storage 状态）。
6. 通过 secret storage 解密主密钥以确认恢复密钥能解锁 secret storage，并取回账户的交叉签名私钥（尤其是 self-signing key）。账号没有把交叉签名密钥存进 secret storage 时直接失败，不自动生成新密钥。
7. 用账户的 self-signing key 为当前设备签名并上传签名（交叉签名当前设备），然后检查当前设备对账户所有者而言是「由所有者交叉签名」的状态（`getDeviceVerificationStatus` 的 signedByOwner / crossSigningVerified 为真）。
8. 验证完成前不向 Adapter 派发事件、不把 bot 标成 online；验证失败（恢复密钥错误、账户未启用 secret storage / 未设置交叉签名、无法上传签名、crypto 存储不可写等）作为致命启动错误抛出并停止同步，**不允许静默降级成未验证状态继续运行**。
9. 之后每次启动复用同一个会话、同一个 device id 和同一份 crypto 存储；只有会话失效（如 token 被注销）时才重新登录并重新走验证。重新登录时尽量沿用已保存的 device id，避免设备列表膨胀。

安全约束：

- 密码、恢复密钥、access token 都属于敏感信息：配置 schema 标记为 secret，只从配置/环境变量读取；不写日志、不进入调试消息记录。
- `dataDir/storage.json` 落盘的会话凭证（密码模式需要的 access token / 用户 id / device id）和 crypto 存储文件权限必须仅当前用户可读；密码和恢复密钥永不落盘。
- access token 模式不强制 `dataDir`；密码模式必须配置 `dataDir`，否则配置校验直接报错。

## 5. 入站翻译规范

### 5.1 处理流程

```
Matrix sync 事件
  → client：还原 raw 事件、过滤、去重、按房间排队
  → client：补 room_id，更新房间/成员缓存，解析引用消息
  → translation：生成 Session 草稿（类型、身份、内容、附带实体）
  → Adapter：创建 Session 并 dispatch
```

- 交给 translation 的上下文必须已经就绪：房间快照、发送者成员信息、被引用消息（若需要）。
- translation 返回纯数据结构；Adapter 负责把它变成 Satori Session 并派发。
- 普通消息、编辑、撤回、表情回应等由机器人自己发出的，不回派发给机器人；成员/状态类事件即使发送者是机器人自己也要按规则处理（例如自己加入房间 → `guild-added`）。

### 5.2 事件映射表

| Matrix 事件 | Satori 事件 | 关键字段 |
|---|---|---|
| 普通消息（`m.room.message`，非编辑） | `message` | messageId=事件 id，content/elements=解码内容，quote=被引用消息（若有），user/member=发送者，时间戳=origin_server_ts |
| 编辑（`m.relates_to.rel_type = m.replace`） | `message-updated` | messageId=被编辑的原消息 id，content/elements=新内容（取 `m.new_content`），user=编辑者，不解析 quote |
| 撤回（`m.room.redaction`） | `message-deleted` | messageId=被撤回的事件 id，content=撤回原因（可空），user=操作者 |
| 表情回应（`m.reaction`） | `reaction-added` | messageId=被回应的消息 id，content=表情 key，user=回应者 |
| 成员加入（非机器人） | `guild-member-added` | userId=目标用户，operatorId=操作者，member=目标成员 |
| 成员离开/被踢/被封禁（非机器人） | `guild-member-removed` | 同上 |
| 他人被邀请 | `guild-member-request` | 目标用户为非机器人时；userId=被邀请者，operatorId=邀请者 |
| 机器人自己被加入房间 | `guild-added` | 群=房间自己；启动时已经加入的房间不重复派发 |
| 机器人自己离开/被踢/被封禁 | `guild-deleted` | 群=房间自己 |
| 邀请机器人 | `guild-request` | messageId=房间 id，guildId/channelId=房间 id，userId=邀请者，content=邀请理由 |
| 房间名/公告/头像/创建信息/权限/加入规则变更 | `guild-updated` | guild 更新为当前快照；DM 房间的变更也发到 DM 群 |
| 空间子房间变更 | `guild-updated` | 针对该空间群 |
| 加密事件（`m.room.encrypted`） | 忽略 | debug 日志，不中断 sync |
| 其他事件 | 忽略 | 不产生 Session |

补充：

- 消息类型映射：
  - 文本 / notice → 文本内容（notice 通过事件语义区分，不改变正文）
  - 表情（emote）→ 斜体正文
  - 图片 / 文件 / 音频 / 视频 → 对应的 Satori 媒体元素，带文件地址、文件名、MIME 类型、大小、时长（有则带）
- 有 `formatted_body` 且格式为自定义 HTML → 解析 HTML 为 Satori 元素；否则把纯文本做转义后作为元素文本。
- 富文本里指向用户的 `matrix.to` 链接解析为 @ 元素；房间链接解析为频道链接元素。
- 引用消息只能放在 Satori 消息的 quote 字段，不能拼进正文前缀（拼进 content 会破坏命令匹配）。
- 引用解析失败（原事件 404 等）：
  - 保留被引用事件 id；被回复者优先从富回复的引用行或提及名单推断
  - 记录警告日志，不丢弃当前消息
- 机器人 `reaction` 的取消（对 reaction 事件做 redaction）v1 不单独建模为 `reaction-removed`，按普通撤回处理。
- 消息自己在其他端发出、且由机器人账号自己发送的普通消息丢弃。

### 5.3 消息内容与字段

- messageId：Matrix 事件 id；编辑事件是原消息 id；删除事件是被删除事件 id。
- user / member：发送者（或成员事件的 target）及其房间内成员信息；拿不到成员信息时至少有 `{ id }`。
- quote：向 client 取被引用事件并解码成 Universal.Message；只在单条消息查询时解析，消息列表默认不为每条消息额外拉引用（避免 N+1 网络请求），除非已命中缓存。
- 命令块（MSC4391）：`m.room.message` 内容包含命令块时：
  - 若提及了其他人且没提及机器人，不当作命令处理
  - 还原为「@机器人 + 命令 + 参数」的标准消息内容，附带引用（命令块可与回复共存）
  - 参数还原规则：房间/事件引用对象优先 event_id、其次 room_id；数组按空格展开；布尔值输出 true/false
- 时间戳统一使用 origin_server_ts；缺省（如 stripped invite 事件）时回退当前时间。

## 6. 出站翻译规范

### 6.1 流程

```
Satori 元素树
  → translation：生成 Matrix 发送计划（纯函数）
  → client/sender：入队、按房间顺序执行、上传、发送、重试
  → 结果：每条实际发出的消息 id / 错误列表
```

- 发送计划必须自包含：要发的正文、富文本、提及名单、回复/编辑关系、待上传媒体、每条消息的幂等事务 id。
- translation 不执行上传、不调用 SDK；client/sender 只执行计划，不解析元素树。
- 同一房间的出站操作进入串行 FIFO 队列，保证顺序；不同房间并行。
- 事务 id 在入队时固定，重试复用；禁止重试时生成新事务 id。
- 计划内有多条消息时：先完成所有媒体上传，再按顺序发送事件；上传失败则不发出任何消息。发送阶段某条失败时保留已成功的消息 id，并记录错误（部分成功语义明确）。

### 6.2 Satori 元素 → Matrix

| Satori 元素 | Matrix 输出 |
|---|---|
| 文本 | 纯文本 body；HTML 里转义，换行转 `<br/>`（代码块内保留字面换行） |
| 粗体/斜体/下划线/删除线/上下标/行内代码 | 对应的纯文本降级标记 + HTML 标签 |
| 代码块 | 纯文本围栏 + HTML `<pre>`（可带语言） |
| 段落 / 换行 | body 换行；HTML 中换行按 `<br/>`（代码块外） |
| 链接 | body 的 markdown 链接 + HTML `<a>` |
| @ 用户 | body 的 `@名字` + HTML 指向 matrix.to 用户链接 + `m.mentions.user_ids` |
| @ 全体 | body 的 `@room` + HTML 链接 + `m.mentions.room = true` |
| 房间/频道链接 | body 的 `#名字` + HTML 指向 matrix.to 房间链接 |
| 引用 | 只设置回复关系（`m.in_reply_to`），不拼进正文、不占提及 |
| 图片/视频/音频/文件 | 单独的媒体消息计划：上传后发对应 msgtype 事件，带文件名/MIME/大小；回复关系挂在第一条发出的消息上 |
| 不支持的元素 | 不报错，递归渲染其子内容 |

### 6.3 操作语义

- **普通消息**：一条 Satori 消息对应一个 Matrix 事件：纯文本 → `m.text`；单张媒体 → 对应媒体事件（文本作为 `body`/`formatted_body` caption，`filename` 保留）；多张媒体 → MSC4274 gallery 事件（文本作为整组 caption）。
- **回复**：放在 plan 生成的唯一事件上。
- **编辑**：只支持文本/富文本；转成替换关系 + 新内容字段，正文按 Matrix 习惯加星号前缀；待编辑内容含媒体 → 直接报错，不发送任何事件。
- **删除**：撤回目标事件。
- **表情回应**：发送 Matrix 的 reaction 事件。
- **取消表情回应**：查询该消息的 reaction，撤回机器人自己发的、key 相同的那条。
- **媒体**：上传得到 mxc 地址后再发消息事件；媒体下载默认走适配器代理（带 bot 凭据访问 homeserver 的 authenticated media），解决未鉴权端点 403 问题；详细方案见 §7.5。
- **长度与富文本**：body 和 formatted_body 各自独立生成，不共享可变缓冲；不允许出现两边拼接顺序不一致。

## 7. 客户端、状态与生命周期

### 7.1 同步

- 启动顺序：读本地存储 → 确定认证方式（access token，或 密码+恢复密钥登录并初始化 crypto，见 §4.7）→ 拿到自身用户 id → 加载私聊映射与已加入房间集合 → 注册事件订阅 → 开始同步 → 等待首次 sync → 密码模式完成设备交叉签名验证并在通过后放行事件派发。
- 首次同步（没有本地 sync token）：
  - 首次同步的时间线限制为 0，不拉历史消息
  - 设置忽略启动前事件的时间下界（双保险）
- 有 sync token 的启动：
  - 增量同步；停机期间的消息和状态变更按顺序处理
  - 增量 sync 不会重发停机期间的邀请 → 启动后补拉一次待处理邀请，并与正常 sync 的邀请按房间去重
- 重启后如果内存房间状态为空：
  - 不依赖 SDK 内存 store 作为唯一状态来源；房间信息按需从 Matrix API 取并缓存
  - 机器人启动时从服务器取一次已加入房间集合，用于避免对已有房间重复派发 `guild-added`
- 事件去重：从 SDK 的重复事件保护 + 客户端自己按事件 id 的有界去重（防止重连/补拉重复派发）。
- 同步失败：继承 SDK 重连循环；日志记录错误状态；不因为单条事件解码失败中断整个 sync（单条失败记日志并继续）。

### 7.2 房间目录与缓存

- `client/rooms.ts` 是房间信息的唯一缓存：
  - 房间快照：名称、主题、头像、是否空间、空间子房间、加入规则、权限等级
  - 成员快照：按用户 id 索引的成员信息（displayname/avatar/membership）
  - 缓存按房间懒加载：收到事件需要时取；取不到则通过 Matrix state/members 接口拉取整房间状态
  - 并发请求合并（同一房间同时只发一次 state 请求）
  - **收到所有状态事件（不只是时间线事件）都要更新/失效对应缓存**，包括离线期间在 sync 的 state 段里到达的状态变更
  - sync 出现 limited/gap 重置时间线时，对应房间缓存失效，下次访问重新拉取
- 解码普通消息时使用缓存里的发送者成员信息，**不允许每条消息各发一次成员查询**。

### 7.3 持久化

- `dataDir` 存在时，在 `dataDir/storage.json` 持久化：
  - sync token
  - sync filter id（避免每次启动都在服务器新建 filter）
  - 密码模式登录后得到的会话凭证（access token、用户 id、device id）；access token 模式不需要写会话凭证
- 密码模式还必须在 `dataDir` 下持久化 Rust crypto 状态（设备密钥、交叉签名状态等）；crypto 存储路径由 `dataDir` 派生，随适配器数据一起备份/迁移。
- 文件格式兼容旧版字段（保留未知字段），写入串行化，失败只警告不致命；会话凭证与 crypto 存储的权限仅当前用户可读。
- 密码、恢复密钥永不写入任何文件或日志。
- 不持久化房间缓存和 SDK 内存 store；重启后从同步/按需 API 恢复。

### 7.4 邀请与生命周期

- 收到邀请：
  - 按房间去重，避免 sync 和启动补拉重复处理
  - 派发 `guild-request`
  - 配置自动进房时自动加入；进房后由自身成员事件触发 `guild-added`
  - 邀请是直接对话（`is_direct`）且接受后，登记进私聊映射
  - 简单拒绝/离开邀请后清除去重记录，允许之后再次被邀请
- 自己加入新房间 → `guild-added`，并（若开启命令描述发布）在新房间发布命令描述
- 自己离开/被踢/被封禁 → `guild-deleted`
- 启动时已经加入的房间不补发 `guild-added`

### 7.5 媒体

- 上传：把媒体字节交给 Matrix 媒体上传接口，得到 mxc 地址后随消息事件发送。
- 下载与地址暴露：
  - 现代 Matrix 服务器要求鉴权下载；适配器为收到的媒体注册 Satori 内部路由，返回内部 URL，由内部路由携带 access token 代理下载
  - 这样 Koishi 侧拿到的图片/文件/头像地址可以正常下载，不依赖 homeserver 的未鉴权端点
  - 服务器不支持鉴权媒体时保留未鉴权直链方案
  - 加密附件（`content.file`）不支持解密，退回纯文本描述，不发出坏链接
- 头像、媒体元素的地址统一走 `client/media.ts` 解析。

### 7.6 错误与重试

- 错误分类：
  - 可重试传输错误：429（按 retry_after 或指数退避）、5xx、网络连接错误
  - 协议/业务错误：403/404/M_FORBIDDEN/M_NOT_FOUND 等，原样抛出并带错误码，不静默吞掉
  - 单条事件处理错误：记录日志，不阻塞后续事件
- 重试只在 `client/` 的传输封装层做；translation 不处理重试。
- 发送操作重试必须复用固定事务 id；上传失败可以在重试时重新上传（允许产生新的媒体地址，因为尚未发出消息事件）。
- 关闭 matrix-js-sdk 自带的发送队列/重试调度，避免和适配器自己的重试叠加成多层重试。

### 7.7 日志

- `client/logger.ts` 负责把 SDK 日志适配到宿主日志，并压低 SDK 模块级日志级别，避免 DEBUG 直写控制台。
- 默认不记录消息正文；开启调试日志时可以记录原始事件（需在文档明确包含正文）。
- 日志只使用宿主 logger，不在业务代码里直接打控制台。

## 8. 测试规范

### 8.1 纯翻译测试（默认全跑）

- `translation/entities`：房间/空间/DM/成员快照 → Satori 实体。
- `translation/inbound`：Matrix 事件 + 上下文 → Session 草稿；覆盖消息、编辑、删除、表情回应、成员、房间元数据、邀请、命令块、引用失败退化。
- `translation/outbound`：元素树 → 发送计划；覆盖提及、引用、编辑、图文混排、媒体拆分、多行/代码块、转义、非法编辑（媒体）。
- `translation/html`：formatted_body HTML ↔ Satori 元素，实体编码/解码、matrix.to 链接、引用块忽略、容器处理。
- `translation/commands`：MSC4391 状态 key 的哈希期望值、参数还原、命令描述编码。
- 所有用例带固定 fixture；不连网络、不创建 SDK 客户端。

### 8.2 client 单元测试

- storage：sync token / filter id / 会话凭证读写与旧文件兼容。
- auth：凭证模式校验（二选一互斥）、会话复用/过期重登、密码与恢复密钥不落盘。
- verification：恢复密钥解码与匹配、交叉签名就绪判断、设备签名结果检查（用桩对象模拟 SDK）。
- dms：m.direct 映射读取、更新、查找/创建行为（用可替换的传输接口或桩对象）。
- rooms：缓存命中、失效、并发请求合并、状态事件更新。
- sender：幂等事务 id 复用、部分失败语义、队列顺序。
- errors：分类与重试判定。
- sync：事件去重、首次同步历史屏蔽、房间队列串行、邀请/成员/账号数据/状态事件/时间线重置转发、sync 状态等待。
- media：mxc 解析、代理 URL、上传、认证下载与旧服务器回落。

### 8.3 真实 homeserver 集成测试（必做，env 门控）

通过 `MATRIX_TEST_ACCOUNT_FILE`（JSON：`id`/`token`/`password`/`recoveryKey`）或环境变量（`MATRIX_TEST_HOMESERVER`、`MATRIX_TEST_USER_ID`、`MATRIX_TEST_ACCESS_TOKEN`、`MATRIX_TEST_PASSWORD`、`MATRIX_TEST_RECOVERY_KEY`）提供测试 homeserver 与测试账号，缺少配置时跳过而不是伪造通过。测试用 Vitest，临时房间/密码模式新设备在 `afterAll` 清理，结束核对设备列表回到基线；测试过程不打印密钥。已实现覆盖：

1. access token 启动登录、首次同步、重启不重复触发消息且不新增设备
2. 密码 + 恢复密钥登录：新设备完成交叉签名验证（本地 + 服务端 `/keys/query` 签名），重启复用同一设备和验证状态，错误恢复密钥明确失败，不新增残留设备
3. 文本 / 富文本 / @ / 回复收发
4. 编辑、删除、表情回应、取消表情回应
5. 图片 / 文件 / 音频 / 视频上传下载（含鉴权媒体下载）
6. 房间列表、空间子房间频道、成员与权限查询
7. 私聊房间：DM 群映射、创建/复用私聊、朋友列表
8. 邀请：自动进房、guild-request、成员事件
9. 房间改名/头像/权限变更 → guild-updated
10. MSC4391 命令描述状态事件发布与命令块接收

测试不纳入「临时脚本」：所有验证脚本要么进测试目录并接入测试命令，要么删掉；不提交临时 mock server 当验证结果。

## 9. 重写顺序

1. 先实现 `client/` 基础：bootstrap、auth、verification、storage、sync、events、rooms、dms、sender、media；配一套假传输单元测试。
2. 实现 `translation/`：entities、html、elements、inbound、outbound、commands；先写纯函数测试。
3. 接 `bot.ts` / `adapter.ts`，跑通最小闭环：消息收发 + 回复 + 成员/房间信息。
4. 补全邀请、DM、空间、编辑/删除/表情回应、媒体、MSC4391。
5. 用真实 homeserver 跑 §8.3 全套集成测试，作为验收。
6. 最后更新 README / AGENTS 与旧代码移除。

## 10. 实现约定与待验证项

重写按以下默认决定落地；改行为先改这里，再改代码和测试：

1. v1 不做 E2EE 聊天消息（加密房间消息忽略并打日志）、thread、presence、已读回执、typing；密码登录只启用 crypto 栈做设备验证。
2. Node 下的 Rust crypto 存储使用 `fake-indexeddb` + `dataDir/crypto/store.bin` 快照；密码模式要求 `dataDir`。
3. 密码 + 恢复密钥验证失败默认拒绝启动并停止同步，不静默降级为未验证在线。
4. 设备验证在首次 sync 完成后进行（SDK 需要 sync 完成才上传设备密钥、拉取账号数据），验证通过前不派发事件。
5. 媒体下载注册 Satori 内部代理路由，代理内优先 authenticated media，旧服务器不支持时回落到未鉴权直链。
6. 消息列表默认不解析 quote，单条查询或传入已解析 quote 时才带；入站回复消息会解析 quote（失败退化为 id + 推断用户）。
7. 成员权限等级映射到 `roles[].id = 权限等级字符串`；`muteGuildMember` 压到 -1。
8. 空间自己的房间不列成频道、空间房间消息不翻译；DM 群固定存在且可查询。

真实 homeserver 集成测试已写在 `test/client/index.test.ts`（Vitest），使用单账号覆盖登录两种凭证、首同步/重启、临时房间消息/编辑/撤回/表情回应/媒体/状态缓存/MSC4391 与设备验证；依赖第二个用户的跨用户邀请/DM/成员事件不在单账号 E2E 覆盖内，由单元测试覆盖映射逻辑。缺少测试账号配置时跳过，不伪造通过。
