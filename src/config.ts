import { HTTP, Schema } from '@satorijs/core'

export interface MatrixConfig extends HTTP.Config {
  homeserverUrl: string
  /** 已有 access token；与 password + recoveryKey 二选一 */
  accessToken?: string
  /** 完整 Matrix 用户 id，例如 @bot:example.org；access token 模式可选，密码模式必填 */
  userId?: string
  /** 密码登录用；必须和 recoveryKey 一起提供 */
  password?: string
  /** secret storage 恢复密钥；必须和 password 一起提供 */
  recoveryKey?: string
  /** 保存 sync token / 会话 / crypto 状态；密码模式必填 */
  dataDir?: string
  /** 收到邀请后自动进房 */
  autoJoin?: boolean
  /** MSC4391：把命令描述作为状态事件发布到房间（会在房间里写状态事件） */
  advertiseCommands?: boolean
  /** 只在这些房间里发布命令描述（留空 = 所有已加入房间），便于灰度验证 */
  advertiseCommandsRooms?: string[]
}

/** cordis 通过 `plugin.Config` 做配置校验，所以这里用 static 而不是 TS namespace */
export const MatrixConfigSchema: Schema<MatrixConfig> = Schema.intersect([
  HTTP.createConfig('https://matrix.example.org'),
  Schema.object({
    homeserverUrl: Schema.string().description('Homeserver 地址，例如 `https://matrix.example.org`。').required(),
    accessToken: Schema.string()
      .description('已有账号的 access token；与 password + recoveryKey 二选一。')
      .role('secret'),
    userId: Schema.string().description('完整 Matrix 用户 id（@name:server）；access token 模式可选，密码模式必填。'),
    password: Schema.string().description('密码登录用；必须和 recoveryKey 一起提供。').role('secret'),
    recoveryKey: Schema.string()
      .description('secret storage 恢复密钥，用于交叉签名验证设备；必须和 password 一起提供。')
      .role('secret'),
    dataDir: Schema.string().description('保存 sync token、会话凭证和 crypto 状态的目录；密码模式必填。'),
    autoJoin: Schema.boolean().description('收到邀请后自动加入房间。').default(true),
    advertiseCommands: Schema.boolean().description('按 MSC4391 把命令描述作为房间状态事件发布。').default(false),
    advertiseCommandsRooms: Schema.array(Schema.string())
      .description('只在这些房间发布命令描述（留空 = 所有已加入房间）。')
      .role('table'),
  }),
]) as any
