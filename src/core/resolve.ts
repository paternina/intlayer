import { LRUCache } from '../utils/lru'

const pathCache = new LRUCache<string, string[]>(10000)
const hasOwn: (obj: object, key: string) => boolean =
  (Object as { hasOwn?: (o: object, k: string) => boolean }).hasOwn ?? ((obj, key) => Object.prototype.hasOwnProperty.call(obj, key))
/**
 * Reads `obj[key]` but never returns anything inherited from `Object.prototype` (`constructor`, `__proto__`, `toString`...).
 * Getters on a caller's own class prototypes still work.
 */
export function safeGet(obj: any, key: string): unknown {
  return key in Object.prototype && !hasOwn(obj, key) ? undefined : obj[key]
}
/** Own-property check for plain maps keyed by user-controlled names (locale names, loaders). */
export { hasOwn }
/**
 * Reads a nested value by path, supporting dots and array indexes (`"users[0].name"`).
 * Only own properties of objects are followed, so paths cannot reach inherited members such as `constructor.name`.
 *
 * @param path - Dotted/bracket path. An empty path returns `obj`.
 * @param obj - Object to read from.
 * @returns The value, or `undefined` if any segment is missing.
 */
export function resolve(path: string, obj: unknown): unknown {
  if (!path) {
    return obj
  }
  let parts = pathCache.get(path)
  if (!parts) {
    parts = path.split(/\.|\[|\]|'|"/).filter(Boolean)
    pathCache.set(path, parts)
  }
  let current = obj
  for (const part of parts) {
    if (typeof current !== 'object' || current === null || !hasOwn(current, part)) {
      return undefined
    }
    current = (current as Record<string, unknown>)[part]
  }
  return current == null ? undefined : current
}