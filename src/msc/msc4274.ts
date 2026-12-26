import { defineMSC } from './index.ts'

/**
 * MSC4274: Inline media galleries via msgtypes
 * https://github.com/matrix-org/matrix-spec-proposals/blob/main/proposals/4274-inline-media-galleries-via-msgtypes.md
 *
 * 单个 m.room.message（m.gallery）事件里内联多张媒体：content.itemtypes
 * 是有序数组，每项与 m.image / m.video / m.audio / m.file 的 content 同构
 * （用 itemtype 而不是 msgtype）。body / formatted_body 是整组媒体的 caption。
 *
 * 提案未稳定，按约定使用 unstable prefix（dm.filament.gallery）。
 */
export const msc4274 = defineMSC({
  id: 'MSC4274',
  description: 'Inline media galleries via msgtypes: multiple media items in a single m.room.message event',
  stable: false,
  prefixs: {
    gallery: {
      stable: 'm.gallery',
      unstable: 'dm.filament.gallery',
    },
  } as const,
})
