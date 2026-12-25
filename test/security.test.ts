import { describe, expect, it } from 'vitest'
import { createI18n } from '../src'

describe('security: inherited properties and hostile input', () => {
  const i18n = createI18n({ locale: 'en', messages: { en: { a: 'A {constructor}{__proto__}{toString}|{constructor, select, other {fallback}}', s: { x: 'y' }, 'u': "n" } } })

  it('does not resolve inherited keys', () => {
    for (const key of ['constructor.name', '__proto__.constructor.name', 'toString.name', 'a.length', 's.x.length']) {
      expect(i18n.t(key)).toBe(key)
      expect(i18n.has(key as never)).toBe(false)
    }
  })

  it('does not interpolate inherited members of values', () => {
    expect(i18n.t('a')).toBe('A |fallback')
  })

  it('still reads getters from class-instance values', () => {
    class P { get name() { return 'Ana' } }
    expect(createI18n({ locale: 'en', messages: { en: { h: 'Hi {name}' } } }).t('h', new P() as never)).toBe('Hi Ana')
  })

  it('ignores prototype-named locales for loaders and locale maps', async () => {
    const x = createI18n({ locale: 'en', messages: { en: { k: 'v' } } })
    await x.setLocale('valueOf')
    expect(x.getLoadedLocales()).toEqual(['en'])
    expect(x.getMessages('toString')).toBeUndefined()
  })

  it('does not overflow the stack on deeply nested messages', () => {
    const deep = '{a, select, other {'.repeat(20000) + 'x' + '}}'.repeat(20000)
    expect(() => createI18n({ locale: 'en', messages: { en: { d: deep } } }).t('d')).not.toThrow()
  })

  it('does not pollute Object.prototype through mergeMessages', () => {
    i18n.mergeMessages(JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}}}'))
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})
