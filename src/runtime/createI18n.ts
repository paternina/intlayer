import { compileMessage } from '../core/compile'
import type { FormatContext } from '../core/compile'
import { formatDuration } from '../core/duration'
import { hasOwn, resolve } from '../core/resolve'
import { isRTL } from '../utils/rtl'
import type { DurationInput, DurationOptions, I18nInstance, I18nOptions, LoaderMap, Messages, PartialMessagesFromKeys } from '../types'
import { LRUCache } from '../utils/lru'
import { buildIntlCacheKey } from '../utils/intl'

const DEFAULT_MESSAGE_LENGTH = 65536
const localeKey = /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i
const normalizeLocaleName = (locale: string) => locale.trim().replace(/_/g, '-').toLowerCase()

/** Returns a new catalog with `source` merged into `target`; nested catalogs merge recursively, other values are replaced. */
function deepMerge(target: Messages, source: Messages): Messages {
  const result: Messages = { ...target }
  for (const key of Object.keys(source)) {
    if (unsafeKeys.has(key)) continue
    const sourceValue = source[key]
    const targetValue = result[key]
    if (sourceValue && typeof sourceValue === 'object' && !Array.isArray(sourceValue) && targetValue && typeof targetValue === 'object' && !Array.isArray(targetValue)) {
      result[key] = deepMerge(targetValue as Messages, sourceValue as Messages)
    } else {
      result[key] = sourceValue as string | Messages
    }
  }
  return result
}

/** Keys skipped by `deepMerge` to avoid prototype pollution. */
const unsafeKeys = new Set(['__proto__', 'constructor', 'prototype'])

/** Dedupes the fallback list, drops the primary locale, and appends the primary's base language when absent. */
function normalizeFallback(raw: string | string[], primary: string): string[] {
  const items = Array.isArray(raw) ? [...raw] : [raw]
  const primaryLower = normalizeLocaleName(primary)
  const base = primary.split(/[-_]/)[0] ?? primary
  const baseLower = normalizeLocaleName(base)
  const result: string[] = []
  const seen = new Set<string>()

  for (const loc of items) {
    const lower = normalizeLocaleName(loc)
    if (lower === primaryLower) continue
    if (seen.has(lower)) continue
    seen.add(lower)
    result.push(loc)
  }

  if (baseLower !== primaryLower && !seen.has(baseLower)) {
    result.push(base)
  }

  return result.length > 0 ? result : [primary]
}

/** Throws a descriptive error unless `locale` is a non-empty, well-formed BCP 47 tag. */
function assertValidLocale(locale: unknown): asserts locale is string {
  if (typeof locale !== 'string' || !locale.trim()) {
    throw new TypeError('[intlayer] "locale" must be a non-empty string such as "en" or "es-MX".')
  }

  try {
    Intl.getCanonicalLocales(locale.trim().replace(/_/g, '-'))
  } catch {
    throw new RangeError(`[intlayer] Invalid locale "${locale}". Use a BCP 47 tag such as "en" or "es-MX".`)
  }
}

/**
 * Creates a translation instance with its own locale state, message store and `Intl` formatter caches.
 *
 * @typeParam T - Optional union of message keys for typed `t()` / `has()` and typed catalogs.
 * @param options - Locale, messages, loaders and formatting configuration.
 * @returns A configured {@link I18nInstance}.
 * @throws {TypeError} If `options.locale` is missing or not a non-empty string.
 * @throws {RangeError} If `options.locale` is not a valid BCP 47 tag.
 *
 * @example
 * const i18n = createI18n({
 *   locale: 'en',
 *   messages: { en: { hello: 'Hello {name}' } }
 * })
 * i18n.t('hello', { name: 'Ana' }) // "Hello Ana"
 */
export function createI18n<T extends string = string>(options: I18nOptions<T>): I18nInstance<T> {
  assertValidLocale(options?.locale)
  const locale = options.locale
  const fallbackLocaleRaw = options.fallbackLocale ?? locale
  const fallbackLocale = normalizeFallback(fallbackLocaleRaw, locale)
  const warnOnMissingKey = options.warnOnMissingKey ?? false
  const onMissingKey = options.onMissingKey
  const loaderTimeout = options.loaderTimeout ?? 0
  const maxMessageLength = options.maxMessageLength ?? DEFAULT_MESSAGE_LENGTH
  const defaultTimeZone = options.timeZone
  const loaders: LoaderMap = options.loaders ?? {}
  const loaded = new Map<string, Messages>()
  const pending = new Map<string, Promise<boolean>>()
  const listeners = new Set<(locale: string) => void>()
  const explicitLocaleMap = options.localeMap
  let currentLocale = locale
  let destroyed = false
  let localeRequest = 0

  const knownLocales = new Set<string>([
    normalizeLocaleName(locale),
    ...fallbackLocale.map(normalizeLocaleName),
    ...Object.keys(loaders).map(normalizeLocaleName)
  ])

  const numberFormatCache = new LRUCache<string, Intl.NumberFormat>(1000)
  const dateTimeFormatCache = new LRUCache<string, Intl.DateTimeFormat>(1000)
  const relativeTimeFormatCache = new LRUCache<string, Intl.RelativeTimeFormat>(1000)
  const listFormatCache = new LRUCache<string, Intl.ListFormat>(1000)
  const collatorCache = new LRUCache<string, Intl.Collator>(1000)
  const pluralRulesCache = new LRUCache<string, Intl.PluralRules>(1000)

  const durationFormatCache = new LRUCache<string, { format: (value: Record<string, number>) => string }>(1000)

  const formatContext: FormatContext = {
    pluralRules: pluralRulesCache,
    numberFormat: numberFormatCache,
    dateTimeFormat: dateTimeFormatCache,
    listFormat: listFormatCache,
    durationFormat: durationFormatCache,
    ...(options.formats ? { formats: options.formats } : {}),
    ...(options.defaultCurrency ? { defaultCurrency: options.defaultCurrency } : {}),
    ...(options.timeZone ? { timeZone: options.timeZone } : {})
  }

  function isKnownLocale(name: string): boolean {
    const normalized = normalizeLocaleName(name)

    if (knownLocales.has(normalized)) {
      return true
    }

    for (const key of loaded.keys()) {
      if (normalizeLocaleName(key) === normalized) {
        return true
      }
    }

    return false
  }

  function isLocaleMap(value: unknown): value is Record<string, Messages> {
    if (explicitLocaleMap !== undefined) {
      return explicitLocaleMap && typeof value === 'object' && value !== null && !Array.isArray(value)
    }

    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const keys = Object.keys(value)

      return (
        keys.length > 0 &&
        keys.every((key) => localeKey.test(key)) &&
        keys.every((key) => {
          const item = (value as Record<string, unknown>)[key]
          return typeof item === 'object' && item !== null && !Array.isArray(item)
        }) &&
        keys.some(isKnownLocale)
      )
    }

    return false
  }

  const initialMessages = options.messages ?? {}
  const isInitialLocaleMap = isLocaleMap(initialMessages)
  const initialLocaleMap = isInitialLocaleMap ? initialMessages : undefined

  if (isInitialLocaleMap) {
    for (const [name, messages] of Object.entries(initialMessages)) {
      if (typeof messages === 'object' && messages !== null) {
        loaded.set(name, messages as Messages)
      }
    }
  } else if (typeof initialMessages === 'object' && initialMessages !== null) {
    loaded.set(locale, initialMessages as Messages)
  }

  function findLocaleKey(targetLocale: string): string | undefined {
    const exact = loaded.get(targetLocale)
    if (exact) {
      return targetLocale
    }

    const normalized = normalizeLocaleName(targetLocale)
    for (const key of loaded.keys()) {
      if (normalizeLocaleName(key) === normalized) {
        return key
      }
    }

    return undefined
  }

  function findInitialLocaleKey(targetLocale: string): string | undefined {
    if (!initialLocaleMap) {
      return undefined
    }

    if (hasOwn(initialLocaleMap, targetLocale) && initialLocaleMap[targetLocale]) {
      return targetLocale
    }

    const normalized = normalizeLocaleName(targetLocale)
    for (const key of Object.keys(initialLocaleMap)) {
      if (normalizeLocaleName(key) === normalized) {
        return key
      }
    }

    return undefined
  }

  function getMessagesFor(targetLocale: string): Messages | undefined {
    const loadedKey = findLocaleKey(targetLocale)
    if (loadedKey) {
      return loaded.get(loadedKey)
    }

    const initialKey = findInitialLocaleKey(targetLocale)
    if (initialKey && initialLocaleMap) {
      return initialLocaleMap[initialKey] as Messages
    }

    return undefined
  }

  // Lookup order: active locale, then its base language (unless the fallback list already orders it), then the fallbacks.
  function buildChain(active: string): string[] {
    const base = active.split(/[-_]/)[0] ?? active
    const baseKey = normalizeLocaleName(base)
    const needsBase =
      baseKey !== normalizeLocaleName(active) && !fallbackLocale.some((item) => normalizeLocaleName(item) === baseKey)

    return needsBase ? [active, base, ...fallbackLocale] : [active, ...fallbackLocale]
  }

  let chain = buildChain(currentLocale)

  function resolveTextWithLocale(key: string, localeToUse: string): { text?: string; locale: string } {
    const messages = getMessagesFor(localeToUse)
    const result = resolve(key, messages)

    if (typeof result === 'string') {
      return { text: result, locale: localeToUse }
    }

    return { text: undefined, locale: localeToUse }
  }

  async function loadLocale(localeToLoad: string): Promise<boolean> {
    if (getMessagesFor(localeToLoad)) {
      return true
    }

    const pendingLoad = pending.get(localeToLoad)
    if (pendingLoad) {
      await pendingLoad
      return getMessagesFor(localeToLoad) !== undefined
    }

    const loader = hasOwn(loaders, localeToLoad) ? loaders[localeToLoad] : undefined
    if (!loader) {
      return false
    }

    const promise = (async () => {
      const loaderPromise = Promise.resolve(loader())

      try {
        const messages = loaderTimeout > 0
          ? await Promise.race([
              loaderPromise,
              new Promise<never>((_, reject) => {
                setTimeout(() => {
                  reject(new Error(`[intlayer] Loader timeout for locale "${localeToLoad}" after ${loaderTimeout}ms`))
                }, loaderTimeout)
              })
            ])
          : await loaderPromise

        if (typeof messages === 'object' && messages !== null) {
          loaded.set(localeToLoad, messages)
          return true
        }

        return false
      } catch (error) {
        console.warn(`[intlayer] Failed to load locale "${localeToLoad}":`, error)
        return false
      }
    })().finally(() => {
      pending.delete(localeToLoad)
    })

    pending.set(localeToLoad, promise)
    return promise
  }

  async function loadLocales(locales: readonly string[]): Promise<boolean[]> {
    return Promise.all(locales.map((localeToLoad) => loadLocale(localeToLoad)))
  }

  function notify() {
    if (destroyed) {
      return
    }

    for (const listener of Array.from(listeners)) {
      try {
        listener(currentLocale)
      } catch (error) {
        console.error('[intlayer] A subscriber threw an error:', error)
      }
    }
  }

  function translate(key: T, valuesOrDefault?: Record<string, unknown> | string, defaultValue?: string): string {
    let values: Record<string, unknown> = {}

    if (typeof valuesOrDefault === 'string') {
      defaultValue = valuesOrDefault
    } else {
      values = valuesOrDefault ?? {}
    }

    let source: string | undefined
    let sourceLocale = currentLocale

    for (const locale of chain) {
      const result = resolveTextWithLocale(key, locale)
      if (typeof result.text === 'string') {
        source = result.text
        sourceLocale = result.locale
        break
      }
    }

    if (!source) {
      const missingValue = onMissingKey
        ? onMissingKey(String(key), currentLocale)
        : warnOnMissingKey
          ? (console.warn(`[intlayer] Missing translation key: "${key}" for locale "${currentLocale}"`), undefined)
          : undefined

      if (defaultValue === undefined) {
        return missingValue ?? key
      }

      source = defaultValue
    }

    // Oversized messages stay literal: parsing them would cost time and fill the AST cache.
    return source.length > maxMessageLength ? source : compileMessage(source)(values, sourceLocale, formatContext)
  }

  function hasTranslation(key: T): boolean {
    for (const locale of chain) {
      const messages = getMessagesFor(locale)
      const result = resolve(key, messages)
      if (typeof result === 'string') {
        return true
      }
    }
    return false
  }

  async function setLocale(newLocale: string): Promise<void> {
    assertValidLocale(newLocale)
    const request = ++localeRequest

    if (hasOwn(loaders, newLocale) && !getMessagesFor(newLocale)) {
      const loadedLocale = await loadLocale(newLocale)
      if (!loadedLocale) {
        return
      }
    }

    // A newer setLocale call supersedes this one, whatever order loaders resolve in.
    if (request !== localeRequest || newLocale === currentLocale) {
      return
    }

    currentLocale = newLocale
    chain = buildChain(newLocale)
    notify()
  }

  function getLocale() {
    return currentLocale
  }

  function getFallbackLocale() {
    return [...fallbackLocale]
  }

  function subscribe(listener: (locale: string) => void) {
    listeners.add(listener)

    return () => {
      listeners.delete(listener)
    }
  }

  function destroy() {
    listeners.clear()
    pending.clear()
    numberFormatCache.clear()
    dateTimeFormatCache.clear()
    relativeTimeFormatCache.clear()
    listFormatCache.clear()
    collatorCache.clear()
    pluralRulesCache.clear()
    durationFormatCache.clear()
    destroyed = true
  }

  function getDirection() {
    return isRTL(getLocale()) ? 'rtl' : 'ltr'
  }

  function formatNumber(value: number, options?: Intl.NumberFormatOptions, localeOverride?: string) {
    const locale = localeOverride ?? currentLocale
    const key = buildIntlCacheKey(locale, options)
    let formatter = numberFormatCache.get(key)
    if (!formatter) {
      formatter = new Intl.NumberFormat(locale, options)
      numberFormatCache.set(key, formatter)
    }
    return formatter.format(value)
  }

  function formatDate(value: Date | number | string, options?: Intl.DateTimeFormatOptions, localeOverride?: string) {
    const locale = localeOverride ?? currentLocale
    const effectiveOptions = defaultTimeZone && options?.timeZone === undefined
      ? { ...options, timeZone: defaultTimeZone }
      : options
    const key = buildIntlCacheKey(locale, effectiveOptions)
    let formatter = dateTimeFormatCache.get(key)
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(locale, effectiveOptions)
      dateTimeFormatCache.set(key, formatter)
    }
    const date = typeof value === 'string' ? new Date(value) : value
    return formatter.format(date)
  }

  function formatRelativeTime(
    value: number,
    unit: Intl.RelativeTimeFormatUnit,
    options?: Intl.RelativeTimeFormatOptions,
    localeOverride?: string
  ) {
    const locale = localeOverride ?? currentLocale
    const key = buildIntlCacheKey(locale, options)
    let formatter = relativeTimeFormatCache.get(key)
    if (!formatter) {
      formatter = new Intl.RelativeTimeFormat(locale, options)
      relativeTimeFormatCache.set(key, formatter)
    }
    return formatter.format(value, unit)
  }

  function formatList(value: readonly string[], options?: Intl.ListFormatOptions, localeOverride?: string) {
    const locale = localeOverride ?? currentLocale
    const key = buildIntlCacheKey(locale, options)
    let formatter = listFormatCache.get(key)
    if (!formatter) {
      formatter = new Intl.ListFormat(locale, options)
      listFormatCache.set(key, formatter)
    }
    return formatter.format(value)
  }

  function formatDurationValue(value: DurationInput, options?: DurationOptions, localeOverride?: string) {
    const locale = localeOverride ?? currentLocale

    return formatDuration(value, locale, options?.style ?? 'digital', {
      duration: durationFormatCache,
      number: numberFormatCache,
      list: listFormatCache
    })
  }

  function compareValues(a: string, b: string, options?: Intl.CollatorOptions, localeOverride?: string) {
    const locale = localeOverride ?? currentLocale
    const key = buildIntlCacheKey(locale, options)
    let formatter = collatorCache.get(key)
    if (!formatter) {
      formatter = new Intl.Collator(locale, options)
      collatorCache.set(key, formatter)
    }
    return formatter.compare(a, b)
  }

  function mergeMessages(messages: PartialMessagesFromKeys<T> | Record<string, PartialMessagesFromKeys<T>>) {
    if (isLocaleMap(messages)) {
      for (const [name, msgs] of Object.entries(messages)) {
        if (typeof msgs === 'object' && msgs !== null) {
          const existing = loaded.get(name) ?? {}
          loaded.set(name, deepMerge(existing, msgs as Messages))
        }
      }
    } else if (typeof messages === 'object' && messages !== null) {
      const existing = loaded.get(currentLocale) ?? {}
      loaded.set(currentLocale, deepMerge(existing, messages as Messages))
    }
    notify()
  }

  function getLoadedLocales() {
    return Array.from(loaded.keys())
  }

  function getMessages(targetLocale?: string) {
    return getMessagesFor(targetLocale ?? currentLocale)
  }

  return {
    t: translate,
    setLocale,
    getLocale,
    getFallbackLocale,
    getDirection,
    subscribe,
    destroy,
    number: formatNumber,
    date: formatDate,
    relativeTime: formatRelativeTime,
    list: formatList,
    duration: formatDurationValue,
    compare: compareValues,
    mergeMessages,
    has: hasTranslation,
    loadLocale,
    loadLocales,
    getLoadedLocales,
    getMessages
  }
}
