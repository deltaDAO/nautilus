/**
 * The JSON Canonicalization Scheme (RFC 8785, JCS): one JSON text per JSON value, so two
 * parties that hash the same value get the same bytes whatever key order or number form
 * each one wrote. Kept out of the package's exports.
 *
 * - Object members are sorted by their names' UTF-16 code units, recursively. Array order is
 *   kept.
 * - Numbers are written as ECMAScript writes them (`JSON.stringify`), which is what RFC 8785
 *   §3.2.2.3 specifies: `4.50` becomes `4.5`, `1E30` becomes `1e+30`. `NaN` and the
 *   infinities are refused.
 * - Strings are written as `JSON.stringify` writes them (RFC 8785 §3.2.2.2). A lone
 *   surrogate is refused, because I-JSON (RFC 7493) forbids it.
 * - No whitespace.
 *
 * Values JSON cannot hold are handled as `JSON.stringify` handles them: a member whose value
 * is `undefined`, a function or a symbol is left out, and such an array entry is `null`.
 * `toJSON()` is honoured. A `bigint` is refused.
 */

/** A string with a UTF-16 surrogate that has no partner. */
const LONE_SURROGATE = /\p{Surrogate}/u

/** `value` as RFC 8785 canonical JSON text. Throws a `TypeError` for what JCS cannot write. */
export function canonicalJson(value: unknown): string {
  const text = serialize(value)
  if (text === undefined) throw new TypeError('JCS: the value has no JSON form')
  return text
}

function serialize(value: unknown): string | undefined {
  if (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { toJSON?: unknown }).toJSON === 'function'
  )
    return serialize((value as { toJSON(): unknown }).toJSON())
  switch (typeof value) {
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined
    case 'bigint':
      throw new TypeError('JCS: a bigint has no JSON number form')
    case 'number':
      if (!Number.isFinite(value))
        throw new TypeError(`JCS: ${value} is not a JSON number`)
      return JSON.stringify(value)
    case 'string':
      if (LONE_SURROGATE.test(value))
        throw new TypeError('JCS: a string holds a lone surrogate')
      return JSON.stringify(value)
    case 'boolean':
      return value ? 'true' : 'false'
  }
  if (value === null) return 'null'
  if (Array.isArray(value))
    return `[${value.map((entry) => serialize(entry) ?? 'null').join(',')}]`
  const record = value as Record<string, unknown>
  // Array.prototype.sort without a comparator compares UTF-16 code units, as RFC 8785 §3.2.3
  // asks.
  const members: string[] = []
  for (const name of Object.keys(record).sort()) {
    const member = serialize(record[name])
    if (member === undefined) continue
    members.push(`${serialize(name)}:${member}`)
  }
  return `{${members.join(',')}}`
}
