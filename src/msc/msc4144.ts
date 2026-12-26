import { z } from 'zod'

import { defineMSC } from './index.ts'

/**
 * MSC4144: Per-message profiles
 * https://msc.sable.moe/msc/4144
 *
 * 消息事件可以通过 m.per_message_profile 覆盖发送者的显示名和头像。
 * 提案未稳定，按约定使用 unstable prefix（com.beeper.per_message_profile）。
 *
 * 端到端加密相关的 avatar_file 不在实现范围内；只支持未加密 avatar_url。
 */

export interface PerMessageProfile {
  /** 必填，opaque string，在同一个真实 MXID 下标识不同 profile */
  id: string
  /** 非空时覆盖显示名；空串/null 等同于省略（回退到成员事件显示名） */
  displayname?: string
  /** mxc:// URI；空串表示清空头像；省略/null 回退到成员事件头像 */
  avatar_url?: string
  /** 是否在正文 / 富文本里带了给旧客户端的 fallback */
  has_fallback?: boolean
}

const PROFILE_STRING_MAX_BYTES = 255
const textEncoder = new TextEncoder()

/** MSC4144 字段限制：UTF-8 最多 255 字节、每个码点都是 Unicode scalar、不能含 NUL。 */
function isValidProfileString(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.includes('\0')) return false
  if (!value.isWellFormed()) return false
  return textEncoder.encode(value).byteLength <= PROFILE_STRING_MAX_BYTES
}

function isMxcUri(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('mxc://') && value.isWellFormed() && !value.includes('\0')
}

const profileStringSchema = z.string().refine(isValidProfileString, 'invalid per-message profile string')
const idSchema = profileStringSchema.refine((value) => value.length > 0, 'per-message profile id is required')
const displaynameSchema = profileStringSchema
  .nullish()
  .transform((value) => value ?? undefined)
  .catch(undefined)
const avatarSchema = z
  .union([z.literal(''), z.string().refine(isMxcUri, 'avatar_url must be a mxc:// URI')])
  .nullish()
  .transform((value) => value ?? undefined)
  .catch(undefined)
const hasFallbackSchema = z.boolean().optional().catch(undefined)

const rawProfileSchema = z.object({
  id: idSchema,
  displayname: displaynameSchema,
  avatar_url: avatarSchema,
  has_fallback: hasFallbackSchema,
})

const contentSchema = z.record(z.string(), z.unknown())

/** 把原始 Matrix profile 对象归一化成内部结构并校验字段；无效对象返回 undefined。 */
function normalizePerMessageProfile(raw: unknown): PerMessageProfile | undefined {
  const parsed = rawProfileSchema.safeParse(raw)
  if (!parsed.success) return undefined
  const { id, displayname, avatar_url, has_fallback } = parsed.data
  const profile: PerMessageProfile = { id }
  if (displayname !== undefined) profile.displayname = displayname
  if (avatar_url !== undefined) profile.avatar_url = avatar_url
  if (has_fallback !== undefined) profile.has_fallback = has_fallback
  return profile
}

/** 从消息 content 读取 per-message profile（未稳定前只读 unstable prefix）。 */
function readPerMessageProfile(content: unknown): PerMessageProfile | undefined {
  const parsed = contentSchema.safeParse(content)
  if (!parsed.success) return undefined
  return normalizePerMessageProfile(parsed.data[msc4144.prefix.profile])
}

export const msc4144 = defineMSC({
  id: 'MSC4144',
  description: 'Per-message profiles',
  stable: false,
  prefixs: {
    profile: {
      stable: 'm.per_message_profile',
      unstable: 'com.beeper.per_message_profile',
    },
  } as const,

  isValidProfileString,
  isMxcUri,
  normalizePerMessageProfile,
  readPerMessageProfile,

  parser(raw: Record<string, any> | undefined): PerMessageProfile | undefined {
    return readPerMessageProfile(raw)
  },
})
