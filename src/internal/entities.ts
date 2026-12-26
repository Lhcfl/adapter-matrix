import { Universal } from '@satorijs/core'

import type { MemberSnapshot, Profile, RoomSnapshot } from '../client/events.ts'
import { DM_GUILD_ID, DM_GUILD_NAME } from './constants.ts'

export interface EntityContext {
  resolveMediaUrl?: (mxc?: string) => string | undefined
  isBot?: (userId: string) => boolean
  powerLevel?: number
}

export function buildDmGuild(): Universal.Guild {
  return { id: DM_GUILD_ID, name: DM_GUILD_NAME }
}

export function buildUser(userId: string, profile: Profile = {}, ctx: EntityContext = {}): Universal.User {
  return {
    id: userId,
    name: profile.displayname || userId,
    ...(profile.displayname ? { nick: profile.displayname } : {}),
    ...(profile.avatar_url ? { avatar: ctx.resolveMediaUrl?.(profile.avatar_url) } : {}),
    isBot: ctx.isBot?.(userId) ?? false,
  }
}

export function buildGuild(room: RoomSnapshot, ctx: EntityContext = {}): Universal.Guild {
  return {
    id: room.id,
    name: room.name || room.id,
    ...(room.avatarUrl ? { avatar: ctx.resolveMediaUrl?.(room.avatarUrl) } : {}),
  }
}

export function buildChannel(room: RoomSnapshot, _ctx: EntityContext = {}): Universal.Channel {
  return {
    id: room.id,
    name: room.name || room.id,
    type: room.isDirect ? Universal.Channel.Type.DIRECT : Universal.Channel.Type.TEXT,
  }
}

export function buildMember(member: MemberSnapshot, ctx: EntityContext = {}): Universal.GuildMember {
  const user = buildUser(
    member.userId,
    {
      ...(member.displayname ? { displayname: member.displayname } : {}),
      ...(member.avatarUrl ? { avatar_url: member.avatarUrl } : {}),
    },
    ctx,
  )
  return {
    user,
    name: member.displayname || member.userId,
    ...(member.displayname ? { nick: member.displayname } : {}),
    ...(member.avatarUrl ? { avatar: ctx.resolveMediaUrl?.(member.avatarUrl) } : {}),
    ...(ctx.powerLevel !== undefined ? { roles: [{ id: String(ctx.powerLevel) }] } : {}),
  }
}
