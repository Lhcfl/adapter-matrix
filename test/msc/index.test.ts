import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { COMMAND_BLOCK } from '../../src/internal/commands.ts'
import { defineMSC } from '../../src/msc/index.ts'
import { msc4144 } from '../../src/msc/msc4144.ts'
import { msc4274 } from '../../src/msc/msc4274.ts'
import { msc4391 } from '../../src/msc/msc4391.ts'

describe('defineMSC', () => {
  test('stable=true 时 prefix 选择 stable key', () => {
    const result = defineMSC({
      id: 'MSC1234',
      description: 'example',
      stable: true,
      prefixs: {
        example: { stable: 'm.example', unstable: 'org.matrix.msc1234.example' },
      },
    })
    assert.equal(result.prefix.example, 'm.example')
  })

  test('stable=false 时 prefix 选择 unstable key，并支持多组前缀', () => {
    const result = defineMSC({
      id: 'MSC1234',
      description: 'example',
      stable: false,
      prefixs: {
        first: { stable: 'm.first', unstable: 'org.matrix.msc1234.first' },
        second: { stable: 'm.second', unstable: 'org.matrix.msc1234.second' },
      },
    })
    assert.equal(result.prefix.first, 'org.matrix.msc1234.first')
    assert.equal(result.prefix.second, 'org.matrix.msc1234.second')
    assert.equal((result.prefix as Record<string, string | undefined>).unknown, undefined)
  })

  test('保留 parser / generator 等附加定义', () => {
    const parser = (raw: Record<string, any>) => ({ value: raw.value })
    const generator = (value: { value: string }) => ({ normalized: value.value })
    const result = defineMSC({
      id: 'MSC1234',
      description: 'example',
      stable: false,
      prefixs: {
        example: { stable: 'm.example', unstable: 'org.matrix.msc1234.example' },
      },
      parser,
      generator,
    })
    assert.equal(result.id, 'MSC1234')
    assert.equal(result.description, 'example')
    assert.equal(result.parser, parser)
    assert.equal(result.generator, generator)
    assert.deepEqual(result.parser?.({ value: 'a' }), { value: 'a' })
    assert.deepEqual(result.generator?.({ value: 'a' }), { normalized: 'a' })
  })
})

describe('MSC4391 定义', () => {
  test('stable=false 时使用 unstable key', () => {
    assert.equal(msc4391.id, 'MSC4391')
    assert.equal(msc4391.prefix.command_description, 'org.matrix.msc4391.command_description')
    assert.equal(msc4391.prefix.command, COMMAND_BLOCK)
    assert.equal(msc4391.prefix.command, 'org.matrix.msc4391.command')
  })

  test('parser / generator', () => {
    const block = { command: 'ban' }
    assert.deepEqual(msc4391.parser({ [COMMAND_BLOCK]: block }), block)
    assert.equal(msc4391.parser({ 'm.bot.command': block }), undefined)
    assert.equal(msc4391.generator(block as any), block)
  })
})

describe('msc4144', () => {
  test('未稳定，prefix 选择 com.beeper.per_message_profile', () => {
    assert.equal(msc4144.id, 'MSC4144')
    assert.equal(msc4144.stable, false)
    assert.equal(msc4144.prefix.profile, 'com.beeper.per_message_profile')
    assert.equal(msc4144.prefixs.profile.stable, 'm.per_message_profile')
  })

  test('未稳定前只读取 unstable 字段并归一化校验', () => {
    const profile = { id: 'meow', displayname: 'cat', avatar_url: 'mxc://hs/a', has_fallback: true }
    assert.deepEqual(msc4144.parser({ [msc4144.prefix.profile]: profile }), profile)
    assert.deepEqual(msc4144.readPerMessageProfile({ [msc4144.prefix.profile]: profile }), profile)
    assert.equal(msc4144.readPerMessageProfile({ 'm.per_message_profile': profile }), undefined)
    assert.equal(msc4144.readPerMessageProfile({ [msc4144.prefix.profile]: { displayname: 'cat' } }), undefined)
    assert.equal(msc4144.readPerMessageProfile({ [msc4144.prefix.profile]: { id: '' } }), undefined)
  })

  test('字段限制：255 字节、无 NUL、合法 Unicode scalar；非 mxc 头像忽略', () => {
    assert.equal(msc4144.isValidProfileString('a'.repeat(255)), true)
    assert.equal(msc4144.isValidProfileString('a'.repeat(256)), false)
    assert.equal(msc4144.isValidProfileString('é'.repeat(127)), true)
    assert.equal(msc4144.isValidProfileString('é'.repeat(128)), false)
    assert.equal(msc4144.isValidProfileString('a\0b'), false)
    assert.equal(msc4144.isValidProfileString('\ud800'), false)
    assert.deepEqual(
      msc4144.normalizePerMessageProfile({ id: 'meow', displayname: 'cat', avatar_url: 'https://example.org/a.png' }),
      { id: 'meow', displayname: 'cat' },
    )
    assert.deepEqual(msc4144.normalizePerMessageProfile({ id: 'meow', avatar_url: '' }), { id: 'meow', avatar_url: '' })
  })
})

describe('msc4274', () => {
  test('gallery 未稳定，prefix 选择 unstable 的 dm.filament.gallery', () => {
    assert.equal(msc4274.id, 'MSC4274')
    assert.equal(msc4274.stable, false)
    assert.equal(msc4274.prefix.gallery, 'dm.filament.gallery')
    assert.equal(msc4274.prefixs.gallery.stable, 'm.gallery')
  })
})
