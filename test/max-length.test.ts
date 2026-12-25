import { describe, expect, it } from 'vitest'
import { createI18n } from '../src'

describe('maxMessageLength', () => {
  const long = 'x'.repeat(70000) + ' {name}'
  const make = (extra = {}) => createI18n({ locale: 'en', messages: { en: { l: long, s: 'Hi {name}' } }, ...extra })

  it('returns messages over the default 65536 limit as literal text', () => {
    expect(make().t('l', { name: 'Ana' })).toBe(long)
  })

  it('still parses messages under the limit', () => {
    expect(make().t('s', { name: 'Ana' })).toBe('Hi Ana')
  })

  it('lets the option raise the limit', () => {
    expect(make({ maxMessageLength: 100000 }).t('l', { name: 'Ana' })).toBe('x'.repeat(70000) + ' Ana')
  })

  it('lets the option lower the limit', () => {
    expect(make({ maxMessageLength: 5 }).t('s', { name: 'Ana' })).toBe('Hi {name}')
  })
})
