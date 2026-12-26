import { z } from 'zod'

import { defineMSC } from './index.ts'

/**
 * MSC2545: Image Packs (Emoticons & Stickers)
 * https://msc.sable.moe/msc/2545
 *
 * 已合并稳定：使用 m.room.image_pack 状态事件与 m.image_pack.rooms 账号数据。
 */

export type ImagePackUsage = 'emoticon' | 'sticker'

export interface ImagePackImage {
  url: string
  body?: string
  info?: Record<string, unknown>
}

export interface ImagePackInfo {
  display_name?: string
  avatar_url?: string
  usage?: ImagePackUsage[]
  attribution?: string
}

export interface ImagePackContent {
  images: Record<string, ImagePackImage>
  pack?: ImagePackInfo
}

export interface ImagePackRoomsContent {
  rooms: Record<string, Record<string, Record<string, unknown>>>
}

export interface RoomImagePack {
  roomId: string
  stateKey: string
  content: ImagePackContent
}

const SHORTCODE_MAX_BYTES = 100
const textEncoder = new TextEncoder()

/** MSC2545 shortcode 语法：[a-zA-Z0-9-_]+，UTF-8 不超过 100 字节。 */
function isValidShortcode(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) return false
  return textEncoder.encode(value).byteLength <= SHORTCODE_MAX_BYTES
}

function isMxcUri(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('mxc://') && value.isWellFormed() && !value.includes('\0')
}

const mxcSchema = z.string().refine(isMxcUri, 'url must be a mxc:// URI')
const imageSchema = z.object({
  url: mxcSchema,
  body: z.string().optional(),
  info: z.record(z.string(), z.unknown()).optional(),
})

const usageSchema = z.unknown().transform((value): ImagePackUsage[] | undefined => {
  if (!Array.isArray(value)) return undefined
  const usages = value.filter((item): item is ImagePackUsage => item === 'emoticon' || item === 'sticker')
  return usages.length ? [...new Set(usages)] : undefined
})

const packSchema = z.object({
  display_name: z.string().optional().catch(undefined),
  avatar_url: z
    .union([z.literal(''), mxcSchema])
    .optional()
    .catch(undefined),
  usage: usageSchema.catch(undefined),
  attribution: z.string().optional().catch(undefined),
})

const rawImagePackSchema = z.object({
  images: z.record(z.string(), z.unknown()),
  pack: packSchema.optional().catch(undefined),
})

const imagePackRoomsSchema = z.object({
  rooms: z.record(z.string(), z.unknown()),
})

/** 解析并归一化 m.room.image_pack 的 content；缺少有效 images 时返回 undefined。 */
function normalizeImagePack(raw: unknown): ImagePackContent | undefined {
  const parsed = rawImagePackSchema.safeParse(raw)
  if (!parsed.success) return undefined
  const images: Record<string, ImagePackImage> = {}
  for (const [shortcode, rawImage] of Object.entries(parsed.data.images)) {
    if (!shortcode) continue
    const image = imageSchema.safeParse(rawImage)
    if (!image.success) continue
    images[shortcode] = {
      url: image.data.url,
      ...(image.data.body !== undefined ? { body: image.data.body } : {}),
      ...(image.data.info !== undefined ? { info: image.data.info } : {}),
    }
  }
  const pack: ImagePackInfo = {}
  const parsedPack = parsed.data.pack
  if (parsedPack) {
    if (parsedPack.display_name !== undefined) pack.display_name = parsedPack.display_name
    if (parsedPack.avatar_url !== undefined) pack.avatar_url = parsedPack.avatar_url
    if (parsedPack.usage !== undefined) pack.usage = parsedPack.usage
    if (parsedPack.attribution !== undefined) pack.attribution = parsedPack.attribution
  }
  return {
    images,
    ...(Object.keys(pack).length ? { pack } : {}),
  }
}

/** 解析并归一化 m.image_pack.rooms 账号数据。 */
function normalizeImagePackRooms(raw: unknown): ImagePackRoomsContent | undefined {
  const parsed = imagePackRoomsSchema.safeParse(raw)
  if (!parsed.success) return undefined
  const rooms: ImagePackRoomsContent['rooms'] = {}
  for (const [roomId, rawRoom] of Object.entries(parsed.data.rooms)) {
    const room = z.record(z.string(), z.unknown()).safeParse(rawRoom)
    if (!room.success) continue
    const stateKeys: Record<string, Record<string, unknown>> = {}
    for (const [stateKey, rawValue] of Object.entries(room.data)) {
      const value = z.record(z.string(), z.unknown()).safeParse(rawValue)
      if (value.success) stateKeys[stateKey] = value.data
    }
    rooms[roomId] = stateKeys
  }
  return { rooms }
}

export const msc2545 = defineMSC({
  id: 'MSC2545',
  description: 'Image Packs (Emoticons & Stickers)',
  stable: true,
  prefixs: {
    image_pack: {
      stable: 'm.room.image_pack',
      unstable: 'im.ponies.room_emotes',
    },
    image_pack_rooms: {
      stable: 'm.image_pack.rooms',
      unstable: 'im.ponies.emote_rooms',
    },
  } as const,

  isValidShortcode,
  isMxcUri,
  normalizeImagePack,
  normalizeImagePackRooms,

  parser(raw: Record<string, any> | undefined): ImagePackContent | undefined {
    return normalizeImagePack(raw)
  },
})
