import type { MemberSnapshot, Profile, RoomMessageContent } from '../client/events.ts'
import type { PerMessageProfile } from '../msc/msc4144.ts'

const HTML_FALLBACK = /<strong\s+data-mx-profile-fallback(?:="")?\s*>([^<]+): <\/strong\s*>/gi

/** MSC4144: fallback 只在 displayname 是非空字符串且显式声明 has_fallback 时存在。 */
export function profileHasFallback(profile: PerMessageProfile | undefined): profile is PerMessageProfile {
  return Boolean(profile?.has_fallback === true && profile.displayname)
}

/**
 * 按 MSC4144 定义去掉消息正文/富文本里的 fallback。
 * 只有 has_fallback=true 且 displayname 非空时才处理；返回新对象，不修改输入。
 */
export function stripPerMessageProfileFallback<T extends RoomMessageContent>(
  content: T,
  profile: PerMessageProfile | undefined,
): T {
  if (!profileHasFallback(profile)) return content
  const displayname = profile.displayname!
  let changed = false
  const next: T = { ...content }

  const prefix = `${displayname}: `
  if (typeof next.body === 'string' && next.body.startsWith(prefix)) {
    next.body = next.body.slice(prefix.length)
    changed = true
  }
  if (typeof next.formatted_body === 'string') {
    const stripped = next.formatted_body.replace(HTML_FALLBACK, '')
    if (stripped !== next.formatted_body) {
      next.formatted_body = stripped
      changed = true
    }
  }
  return changed ? next : content
}

/** 计算覆盖后的显示名/头像；avatar_url='' 表示显式清空头像。 */
export function resolveProfileWithOverride(
  member: MemberSnapshot | undefined,
  profile: PerMessageProfile | undefined,
): Profile {
  const displayname = profile?.displayname || member?.displayname
  let avatar_url = member?.avatarUrl
  if (profile && profile.avatar_url !== undefined) {
    avatar_url = profile.avatar_url === '' ? undefined : profile.avatar_url
  }
  return {
    ...(displayname ? { displayname } : {}),
    ...(avatar_url ? { avatar_url } : {}),
  }
}

/** 把 per-message profile 应用到发送者成员快照；没有成员且没有覆盖时保持 undefined。 */
export function applyPerMessageProfileToMember(
  member: MemberSnapshot | undefined,
  userId: string,
  profile: PerMessageProfile | undefined,
): MemberSnapshot | undefined {
  if (!member && !profile) return undefined
  const resolved = resolveProfileWithOverride(member, profile)
  if (!member && !resolved.displayname && !resolved.avatar_url) return undefined
  const base = member ?? { userId, membership: 'join' as const }
  return {
    userId: base.userId || userId,
    membership: base.membership,
    ...(resolved.displayname ? { displayname: resolved.displayname } : {}),
    ...(resolved.avatar_url ? { avatarUrl: resolved.avatar_url } : {}),
  }
}
