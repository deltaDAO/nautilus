/**
 * The refusals of wallet-api2's access-key routes and the wallet UI's API gateway, and what
 * nautilus makes of them (guide: `docs/pages/docs/guides/access-keys.mdx`). Kept out of the package's
 * exports (internal).
 */
import { maskAccessSecrets } from '../../log/credentials.js'
import { sanitize } from '../../node/messages.js'
import { RedirectError, RequestTimeoutError } from '../../utils/http.js'

/** How much of a server's text goes into an error. */
const MAX_TEXT_LENGTH = 500

/** Codes are snake_case words, as wallet-api2 and the gateway write them. */
const ERROR_CODE = /^[a-z][a-z0-9_]{1,63}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * A coded refusal, redacted and bounded, or `undefined` for any other body. Two shapes:
 *
 * - `{ error, message, hint }`, as wallet-api2's access-token routes, its presentation guard,
 *   its DDO gate and the API gateway answer;
 * - `{ error, error_description, hint }` (RFC 6749), as the token and revoke endpoints
 *   answer.
 *
 * @internal
 */
export function gatewayRefusal(
  body: string
): { code: string; message: string; hint?: string } | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const { error, hint } = parsed
  const message = parsed.message ?? parsed.error_description
  if (typeof error !== 'string' || !ERROR_CODE.test(error)) return undefined
  if (typeof message !== 'string') return undefined
  return {
    code: error,
    message: sanitize(message, MAX_TEXT_LENGTH, null) || error,
    ...(typeof hint === 'string' && hint.trim()
      ? { hint: sanitize(hint, MAX_TEXT_LENGTH, null) }
      : {})
  }
}

/**
 * The `message` (or `error`) string of a JSON object body that is not a coded refusal,
 * e.g. wallet-api2's `{ "error": "Key not found" }`, redacted and bounded; `undefined` when
 * the body is not JSON with a string `error` or `message`.
 *
 * @internal
 */
export function plainJsonError(body: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const text = [parsed.message, parsed.error].find(
    (value): value is string => typeof value === 'string' && !!value.trim()
  )
  return text ? sanitize(text, MAX_TEXT_LENGTH, null) : undefined
}

/** What nautilus adds to a gateway `not_found`. */
export const NOT_FOUND_HINT =
  'Operator: this gateway does not serve the route. Check the gateway URL (<wallet URL>/api/gateway), that the wallet UI runs the API gateway (API_GATEWAY_ENABLED) and that this nautilus version matches it.'

/**
 * Codes that mean the access key could not get a token, or its token was refused: reason
 * `access-key`. The last ones are nautilus's own, raised before anything is sent or when
 * the gateway's answer does not have the shape wallet-api2 documents.
 */
export const ACCESS_KEY_CODES: ReadonlySet<string> = new Set([
  // token endpoint
  'invalid_request',
  'unsupported_grant_type',
  'invalid_target',
  'dpop_invalid',
  'wallet_required',
  'invalid_client',
  'key_expired',
  'key_revoked',
  'key_suspended',
  'key_disabled',
  'access_keys_not_allowed_for_organization',
  'ip_not_allowed',
  // access-token routes
  'token_invalid',
  'token_expired',
  'dpop_required',
  'access_key_not_accepted_here',
  'gateway_header_required',
  // the gateway
  'not_found',
  'hanko_token_not_accepted',
  // nautilus
  'access_key_missing',
  'access_key_malformed',
  'wrong_endpoint',
  'organization_mismatch',
  'dpop_signer_failed'
])

/**
 * Codes that mean the key's scope does not allow this (an admin's setting, or the developer
 * asked for something outside it): reason `out-of-scope`.
 */
export const OUT_OF_SCOPE_CODES: ReadonlySet<string> = new Set([
  'invalid_scope',
  'wallet_not_in_scope',
  'route_not_allowed',
  'scope_not_enabled',
  'verifier_unsigned_request',
  'verifier_url_not_allowed',
  'response_mode_not_allowed',
  'credential_not_in_scope',
  'consumer_required',
  'consumer_mismatch',
  'consumer_binding_required',
  'did_web_holder_disabled',
  'holder_key_mismatch',
  'presentation_budget_exhausted',
  'ddo_signing_disabled',
  'ddo_publisher_mismatch',
  'ddo_shape_invalid',
  'ddo_address_proof_invalid',
  // nautilus
  'wallet_mismatch'
])

/**
 * Codes for which nothing in the key or its scope is wrong: the call may work later
 * (`rate_limited`, `access_keys_unavailable`) or something between nautilus and the gateway
 * failed. Reason `wallet-failed`.
 */
export const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'rate_limited',
  'access_keys_unavailable',
  // the gateway: wallet-api2 unreachable or a broken answer (503 or 502)
  'unavailable',
  'gateway_unreachable',
  'network_error',
  'signer_failed',
  'timeout'
])

/**
 * The `CredentialPresentationError` reason of an access-key code.
 *
 * @internal
 */
export function accessKeyCodeReason(
  code: string
): 'access-key' | 'out-of-scope' | 'no-matching-credential' | 'wallet-failed' {
  if (code === 'no_presentable_credentials') return 'no-matching-credential'
  if (ACCESS_KEY_CODES.has(code)) return 'access-key'
  if (OUT_OF_SCOPE_CODES.has(code)) return 'out-of-scope'
  return 'wallet-failed'
}

/**
 * Who fixes a code, for the codes nautilus raises itself and for a server refusal without a
 * `hint`.
 *
 * @internal
 */
export function defaultHint(code: string): string | undefined {
  switch (code) {
    case 'access_key_missing':
      return 'Developer: set PONTUSX_ACCESS_KEY (or pass accessKey). Ask an admin of your organisation for a key (Wallet UI → Access keys).'
    case 'access_key_malformed':
    case 'invalid_client':
      return 'Developer: copy the whole key again (it starts with pxk_ and was shown once). If it is lost, ask an admin to rotate it (Wallet UI → Access keys).'
    case 'key_expired':
      return 'Admin: rotate the key or create a new one (Wallet UI → Access keys).'
    case 'key_revoked':
      return 'Admin: the key was revoked; create a new one (Wallet UI → Access keys).'
    case 'key_suspended':
      return 'Admin: resume the key on Wallet UI → Access keys after the organisation switch was turned off and on again. A key suspended because its creator left or is no longer an admin cannot be resumed: take it over (rotate) or revoke it.'
    case 'key_disabled':
      return 'Admin: the key was disabled (unused for too long, or its wallet was removed); check it on Wallet UI → Access keys.'
    case 'access_keys_not_allowed_for_organization':
      return 'Platform operator: access keys are switched off for this organisation.'
    case 'ip_not_allowed':
      return "Admin: add this machine's IP range to the key's IP allowlist, or run from an allowed network."
    case 'wallet_required':
    case 'wallet_not_in_scope':
    case 'wallet_mismatch':
      return "Developer: pass the walletId or address of a wallet in the key's scope (check() lists it)."
    case 'consumer_binding_required':
      return 'Admin: allow unbound requests on the key, or the node operator adds transaction_data.'
    case 'ddo_address_proof_invalid':
      return "Developer: sign with the wallet's address, the same account that publishes."
    case 'did_web_holder_disabled':
      return 'Admin: turn on "present as the organisation" for the key (Wallet UI → Access keys); developer: or use a DID of the wallet that is not the organisation\'s did:web.'
    case 'consumer_mismatch':
      return "Developer: order with the key's address (the signer of the order must be the address the token acts from), or pass that address."
    case 'invalid_scope':
    case 'scope_not_enabled':
    case 'ddo_signing_disabled':
      return 'Admin: allow the action (present, read the credential list, sign DDOs) on the key; developer: request only scopes the key has.'
    case 'verifier_unsigned_request':
      return "Node operator: the node's verifier must sign its presentation requests (a signed request object, no redirect_uri: client id). wallet-api2 refuses unsigned requests for access keys."
    case 'verifier_url_not_allowed':
      return "Node operator: the verifier's request_uri and did:web client id must be on a public https host name. wallet-api2 never fetches private, loopback or IP-literal hosts for access tokens."
    case 'response_mode_not_allowed':
      return 'Node operator: the verifier must ask for response_mode direct_post or direct_post.jwt with an https response_uri. Access tokens never get the presentation back.'
    case 'credential_not_in_scope':
    case 'no_presentable_credentials':
      return 'Admin: add the credentials the asset asks for to the key (Wallet UI → Access keys → the key → Scope).'
    case 'organization_mismatch':
      return 'Developer: this key belongs to another organisation than the one you expect; use the key of your organisation.'
    case 'wrong_endpoint':
    case 'not_found':
      return NOT_FOUND_HINT
    case 'gateway_unreachable':
      return 'Developer or operator: check PONTUSX_WALLET_URL, DNS, the TLS certificate and network access to the wallet UI.'
    case 'network_error':
    case 'timeout':
      return 'Developer: the request failed on the way (timeout or connection reset); retry, or raise timeoutMs.'
    case 'signer_failed':
      return 'Developer: the chain signer could not give its address; check the signer (KMS, hardware wallet) and its provider.'
    case 'rate_limited':
      return 'Developer: wait for Retry-After seconds before the next call (nautilus does not ask for a token before then); share one token source per process.'
    case 'dpop_signer_failed':
      return 'Operator: the DPoP signer (HSM or KMS) could not sign a proof; check the signer and its credentials.'
    case 'access_keys_unavailable':
      return 'Operator: wallet-api2 cannot issue tokens right now (feature off or misconfigured); try again later.'
    case 'unavailable':
      return "Operator: the wallet UI's API gateway could not reach wallet-api2 or is not configured (API_GATEWAY_SECRET_FILE, X-Forwarded-For); try again later."
    case 'token_invalid':
    case 'token_expired':
      return 'nautilus requests a new token once by itself; if this persists, an admin may have narrowed or rotated the key.'
    default:
      return undefined
  }
}

/**
 * `value` as a timeout in milliseconds: an integer from 1 to 2^31 − 1 (what `setTimeout`
 * takes), or `fallback` when it is `undefined`. Throws a `RangeError` naming `name`.
 *
 * @internal
 */
export function timeoutOption(
  name: string,
  value: unknown,
  fallback: number
): number {
  if (value === undefined) return fallback
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 2_147_483_647
  )
    throw new RangeError(
      `${name} must be an integer from 1 to 2147483647 ms, got ${typeof value === 'number' ? value : typeof value}`
    )
  return value
}

/** The longest wait taken from `Retry-After`: one hour. */
const MAX_RETRY_AFTER_SECONDS = 3600

/**
 * `Retry-After` in whole seconds from now: delay-seconds, or an HTTP-date (RFC 9110), capped
 * at one hour. `undefined` for a missing or unreadable value.
 *
 * @internal
 */
export function retryAfterSeconds(
  value: string | undefined,
  now = Date.now()
): number | undefined {
  const header = value?.trim()
  if (!header) return undefined
  let seconds: number | undefined
  if (/^\d{1,10}$/.test(header)) seconds = Number(header)
  else if (/[a-z]/i.test(header) && Number.isFinite(Date.parse(header)))
    seconds = Math.max(0, Math.ceil((Date.parse(header) - now) / 1000))
  return seconds === undefined
    ? undefined
    : Math.min(seconds, MAX_RETRY_AFTER_SECONDS)
}

/** Error codes of a failed connection (DNS, TCP, TLS), as Node's fetch reports them in `cause`. */
const UNREACHABLE =
  /^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EHOSTDOWN|ERR_TLS_\w+|ERR_SSL_\w+|CERT_\w+|UNABLE_TO_\w+|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|ERR_INVALID_URL)$/

/**
 * The code of a request that got no answer: `timeout`, `wrong_endpoint` for a redirect
 * (nautilus never follows one with a key or a token), `gateway_unreachable` when no
 * connection could be made (DNS, refused, TLS), `network_error` otherwise.
 *
 * @internal
 */
export function networkFailureCode(error: unknown): string {
  if (error instanceof RequestTimeoutError) return 'timeout'
  if (error instanceof RedirectError) return 'wrong_endpoint'
  let current: unknown = error
  for (let depth = 0; depth < 4 && current; depth++) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && UNREACHABLE.test(code))
      return 'gateway_unreachable'
    // `redirect: 'error'` makes undici throw "unexpected redirect".
    if (
      current instanceof Error &&
      /unexpected redirect|redirect mode is set to error/i.test(current.message)
    )
      return 'wrong_endpoint'
    current = (current as { cause?: unknown }).cause
  }
  return 'network_error'
}

/** Control characters, line and paragraph separators and bidi controls. */
const UNSAFE_CHARACTERS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: escaping them is the point
  /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g

/**
 * `text` as a quoted string for an error message: control characters, line separators and
 * bidi controls escaped as `\uXXXX`, at most `max` characters, access keys and tokens
 * masked. For server text that must be shown as it is (a key id, a path segment).
 *
 * @internal
 */
export function quoteText(text: string, max = 300): string {
  const masked = maskAccessSecrets(text)
  const cut = masked.length > max ? `${masked.slice(0, max)}…` : masked
  return `"${cut
    .replace(/["\\]/g, (c) => `\\${c}`)
    .replace(
      UNSAFE_CHARACTERS,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
    )}"`
}
