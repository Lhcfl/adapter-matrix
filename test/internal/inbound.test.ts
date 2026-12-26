import assert from 'node:assert/strict'
import { describe, test } from 'vitest'

import type { MatrixEvent, MemberSnapshot, RoomSnapshot } from '../../src/client/events.ts'
import { COMMAND_BLOCK } from '../../src/internal/commands.ts'
import { DM_GUILD_ID } from '../../src/internal/constants.ts'
import {
  buildFallbackQuote,
  buildQuotedMessage,
  type InboundContext,
  translateEvent,
  translateInvite,
  translateMyMembership,
} from '../../src/internal/inbound.ts'

const SELF = '@bot:hs'
const ROOM = '!room:hs'
const mediaUrl = (mxc?: string) => (mxc ? mxc.replace('mxc://', 'https://proxy/') : undefined)
const isBot = (userId: string) => userId === SELF

function room(overrides: Partial<RoomSnapshot> = {}): RoomSnapshot {
  return {
    id: ROOM,
    name: 'Test Room',
    isSpace: false,
    isDirect: false,
    spaceChildren: [],
    powerLevels: {},
    encryptionEnabled: false,
    ...overrides,
  }
}

function member(userId: string, displayname?: string): MemberSnapshot {
  return {
    userId,
    membership: 'join',
    ...(displayname ? { displayname } : {}),
    avatarUrl: 'mxc://hs/avatar',
  }
}

function event(type: string, content: any, extra: Partial<MatrixEvent<any>> = {}): MatrixEvent<any> {
  return {
    type,
    event_id: '$ev1',
    room_id: ROOM,
    sender: '@alice:hs',
    origin_server_ts: 1700000000000,
    content,
    ...extra,
  }
}

function ctx(overrides: Partial<InboundContext> = {}): InboundContext {
  return {
    selfUserId: SELF,
    roomId: ROOM,
    event: event('m.room.message', { msgtype: 'm.text', body: 'hello' }),
    room: room(),
    senderMember: member('@alice:hs', 'Alice'),
    isDirect: false,
    mediaUrl,
    isBot,
    ...overrides,
  }
}

describe('消息解码', () => {
  test('普通文本消息：内容、发送者、群/频道映射', () => {
    const draft = translateEvent(ctx())!
    assert.equal(draft.type, 'message')
    assert.equal(draft.guildId, ROOM)
    assert.equal(draft.channelId, ROOM)
    assert.equal(draft.isDirect, false)
    assert.equal(draft.guild?.name, 'Test Room')
    assert.equal(draft.user?.name, 'Alice')
    assert.equal(draft.member?.name, 'Alice')
    assert.equal(draft.messageId, '$ev1')
    assert.equal(draft.timestamp, 1700000000000)
    assert.equal(draft.message?.id, '$ev1')
    assert.equal(draft.message?.content, 'hello')
    assert.equal(draft.message?.elements?.join(''), 'hello')
    assert.equal(draft.message?.user?.id, '@alice:hs')
  })

  test('私聊消息挂在 DM 群下，频道为 DIRECT', () => {
    const draft = translateEvent(ctx({ isDirect: true, room: room({ isDirect: true }) }))!
    assert.equal(draft.guildId, DM_GUILD_ID)
    assert.equal(draft.guild?.name, 'DM')
    assert.equal(draft.channelId, ROOM)
    assert.equal(draft.isDirect, true)
  })

  test('引用消息进入 message.quote，不拼进正文', () => {
    const quoted = { id: '$m1', content: '被回复的消息', user: { id: '@bob:hs' } }
    const draft = translateEvent(
      ctx({
        event: event('m.room.message', {
          msgtype: 'm.text',
          body: '/act 拍了拍',
          'm.relates_to': { 'm.in_reply_to': { event_id: '$m1' } },
        }),
        quoted,
      }),
    )!
    assert.equal(draft.message?.content, '/act 拍了拍')
    assert.equal(draft.message?.quote, quoted)
  })

  test('emote 斜体、notice 保持正文、formatted_body 解析 HTML', () => {
    const emote = translateEvent(ctx({ event: event('m.room.message', { msgtype: 'm.emote', body: 'waves' }) }))!
    assert.equal(emote.message?.content, '<i>waves</i>')
    const notice = translateEvent(ctx({ event: event('m.room.message', { msgtype: 'm.notice', body: 'note' }) }))!
    assert.equal(notice.message?.content, 'note')
    const html = translateEvent(
      ctx({
        event: event('m.room.message', {
          msgtype: 'm.text',
          body: 'hi alice',
          format: 'org.matrix.custom.html',
          formatted_body: '<b>hi</b> <a href="https://matrix.to/#/@alice:hs">alice</a>',
        }),
      }),
    )!
    assert.equal(html.message?.content, '<b>hi</b> <at id="@alice:hs" name="alice"/>')
  })

  test('媒体消息转成对应 Satori 媒体元素并走 mediaUrl resolver', () => {
    const image = translateEvent(
      ctx({
        event: event('m.room.message', {
          msgtype: 'm.image',
          body: 'a.png',
          url: 'mxc://hs/abc',
          filename: 'a.png',
          info: { mimetype: 'image/png', size: 123, duration: 5 },
        }),
      }),
    )!
    assert.equal(
      image.message?.content,
      '<img src="https://proxy/hs/abc" filename="a.png" type="image/png" size="123" duration="5"/>',
    )
    const file = translateEvent(
      ctx({
        event: event('m.room.message', { msgtype: 'm.file', body: 'b.pdf', url: 'mxc://hs/b' }),
      }),
    )!
    assert.ok(file.message?.content?.startsWith('<file '))
    const audio = translateEvent(
      ctx({
        event: event('m.room.message', { msgtype: 'm.audio', body: 'a.ogg', url: 'mxc://hs/a' }),
      }),
    )!
    assert.ok(audio.message?.content?.startsWith('<record '))
    const video = translateEvent(
      ctx({
        event: event('m.room.message', { msgtype: 'm.video', body: 'v.mp4', url: 'mxc://hs/v' }),
      }),
    )!
    assert.ok(video.message?.content?.startsWith('<video '))
  })

  test('MSC4274 画廊：caption + 多个 itemtypes 解码为媒体元素', () => {
    const gallery = translateEvent(
      ctx({
        event: event('m.room.message', {
          msgtype: 'dm.filament.gallery',
          body: 'my photos',
          format: 'org.matrix.custom.html',
          formatted_body: '<b>my photos</b>',
          itemtypes: [
            {
              itemtype: 'm.image',
              body: 'a.png',
              url: 'mxc://hs/a',
              filename: 'a.png',
              info: { mimetype: 'image/png', size: 1 },
            },
            { itemtype: 'm.image', body: 'b.jpg', url: 'mxc://hs/b' },
            { itemtype: 'm.video', body: 'c.mp4', url: 'mxc://hs/c' },
            { itemtype: 'm.file', body: 'd.pdf', url: 'mxc://hs/d' },
          ],
        }),
      }),
    )!
    assert.equal(
      gallery.message?.content,
      '<b>my photos</b><img src="https://proxy/hs/a" filename="a.png" type="image/png" size="1"/><img src="https://proxy/hs/b"/><video src="https://proxy/hs/c"/><file src="https://proxy/hs/d"/>',
    )
  })

  test('MSC4274 稳定 prefix 的 m.gallery 同样解码；无 caption 只留媒体', () => {
    const gallery = translateEvent(
      ctx({
        event: event('m.room.message', {
          msgtype: 'm.gallery',
          itemtypes: [{ itemtype: 'm.image', body: 'a.png', url: 'mxc://hs/a' }],
        }),
      }),
    )!
    assert.equal(gallery.message?.content, '<img src="https://proxy/hs/a"/>')
  })

  test('加密附件退回正文描述；不支持的 msgtype 返回 undefined', () => {
    const encrypted = translateEvent(
      ctx({
        event: event('m.room.message', {
          msgtype: 'm.file',
          body: 'secret.pdf',
          file: { url: 'mxc://hs/enc' },
        }),
      }),
    )!
    assert.equal(encrypted.message?.content, 'secret.pdf')
    const unsupported = translateEvent(ctx({ event: event('m.room.message', { msgtype: 'm.sticker', body: 'x' }) }))
    assert.equal(unsupported, undefined)
  })

  test('编辑消息转 message-updated，取 m.new_content，messageId 是原消息，不带 quote', () => {
    const draft = translateEvent(
      ctx({
        event: event('m.room.message', {
          msgtype: 'm.text',
          body: '* new',
          'm.new_content': { msgtype: 'm.text', body: 'new' },
          'm.relates_to': { rel_type: 'm.replace', event_id: '$old' },
        }),
        quoted: { id: '$m1', content: 'old' },
      }),
    )!
    assert.equal(draft.type, 'message-updated')
    assert.equal(draft.messageId, '$old')
    assert.equal(draft.message?.id, '$old')
    assert.equal(draft.message?.content, 'new')
    assert.equal(draft.message?.quote, undefined)
  })

  test('表情回应与撤回', () => {
    const reaction = translateEvent(
      ctx({
        event: event('m.reaction', {
          'm.relates_to': { rel_type: 'm.annotation', event_id: '$msg', key: '👍' },
        }),
      }),
    )!
    assert.equal(reaction.type, 'reaction-added')
    assert.equal(reaction.messageId, '$msg')
    assert.equal(reaction.content, '👍')
    assert.equal(
      translateEvent(
        ctx({
          event: event('m.reaction', { 'm.relates_to': { rel_type: 'm.annotation' } }),
        }),
      ),
      undefined,
    )

    const redaction = translateEvent(
      ctx({
        event: event('m.room.redaction', { reason: 'spam' }, { redacts: '$target' }),
      }),
    )!
    assert.equal(redaction.type, 'message-deleted')
    assert.equal(redaction.messageId, '$target')
    assert.equal(redaction.content, 'spam')
    const contentRedacts = translateEvent(
      ctx({
        event: event('m.room.redaction', { redacts: '$other' }),
      }),
    )!
    assert.equal(contentRedacts.messageId, '$other')
    assert.equal(contentRedacts.content, '')
  })

  test('自己发送的普通消息/编辑/撤回/表情回应丢弃', () => {
    const own = event('m.room.message', { msgtype: 'm.text', body: 'me' }, { sender: SELF })
    assert.equal(translateEvent(ctx({ event: own })), undefined)
    assert.equal(
      translateEvent(ctx({ event: event('m.room.redaction', {}, { sender: SELF, redacts: '$x' }) })),
      undefined,
    )
    assert.equal(
      translateEvent(
        ctx({
          event: event(
            'm.reaction',
            { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$x', key: '👍' } },
            { sender: SELF },
          ),
        }),
      ),
      undefined,
    )
  })

  test('加密事件返回 undefined', () => {
    assert.equal(
      translateEvent(ctx({ event: event('m.room.encrypted', { algorithm: 'm.megolm.v1.aes-sha2' }) })),
      undefined,
    )
  })
})

describe('MSC2545 自定义表情与 sticker', () => {
  test('m.sticker 事件解码为图片消息；自己发的丢弃', () => {
    const sticker = translateEvent(
      ctx({
        event: event('m.sticker', {
          body: 'a cat',
          url: 'mxc://hs/sticker',
          info: { mimetype: 'image/png', size: 42, w: 512, h: 512 },
        }),
      }),
    )!
    assert.equal(sticker.type, 'message')
    assert.equal(sticker.message?.content, '<img src="https://proxy/hs/sticker" type="image/png" size="42"/>')
    assert.equal(translateEvent(ctx({ event: event('m.sticker', { url: 'mxc://hs/x' }, { sender: SELF }) })), undefined)
  })
})

describe('MSC4144 per-message profile', () => {
  const PROFILE = 'com.beeper.per_message_profile'

  test('用 per-message profile 覆盖发送者显示名与头像，保留真实 MXID', () => {
    const draft = translateEvent(
      ctx({
        event: event('m.room.message', {
          msgtype: 'm.text',
          body: 'hello',
          [PROFILE]: { id: 'meow', displayname: 'cat', avatar_url: 'mxc://hs/cat' },
        }),
      }),
    )!
    for (const user of [draft.user, draft.member?.user, draft.message?.user]) {
      assert.equal(user?.id, '@alice:hs')
      assert.equal(user?.name, 'cat')
      assert.equal(user?.nick, 'cat')
      assert.equal(user?.avatar, 'https://proxy/hs/cat')
    }
    assert.equal(draft.member?.name, 'cat')
    assert.equal(draft.member?.nick, 'cat')
    assert.equal(draft.member?.avatar, 'https://proxy/hs/cat')
  })

  test('按定义去除 plaintext 与 HTML fallback（含 ="" 形式）', () => {
    const plain = translateEvent(
      ctx({
        event: event('m.room.message', {
          msgtype: 'm.text',
          body: 'cat: Hello, World!',
          format: 'org.matrix.custom.html',
          formatted_body: '<p><strong data-mx-profile-fallback>cat: </strong>Hello, World!</p>',
          [PROFILE]: { id: 'meow', displayname: 'cat', has_fallback: true },
        }),
      }),
    )!
    assert.equal(plain.message?.content, 'Hello, World!')

    const emptyAttr = translateEvent(
      ctx({
        event: event('m.room.message', {
          msgtype: 'm.text',
          body: 'a & b: hi',
          format: 'org.matrix.custom.html',
          formatted_body: '<strong data-mx-profile-fallback="">a &amp; b: </strong>hi',
          [PROFILE]: { id: 'x', displayname: 'a & b', has_fallback: true },
        }),
      }),
    )!
    assert.equal(emptyAttr.message?.content, 'hi')
  })

  test('没有 has_fallback 或 displayname 为空时不剥 fallback；空头像清空、非 mxc 头像回退成员', () => {
    const noFlag = translateEvent(
      ctx({
        event: event('m.room.message', {
          msgtype: 'm.text',
          body: 'cat: hi',
          [PROFILE]: { id: 'meow', displayname: 'cat' },
        }),
      }),
    )!
    assert.equal(noFlag.message?.content, 'cat: hi')
    assert.equal(noFlag.user?.name, 'cat')

    const cleared = translateEvent(
      ctx({
        event: event('m.room.message', {
          msgtype: 'm.text',
          body: 'hi',
          [PROFILE]: { id: 'meow', displayname: '', avatar_url: '' },
        }),
      }),
    )!
    assert.equal(cleared.user?.name, 'Alice')
    assert.equal(cleared.user?.avatar, undefined)
    assert.equal(cleared.member?.avatar, undefined)

    const nonMxc = translateEvent(
      ctx({
        event: event('m.room.message', {
          msgtype: 'm.text',
          body: 'hi',
          [PROFILE]: { id: 'meow', avatar_url: 'https://example.org/a.png' },
        }),
      }),
    )!
    assert.equal(nonMxc.user?.avatar, 'https://proxy/hs/avatar')
  })

  test('编辑从 m.new_content 读取 profile 并去除 fallback；stable key 未稳定前不解析', () => {
    const draft = translateEvent(
      ctx({
        event: event('m.room.message', {
          msgtype: 'm.text',
          body: '* cat: new',
          'm.relates_to': { rel_type: 'm.replace', event_id: '$old' },
          'm.new_content': {
            msgtype: 'm.text',
            body: 'cat: new',
            [PROFILE]: { id: 'meow', displayname: 'cat', has_fallback: true },
          },
        }),
      }),
    )!
    assert.equal(draft.type, 'message-updated')
    assert.equal(draft.messageId, '$old')
    assert.equal(draft.message?.content, 'new')
    assert.equal(draft.user?.name, 'cat')

    const stable = translateEvent(
      ctx({
        event: event('m.room.message', {
          msgtype: 'm.text',
          body: 'cat: new',
          'm.per_message_profile': { id: 'meow', displayname: 'cat', has_fallback: true },
        }),
      }),
    )!
    assert.equal(stable.message?.content, 'cat: new')
    assert.equal(stable.user?.name, 'Alice')
  })

  test('被引用消息也应用 per-message profile 并去除 fallback', () => {
    const quotedEvent = event(
      'm.room.message',
      {
        msgtype: 'm.text',
        body: 'cat: original',
        [PROFILE]: { id: 'meow', displayname: 'cat', avatar_url: 'mxc://hs/cat', has_fallback: true },
      },
      { event_id: '$q' },
    )
    const quoted = buildQuotedMessage(quotedEvent as any, {
      mediaUrl,
      isBot,
      member: member('@alice:hs', 'Alice'),
    })!
    assert.equal(quoted.content, 'original')
    assert.equal(quoted.user?.name, 'cat')
    assert.equal(quoted.user?.avatar, 'https://proxy/hs/cat')
    assert.equal(quoted.user?.id, '@alice:hs')
  })
})

describe('MSC4391 命令块', () => {
  test('命令块转成 @提及 + 命令 + 已还原参数，并保留引用', () => {
    const draft = translateEvent(
      ctx({
        event: event('m.room.message', {
          [COMMAND_BLOCK]: { command: 'act', arguments: { action: '拍了拍' } },
          'm.mentions': { user_ids: [SELF] },
          'm.relates_to': { 'm.in_reply_to': { event_id: '$m1' } },
        }),
        quoted: { id: '$m1', content: 'x' },
      }),
    )!
    assert.equal(draft.type, 'message')
    assert.equal(draft.message?.content, `<at id="${SELF}"/> act 拍了拍`)
    assert.equal(draft.message?.quote?.id, '$m1')
  })

  test('body 可以省略；@ 了别人且没 @ bot 时不抢命令', () => {
    const draft = translateEvent(
      ctx({
        event: event('m.room.message', { [COMMAND_BLOCK]: { command: 'ping' } }),
      }),
    )!
    assert.equal(draft.message?.content, `<at id="${SELF}"/> ping`)
    const other = translateEvent(
      ctx({
        event: event('m.room.message', {
          [COMMAND_BLOCK]: { command: 'act' },
          'm.mentions': { user_ids: ['@other:hs'] },
        }),
      }),
    )
    assert.equal(other, undefined)
  })
})

describe('成员、状态事件与邀请', () => {
  test('成员加入/离开/邀请映射到 guild-member-*，operatorId 是操作者', () => {
    const join = translateEvent(
      ctx({
        event: event('m.room.member', { membership: 'join', reason: 'hi' }, { state_key: '@bob:hs' }),
        targetMember: member('@bob:hs', 'Bob'),
      }),
    )!
    assert.equal(join.type, 'guild-member-added')
    assert.equal(join.userId, '@bob:hs')
    assert.equal(join.operatorId, '@alice:hs')
    assert.equal(join.content, 'hi')
    assert.equal(join.member?.name, 'Bob')
    assert.equal(join.member?.user.id, '@bob:hs')

    const invite = translateEvent(
      ctx({
        event: event('m.room.member', { membership: 'invite' }, { state_key: '@carol:hs' }),
      }),
    )!
    assert.equal(invite.type, 'guild-member-request')
    const leave = translateEvent(
      ctx({
        event: event('m.room.member', { membership: 'leave' }, { state_key: '@carol:hs' }),
      }),
    )!
    assert.equal(leave.type, 'guild-member-removed')
    const ban = translateEvent(
      ctx({
        event: event('m.room.member', { membership: 'ban' }, { state_key: '@carol:hs' }),
      }),
    )!
    assert.equal(ban.type, 'guild-member-removed')
    const knock = translateEvent(
      ctx({
        event: event('m.room.member', { membership: 'knock' }, { state_key: '@carol:hs' }),
      }),
    )
    assert.equal(knock, undefined)
  })

  test('机器人自己的成员事件交给 guild-added/deleted 处理，不在成员事件里重复派发', () => {
    const own = translateEvent(
      ctx({
        event: event('m.room.member', { membership: 'join' }, { state_key: SELF }),
      }),
    )
    assert.equal(own, undefined)
  })

  test('状态事件映射 guild-updated；DM 房间更新到 DM 群', () => {
    const renamed = translateEvent(
      ctx({
        event: event('m.room.name', { name: 'New Name' }, { state_key: '' }),
        room: room({ name: 'New Name' }),
      }),
    )!
    assert.equal(renamed.type, 'guild-updated')
    assert.equal(renamed.guildId, ROOM)
    assert.equal(renamed.guild?.name, 'New Name')

    const dm = translateEvent(
      ctx({
        event: event('m.room.avatar', { url: 'mxc://hs/a' }, { state_key: '' }),
        room: room({ isDirect: true }),
        isDirect: true,
      }),
    )!
    assert.equal(dm.type, 'guild-updated')
    assert.equal(dm.guildId, DM_GUILD_ID)
    assert.equal(dm.guild?.name, 'DM')

    const spaceChild = translateEvent(
      ctx({
        event: event('m.space.child', { via: ['hs'] }, { state_key: '!child:hs' }),
        room: room({ isSpace: true }),
      }),
    )!
    assert.equal(spaceChild.type, 'guild-updated')
  })

  test('空间房间里的消息/撤回/表情回应不翻译，状态事件仍处理', () => {
    const space = room({ isSpace: true })
    assert.equal(
      translateEvent(ctx({ room: space, event: event('m.room.message', { msgtype: 'm.text', body: 'hi' }) })),
      undefined,
    )
    assert.equal(
      translateEvent(ctx({ room: space, event: event('m.room.redaction', {}, { redacts: '$x' }) })),
      undefined,
    )
    assert.equal(
      translateEvent(
        ctx({
          room: space,
          event: event('m.reaction', { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$x', key: '👍' } }),
        }),
      ),
      undefined,
    )
    assert.equal(
      translateEvent(ctx({ room: space, event: event('m.room.name', { name: 'S' }, { state_key: '' }) }))?.type,
      'guild-updated',
    )
  })

  test('translateInvite 生成 guild-request', () => {
    const inviteEvent = event(
      'm.room.member',
      { membership: 'invite', reason: 'join us', is_direct: true },
      {
        event_id: '',
        state_key: SELF,
      },
    )
    const draft = translateInvite('!inv:hs', inviteEvent as any, SELF, 12345)
    assert.equal(draft.type, 'guild-request')
    assert.equal(draft.guildId, '!inv:hs')
    assert.equal(draft.channelId, '!inv:hs')
    assert.equal(draft.messageId, '!inv:hs')
    assert.equal(draft.userId, '@alice:hs')
    assert.equal(draft.operatorId, '@alice:hs')
    assert.equal(draft.content, 'join us')
    assert.equal(draft.timestamp, 1700000000000)
  })

  test('translateMyMembership 生成 guild-added / guild-deleted', () => {
    const joinEvent = event('m.room.member', { membership: 'join' }, { state_key: SELF })
    const added = translateMyMembership('!r:hs', joinEvent, SELF, 'join', 'invite', 1)!
    assert.equal(added.type, 'guild-added')
    assert.equal(added.guildId, '!r:hs')
    assert.equal(added.userId, '@alice:hs')
    assert.equal(added.messageId, '$ev1')
    assert.equal(translateMyMembership('!r:hs', joinEvent, SELF, 'join', 'join', 1), undefined)

    const leaveEvent = event('m.room.member', { membership: 'leave', reason: 'bye' }, { state_key: SELF })
    const deleted = translateMyMembership('!r:hs', leaveEvent, SELF, 'leave', 'join', 2)!
    assert.equal(deleted.type, 'guild-deleted')
    const banEvent = event('m.room.member', { membership: 'ban' }, { state_key: SELF })
    assert.equal(translateMyMembership('!r:hs', banEvent, SELF, 'ban', 'join', 2)?.type, 'guild-deleted')
    assert.equal(translateMyMembership('!r:hs', leaveEvent, SELF, 'leave', 'invite', 2), undefined)
  })
})

describe('被引用消息解码', () => {
  test('buildQuotedMessage 带发送者显示名；编辑消息取 m.new_content', () => {
    const quotedEvent = event('m.room.message', { msgtype: 'm.text', body: 'original' }, { event_id: '$q' })
    const quoted = buildQuotedMessage(quotedEvent as any, {
      mediaUrl,
      isBot,
      member: member('@alice:hs', 'Alice'),
    })!
    assert.equal(quoted.id, '$q')
    assert.equal(quoted.content, 'original')
    assert.equal(quoted.user?.name, 'Alice')
    assert.equal(quoted.timestamp, 1700000000000)

    const editedEngine = event(
      'm.room.message',
      {
        msgtype: 'm.text',
        body: '* edited',
        'm.new_content': { msgtype: 'm.text', body: 'edited' },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$orig' },
      },
      { event_id: '$edit' },
    )
    assert.equal(buildQuotedMessage(editedEngine as any, { mediaUrl })?.content, 'edited')

    assert.equal(buildQuotedMessage(event('m.room.message', { msgtype: 'm.sticker' }) as any, { mediaUrl }), undefined)
  })

  test('buildFallbackQuote 只保留 id 和可推断的用户', () => {
    assert.deepEqual(buildFallbackQuote('$q'), { id: '$q' })
    assert.deepEqual(buildFallbackQuote('$q', '@bob:hs'), {
      id: '$q',
      user: { id: '@bob:hs', name: '@bob:hs' },
    })
  })
})
