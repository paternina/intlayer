// Usage: npm run build && node scripts/bench.mjs [path-to-module]
import { createI18n } from '../dist/index.js'
const time = (name, n, fn) => {
  for (let i = 0; i < n / 10; i++) fn(i)
  const t = performance.now()
  for (let i = 0; i < n; i++) fn(i)
  const ms = performance.now() - t
  console.log(`${name.padEnd(34)} ${(n / ms * 1000 / 1e6).toFixed(2).padStart(7)} M ops/s`)
}
const small = { hi: 'Hello', user: { greet: 'Hello {name}' }, n: '{c, plural, one {# item} other {# items}}', price: '{p, number, currency}' }
const big = {}
for (let i = 0; i < 50000; i++) big[`section${i % 100}`] = { ...big[`section${i % 100}`], [`k${i}`]: `Message ${i} {name}` }
const locales = {}
for (let l = 0; l < 30; l++) locales[`xx-${String.fromCharCode(65 + l % 26)}${String.fromCharCode(65 + (l / 26 | 0))}`] = small
const a = createI18n({ locale: 'en', messages: { en: small } })
const b = createI18n({ locale: 'en', messages: { en: big } })
const c = createI18n({ locale: 'es-MX', fallbackLocale: ['es', 'en'], messages: { en: small, es: small, 'es-MX': { hi: 'Hola' } } })
const d = createI18n({ locale: 'fr-CA', fallbackLocale: 'en', messages: { en: small, 'fr-ca': { hi: 'Salut' }, ...locales } })
time('plain key', 2e6, () => a.t('hi'))
time('nested key + interpolation', 2e6, () => a.t('user.greet', { name: 'Ana' }))
time('plural', 1e6, (i) => a.t('n', { c: i % 5 }))
time('currency', 5e5, (i) => a.t('price', { p: i }))
time('large dict (50k keys)', 1e6, (i) => b.t(`section${i % 100}.k${(i % 500) * 100 + i % 100}`, { name: 'x' }))
time('fallback chain (es-MX -> es)', 1e6, () => c.t('user.greet', { name: 'Ana' }))
time('many locales, fallback to en', 1e6, () => d.t('user.greet', { name: 'Ana' }))
time('missing key', 1e6, () => a.t('nope'))
time('has()', 2e6, () => c.has('user.greet'))
const m = process.memoryUsage().heapUsed
console.log(`heap after: ${(m / 1048576).toFixed(1)} MB`)
