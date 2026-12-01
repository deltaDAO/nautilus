/**
 * Shapes of text that both redactions read the same way: that of log text and errors
 * (`src/node/messages.ts`) and the `sensitive` debug tier (`credentials.ts`). Kept out of
 * the package's exports.
 */

/**
 * A wallet-api2 access key (`pxk_…`) or access token (`pxt_…`), including one embedded in an
 * identifier. Their formats are fixed (`docs/access-keys/api-contract.md`), so the pattern
 * catches every key and token nautilus handles, whatever object or text it ends up in.
 */
export const ACCESS_SECRET = /px[kt]_[A-Za-z0-9_-]{8,}/g

/**
 * A run of base64url words joined by dots (`a.b.c`), whole: where `redactJwts` looks for
 * JWTs. It starts only where no such character stands before it, so each run is read once
 * and hostile text costs linear time; a rule for the JWT itself without a word boundary in
 * front would rescan the run from each `eyJ`.
 */
export const DOTTED_RUN = /(?<![\w.-])[\w-]*\.[\w.-]*/g
/** Mask the JWTs in a dotted run whose header the caller recognises. */
export function redactJwts(
  run: string,
  headerStart: (word: string, payload: string) => number
): string {
  const parts = run.split('.')
  const kept: string[] = []
  let index = 0
  while (index < parts.length) {
    const start =
      index + 2 < parts.length
        ? headerStart(parts[index], parts[index + 1])
        : -1
    if (start < 0) {
      kept.push(parts[index])
      index += 1
    } else {
      kept.push(`${parts[index].slice(0, start)}<redacted>`)
      index += 3
    }
  }
  return kept.join('.')
}

/**
 * Invisible characters: C0 controls but the whitespace ones, DEL, C1 controls, the soft
 * hyphen, zero-width characters, word joiners, the BOM, and the bidi marks, overrides and
 * isolates. A reader does not see them, so a URL or a token they split reads as one.
 */
export const INVISIBLE_CHARACTERS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
  /[\u0000-\u0008\u000e-\u001f\u007f-\u009f­​-‏‪-‮⁠-⁤⁦-⁩﻿]+/g

/**
 * A URL without a scheme whose host is an IPv4 address, `localhost` or a bracketed IPv6
 * address, with a path, a query or a fragment after it: `127.0.0.1:8545/v3/<key>`,
 * `localhost:8545/<key>`, `[::1]:8545/<key>`, as an error quotes a local RPC endpoint.
 * Group 1 is the host and port. Not after a letter, digit, `_`, `.`, `:`, `/`, `@`, `[`
 * or `-`, so it is never part of a URL with a scheme, a longer host name or a version
 * number; any other `host:port/path` without a scheme (`a:b/c`) is read as prose. Ends as
 * a URL with a scheme does (`URL_PATTERN`, `messages.ts`); the host is bounded, so the scan
 * is linear.
 */
export const SCHEMELESS_URL =
  /(?<![\w.:/@[-])((?:\d{1,3}(?:\.\d{1,3}){3}|localhost|\[[0-9a-f:.]{2,45}\])(?::\d{1,5})?)(?=[/?#\\])(?:[^\s"'<>\\]|﻿|\\+(?!["'\s<>\\]))*/gi

/**
 * A URL's scheme and user info where a quote or `<`/`>` stands in the user info
 * (`https://user:12345'secret@host`, also escaped, `\"`, or as a JSON escape the redaction
 * does not decode, `'`, `\\u0022`, `<`): the URL patterns end at it, or read the
 * backslash as the end of the authority, so they would read the user info before it as the
 * host and port, and leave the rest of it after the URL. Also percent-encoded, as
 * `encodeURIComponent` leaves a `'` in a URL it encodes for a query
 * (`https%3A%2F%2Fuser%3A12345'secret%40host`); there the user info ends at `%2F` or `%40`.
 * Group 1 is the scheme and its `//`. No whitespace, `/`, `?`, `#` or backslash but before
 * a quote, so prose with a URL in quotes and an address after it is not read as one. Each
 * part ends at the next one's first character, so the scan is linear.
 */
export const QUOTED_USER_INFO =
  /([a-z][a-z0-9+.-]{0,31}(?::(?:\\*\/){2}|%3a%2f%2f))(?:(?<=\/)[^\s"'<>\\/?#@]*(?:(?:\\*["'<>]|\\+u00(?:2[27]|3[ce]))[^\s"'<>\\/?#@]*)+@|(?<=%2f)(?:[^\s"'<>\\/?#@%]|%(?!2f|40))*(?:(?:\\*["'<>]|\\+u00(?:2[27]|3[ce]))(?:[^\s"'<>\\/?#@%]|%(?!2f|40))*)+%40)/gi

/**
 * A URL's scheme and authority read on past a quote or a comma, as `QUOTED_USER_INFO`
 * reads user info: a cut in `https://user:12345'secret…` leaves no `@`, so a URL pattern
 * ends at the quote and the user info before it would read as the host and port. A text
 * cut inside one drops it whole. One class after the scheme, so the scan is linear.
 */
export const URL_AUTHORITY = /[a-z][a-z0-9+.-]{0,31}:(?:\\*\/){2}[^\s/?#@]*/gi

/** `text` without the URL whose authority (`URL_AUTHORITY`) runs up to its end. */
export function beforeOpenAuthority(text: string): string {
  for (const match of text.matchAll(URL_AUTHORITY))
    if (match.index + match[0].length === text.length)
      return text.slice(0, match.index)
  return text
}

/** What ends a sentence after a URL, and is not part of it. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]/

/**
 * The punctuation at the end of `url` that ended the sentence it stood in. A loop from the
 * end, not a regular expression anchored at `$`, which would rescan a run of punctuation
 * inside the URL from each of its characters.
 */
export function trailingPunctuation(url: string): string {
  let start = url.length
  while (start > 0 && TRAILING_PUNCTUATION.test(url[start - 1])) start--
  return url.slice(start)
}

/**
 * How many levels of escaping `undoEscapes` undoes. Escaping deeper than that is still
 * read, flattened (`flattenEscapes`, `withEscapesUndone`).
 */
export const MAX_UNESCAPE_LEVELS = 8

/**
 * One level of escaping: in JSON (or a JS or Python literal) `\"`, `\'`, `\\`, `\/`, and
 * `\u00XX` for a printable ASCII character (`\u0022`, as an HTML-safe serialiser writes a
 * quote); percent-encoding of a printable ASCII character (`%3D`, `%22`, `%2F`). Matched
 * from left to right in one pass, so `\\u0022` is a backslash and `u0022` at this level.
 * Never a control character: `\n` stays two characters, and `%0A` three.
 */
const ESCAPE =
  /\\(?:(["'\\/])|u00([2-6][0-9a-fA-F]|7[0-9a-eA-E]))|%([2-6][0-9a-fA-F]|7[0-9a-eA-E])/g

/** Whether `text` still holds an escape `ESCAPE` undoes. */
const HAS_ESCAPE =
  /\\(?:["'\\/]|u00(?:[2-6][0-9a-fA-F]|7[0-9a-eA-E]))|%(?:[2-6][0-9a-fA-F]|7[0-9a-eA-E])/

/** A printable ASCII character by its hex code. */
function fromHex(code: string): string {
  return String.fromCharCode(Number.parseInt(code, 16))
}

/**
 * What undoing an escape may make and still end no value: a backslash or a percent sign
 * (which only start another escape), a letter or a digit.
 */
const ENDS_NO_VALUE = /[\\%0-9A-Za-z]/

/**
 * `text` with one level of escaping undone (`ESCAPE`), and whether that made a character
 * that may end a value (`ENDS_NO_VALUE`): a quote, a bracket, a space, `=`, `,`, ….
 * Linear in the length of `text`.
 */
function undoEscape(text: string): [string, boolean] {
  let delimiter = false
  const undone = text.replace(
    ESCAPE,
    (
      _match,
      char: string | undefined,
      json: string | undefined,
      percent: string | undefined
    ) => {
      const undone = char ?? fromHex(json ?? percent ?? '')
      delimiter ||= !ENDS_NO_VALUE.test(undone)
      return undone
    }
  )
  return [undone, delimiter]
}

/**
 * `text` with up to `MAX_UNESCAPE_LEVELS` levels of escaping undone (`ESCAPE`): a body
 * quoted in JSON inside JSON (an RPC's answer inside an ethers error message) hides a key
 * (`\\\"apiToken\\\"`) or a URL from the patterns, and so does percent-encoding
 * (`apiToken%3D…`, `https%3A%2F%2F…`). Linear in the length of `text` per level.
 */
export function undoEscapes(text: string): string {
  let current = text
  for (let level = 0; level < MAX_UNESCAPE_LEVELS; level++) {
    const [next] = undoEscape(current)
    if (next === current) break
    current = next
  }
  return current
}

/** The value of a hex digit's character code, or -1. */
function hexValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48
  if (code >= 65 && code <= 70) return code - 55
  if (code >= 97 && code <= 102) return code - 87
  return -1
}

/**
 * The printable ASCII character (as `ESCAPE` reads one) two hex digits stand for, by their
 * character codes, or -1.
 */
function printableCode(high: number, low: number): number {
  const code = hexValue(high) * 16 + hexValue(low)
  return hexValue(high) < 0 || hexValue(low) < 0 || code < 0x20 || code > 0x7e
    ? -1
    : code
}

const BACKSLASH = 92
const PERCENT = 37
/** What a backslash escapes as itself: `\"`, `\'`, `\\` and `\/`. */
const ESCAPED_AS_ITSELF = new Set([34, 39, BACKSLASH, 47])

/**
 * The character code the escape at the end of `out[0, length)` stands for, or -1 when it
 * does not end in one (`ESCAPE`, and a backslash escaping another as one). `out` holds
 * character codes.
 */
function escapeAtEnd(out: Uint16Array, length: number): [number, number] {
  const last = out[length - 1]

  if (
    length >= 2 &&
    out[length - 2] === BACKSLASH &&
    ESCAPED_AS_ITSELF.has(last)
  )
    return [last, 2]
  if (length >= 3 && out[length - 3] === PERCENT) {
    const code = printableCode(out[length - 2], last)
    if (code >= 0) return [code, 3]
  }
  if (
    length >= 6 &&
    out[length - 6] === BACKSLASH &&
    out[length - 5] === 117 && // u
    out[length - 4] === 48 && // 0
    out[length - 3] === 48
  ) {
    const code = printableCode(out[length - 2], last)
    if (code >= 0) return [code, 6]
  }
  return [-1, 0]
}

/**
 * `text` with escaping of any depth and mix flattened: every escape is undone, and so is
 * every escape that undoing makes (`\u005cu003d` is `\u003d`, then `=`; `%5Cu0022` is
 * `"`; `\u0025` and `3D` make `%3D`, then `=`), until none is left. A run of backslashes
 * is read as one. The characters are pushed one by one, and whenever the text pushed so far
 * ends in an escape, the escape is replaced by its character, which may end another one.
 * Each replacement shortens the text, so the work is linear in the length of `text`,
 * however deep the chains. Coarser than `undoEscapes` (it cannot tell the levels apart), so
 * it is used only past `MAX_UNESCAPE_LEVELS`.
 */
function flattenEscapes(text: string): string {
  const out = new Uint16Array(text.length)
  let length = 0

  for (let index = 0; index < text.length; index++) {
    out[length++] = text.charCodeAt(index)
    for (let [code, size] = escapeAtEnd(out, length); code >= 0; ) {
      length -= size
      out[length++] = code
      ;[code, size] = escapeAtEnd(out, length)
    }
  }

  let flat = ''
  for (let index = 0; index < length; index += 8_192)
    flat += String.fromCharCode(
      ...out.subarray(index, Math.min(length, index + 8_192))
    )
  return flat
}

/**
 * `text` through `pass` (a redaction), as it is and with its escapes undone: the pass runs
 * on `text`, then again on its own output with up to `MAX_UNESCAPE_LEVELS` levels of
 * escaping undone (`undoEscapes`), so what the first pass redacted stays redacted. When
 * that finds more, the levels are undone again one by one from the first pass's output,
 * and the pass reads the text before each level that makes a delimiter (`undoEscape`) and
 * after the last: undoing them all at once can make a quote escaped inside a value
 * (`"prefix\"tail"`, `%22prefix%5C%22tail%22`) end it, and leave `tail` shown. When
 * escapes are still left after the levels (deeper escaping), the output is read once more
 * with them all flattened (`flattenEscapes`), which cannot tell such a quote from the one
 * that ends the value: when that read redacts more, only the text before the first thing it
 * redacted is kept, and `<redacted>…` stands for the rest. The first pass's output, with
 * its escapes kept, is returned unless a later pass redacts more; then that pass's output,
 * with its escapes undone, is. Linear: at most `MAX_UNESCAPE_LEVELS` + 3 passes, 3 ×
 * `MAX_UNESCAPE_LEVELS` replacements and one flatten.
 */
export function withEscapesUndone(
  text: string,
  pass: (text: string) => string
): string {
  const once = pass(text)
  let current = undoEscapes(once)
  if (current === once) return once

  const found = pass(current) !== current
  if (found) {
    current = once
    // Whether `current` is the pass's output, with no escape undone since.
    let read = true
    for (let level = 0; level < MAX_UNESCAPE_LEVELS; level++) {
      const [unescaped, delimiter] = undoEscape(current)
      if (unescaped === current) break
      if (delimiter && !read) {
        // Read before this level makes a delimiter, then undo it again.
        current = pass(current)
        read = true
        level--
        continue
      }
      current = unescaped
      read = false
    }
    if (!read) current = pass(current)
  }
  // Escapes left after `MAX_UNESCAPE_LEVELS`: escaping deeper than the limit.
  if (HAS_ESCAPE.test(current)) {
    const flat = flattenEscapes(current)
    const deeper = pass(flat)
    if (deeper !== flat) return `${commonStart(flat, deeper)}<redacted>…`
  }
  return found ? current : once
}

/** The longest start `a` and `b` have in common. */
function commonStart(a: string, b: string): string {
  let length = 0
  while (length < a.length && length < b.length && a[length] === b[length])
    length++
  return a.slice(0, length)
}
