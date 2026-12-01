/**
 * Org-issued access keys for walt.id wallet-api2, for scripts, CI jobs and local MCP servers
 * that have no browser session (contract: `docs/access-keys/api-contract.md` in the
 * pontus-x-stack workspace).
 *
 *   1. An organisation admin creates a key (`pxk_…`) on the wallet UI's Access keys page and
 *      picks its scope: wallets, actions (present, sign DDOs), credentials.
 *   2. `POST auth/access-key/token` at the wallet UI's API gateway exchanges the key for a
 *      short-lived access token (`pxt_…`, about 10 minutes), bound with DPoP (RFC 9449) to a
 *      P-256 key that this object makes in memory and never exports.
 *   3. Every wallet call carries `Authorization: DPoP pxt_…` and a fresh proof. The key itself
 *      is sent only in the body of the token request (and of `revokeKey()`), never in a
 *      header, a URL or to a wallet route.
 *
 * This object caches the token until 30 seconds before it expires, and concurrent callers
 * share one request. The wallet client renews a refused token (`token_invalid`,
 * `token_expired`) once. This object never retries a refused key (`invalid_client`,
 * `key_*`). It remembers the refusal and answers it again without asking the gateway.
 */

import { readFileSync } from 'node:fs'
import { sanitize } from '../../node/messages.js'
import { errorMessage, fetchText } from '../../utils/http.js'
import { isLoopbackHost } from '../../utils/transport.js'
import { WaltIdWalletError } from './client.js'
import { DpopKey, type DpopSigner } from './dpop.js'
import {
  defaultHint,
  gatewayRefusal,
  NOT_FOUND_HINT,
  networkFailureCode,
  TRANSIENT_CODES,
  timeoutOption
} from './gatewayErrors.js'
import {
  type AccessKeyAccount,
  WalletApi2HttpClient,
  type WalletApi2TokenSource
} from './wallet2.js'

export type { DpopPublicJwk, DpopSigner } from './dpop.js'

/** The actions a token can be asked for. */
export const ACCESS_KEY_SCOPES = ['present', 'sign_ddo'] as const
export type AccessKeyScope = (typeof ACCESS_KEY_SCOPES)[number]

/** The environment variable that holds the access key. */
export const ACCESS_KEY_ENV = 'PONTUSX_ACCESS_KEY'
/** The environment variable that names a file holding the access key (a mounted secret). */
export const ACCESS_KEY_FILE_ENV = 'PONTUSX_ACCESS_KEY_FILE'
/** The environment variable that holds the wallet UI's URL. */
export const WALLET_URL_ENV = 'PONTUSX_WALLET_URL'

const DEFAULT_TIMEOUT_MS = 30_000
/** Renew this long before the token expires. */
const RENEW_BEFORE_MS = 30_000
/** After a failed renewal, the old token is used this long before the next attempt. */
const RENEW_RETRY_MS = 5_000
/** The longest token lifetime accepted (wallet-api2 issues 5 to 15 minutes). */
const MAX_EXPIRES_IN_SECONDS = 86_400
/** How much of an answer is read. */
const MAX_ANSWER_BYTES = 64 * 1024
const MAX_MESSAGE_LENGTH = 500

/** `pxk_` + 16 base32 + `_` + 43 base62 secret + 6 base62 CRC32 (contract "Formats"). */
const ACCESS_KEY = /^pxk_([a-z2-7]{16})_([0-9A-Za-z]{43})([0-9A-Za-z]{6})$/
/** `pxt_` + 43 base62 characters. */
const ACCESS_TOKEN = /^pxt_[0-9A-Za-z]{43}$/
/** A wallet id the gateway can carry in a path segment. */
const WALLET_ID = /^[A-Za-z0-9._~:@+-]{1,200}$/
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

/**
 * The actor header rule (contract "Actor header rule"), shared with the gateway and
 * wallet-api2: printable ASCII 0x20 to 0x7e, 1 to 128 characters, not blank, with no `pxk_`
 * or `pxt_` in any letter case and no JWT or JWS (`eyJ…` and two more dot-separated base64url
 * parts, case-sensitive).
 */
const ACTOR = /^[\x20-\x7e]{1,128}$/
const ACTOR_SECRET = /px[kt]_/i
const ACTOR_JWT = /eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/

/** Why `value` cannot be sent as `X-Access-Key-Actor`, or `undefined` when it can. */
export function actorProblem(value: unknown): string | undefined {
  if (typeof value !== 'string' || !ACTOR.test(value))
    return 'the actor must be printable ASCII (0x20 to 0x7e), 1 to 128 characters'
  if (!value.trim()) return 'the actor must not be blank'
  if (ACTOR_SECRET.test(value))
    return 'the actor must not contain an access key or token (pxk_, pxt_)'
  if (ACTOR_JWT.test(value)) return 'the actor must not contain a JWT'
  return undefined
}

const ACTOR_HINT =
  'Developer: send an opaque user id as actor: printable ASCII, 1 to 128 characters, never a key, token or JWT.'

/** Codes after which the key is not sent again by this object. */
const KEY_REFUSED = /^(?:invalid_client|key_[a-z_]+)$/

let crcTable: Uint32Array | undefined

/** CRC-32 (IEEE 802.3, as zlib) of the UTF-8 bytes of `text`. */
export function crc32(text: string): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (const byte of new TextEncoder().encode(text))
    crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * The checksum of an access key: CRC-32 of `pxk_<id>_<secret>` in base62
 * (`0-9A-Za-z`), most significant digit first, padded with `0` to 6 characters.
 */
export function accessKeyChecksum(body: string): string {
  let value = crc32(body)
  let out = ''
  for (let i = 0; i < 6; i++) {
    out = BASE62[value % 62] + out
    value = Math.floor(value / 62)
  }
  return out
}

/** What an access key says about itself, without its secret. */
export interface ParsedAccessKey {
  /** The key's id, `ak_…`. It is not secret, and the Access keys page shows it. */
  keyId: string
  /** `pxk_<id>…<last 4>`, as the wallet UI displays the key. */
  display: string
}

/**
 * Checks the form and the checksum of an access key, offline. The error names the problem
 * (`access_key_malformed`) and never includes the value.
 */
export function parseAccessKey(value: unknown): ParsedAccessKey {
  const fail = (why: string) =>
    new WaltIdWalletError('access key', why, undefined, {
      code: 'access_key_malformed',
      hint: defaultHint('access_key_malformed')
    })
  if (typeof value !== 'string' || !value.trim())
    throw new WaltIdWalletError(
      'access key',
      'no access key given',
      undefined,
      {
        code: 'access_key_missing',
        hint: defaultHint('access_key_missing')
      }
    )
  const key = value.trim()
  if (key.startsWith('pxt_'))
    throw fail(
      'this is an access token (pxt_…), not an access key (pxk_…). Pass the key; nautilus gets tokens itself.'
    )
  if (!key.startsWith('pxk_')) throw fail('an access key starts with pxk_')
  if (key.length !== 4 + 16 + 1 + 43 + 6)
    throw fail(
      `an access key has 70 characters, this one ${key.length}: it was probably cut when it was copied`
    )
  const match = ACCESS_KEY.exec(key)
  if (!match)
    throw fail(
      'the key has characters outside its alphabet (id: a-z 2-7, secret: 0-9 A-Z a-z)'
    )
  const [, id, secret, crc] = match
  if (accessKeyChecksum(`pxk_${id}_${secret}`) !== crc)
    throw fail('checksum mismatch: the key was changed or mistyped')
  return { keyId: `ak_${id}`, display: `pxk_${id}…${key.slice(-4)}` }
}

export interface AccessKeyTokenSourceOptions {
  /**
   * The wallet UI's API gateway, `<wallet URL>/api/gateway`, for example
   * `https://wallet.example.org/api/gateway` (`AccessKeyTokenSource.gatewayUrl(walletUrl)`
   * builds it). Every request and every DPoP proof names it.
   */
  gateway: string
  /**
   * The access key, `pxk_…`. The source holds it in a private field and never logs or prints
   * it. Give this or `accessKeyFile`.
   */
  accessKey?: string
  /**
   * A file that holds the access key (a mounted secret, for example
   * `/run/secrets/pontusx-access-key`). The source reads and trims it now. When the gateway
   * refuses the key (`invalid_client`, `key_*`), the source reads the file again and uses a
   * changed key at once, so it picks up a rotated key without a restart. nautilus never logs
   * the path or the file's contents.
   */
  accessKeyFile?: string
  /** Defaults to `['present']`. `WalletApi2VcSigner.withAccessKey` asks for `['sign_ddo']`. */
  scopes?: AccessKeyScope[]
  /** The wallet to act from, for a key with several wallets. */
  walletId?: string
  /**
   * The address to act from (its wallet), for a key with several wallets. The token must be
   * for this address; `WalletApi2CredentialProvider.withAccessKey` defaults it to the
   * consumer, the chain signer's address.
   */
  address?: string
  /** The organisation id the key must belong to. The source checks it against every token. */
  organization?: string
  /**
   * The end user a call is for, as an opaque id, for example a user of a deployed MCP server.
   * The source sends it as `X-Access-Key-Actor` on wallet calls, never to the token endpoint.
   * wallet-api2 records it in the key's activity as claimed and unverified. It only attributes
   * calls in the audit log and grants nothing. Pass a string, or a function that the source
   * calls on every request (for example to read the request context); a function may return
   * `undefined` for no actor. The value must be printable ASCII (0x20 to 0x7e), 1 to 128
   * characters and not blank. A value that contains `pxk_` or `pxt_` (any case) or a JWT is
   * refused before anything is sent. Never put an inbound OAuth token here, because the MCP
   * no-passthrough rule forbids it.
   */
  actor?: string | (() => string | undefined | Promise<string | undefined>)
  /**
   * The RFC 8707 `resource` of the token request, which is wallet-api2's
   * `ACCESS_KEYS_PUBLIC_URL`. Defaults to `gateway`, because DPoP proofs name the gateway as
   * the public URL too.
   */
  resource?: string
  /**
   * Accept a plain `http://` gateway on a loopback host (`localhost`, `127.0.0.1`, `::1`),
   * for a local stack. Other hosts always need `https://`. Defaults to `false`.
   */
  allowInsecureTransport?: boolean
  /** The timeout of each request in milliseconds, 1 to 2^31 − 1. Defaults to 30 s. */
  timeoutMs?: number
  /**
   * The DPoP key, when it must live outside nautilus (an HSM or KMS, or a key the admin
   * pinned to the access key as `boundJkt`). Defaults to a new non-extractable P-256 key in
   * memory, one per `AccessKeyTokenSource`.
   */
  dpopSigner?: DpopSigner
  fetchImpl?: typeof fetch
}

/** The current token, the key it is bound to, and what the gateway said. */
interface Session {
  token: string
  /** Epoch milliseconds. */
  expiresAt: number
  renewAt: number
  tokenId: string
  walletId: string
  address: string
  organization: string
  scopes: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A token source that exchanges an org-issued access key for DPoP-bound access tokens. */
export class AccessKeyTokenSource implements WalletApi2TokenSource {
  /** The API gateway URL, without a trailing slash. */
  readonly gateway: string
  /** The scopes asked for. */
  readonly scopes: AccessKeyScope[]
  /** The `resource` of the token request. */
  readonly resource: string
  /** The key: a true private field, so no log, inspect or JSON shows it. */
  #key: string
  #keyId: string
  #display: string
  readonly #keyFile?: string
  readonly #actor?: AccessKeyTokenSourceOptions['actor']
  readonly #fetchImpl: typeof fetch
  readonly #timeoutMs: number
  readonly #allowInsecureTransport: boolean
  readonly #dpopSigner?: DpopSigner
  readonly #walletId?: string
  readonly #organization?: string
  #address?: string
  /** An address to act from that the caller did not pin (the consumer). */
  #preferredAddress?: string
  #dpop?: Promise<DpopKey>
  #session?: Session
  #pending?: Promise<Session>
  /** No renewal attempt before this time (epoch ms), after one failed. */
  #renewRetryAt = 0
  /** The refusal of the key itself: answered again, the key is not sent again. */
  #refused?: WaltIdWalletError
  #client?: WalletApi2HttpClient
  #last?: Pick<Session, 'walletId' | 'address' | 'organization'>

  /** `<walletUrl>/api/gateway`, the API gateway of a wallet UI. */
  static gatewayUrl(walletUrl: string): string {
    const base = String(walletUrl ?? '')
      .trim()
      .replace(/\/+$/, '')
    return /\/api\/gateway$/.test(base) ? base : `${base}/api/gateway`
  }

  /**
   * A token source from `PONTUSX_ACCESS_KEY` (or `PONTUSX_ACCESS_KEY_FILE`, a mounted secret;
   * setting both is an error) and `PONTUSX_WALLET_URL`, or from `env`, with `options` for the
   * rest. It reads the variables once, here.
   */
  static fromEnv(
    options: Omit<
      AccessKeyTokenSourceOptions,
      'gateway' | 'accessKey' | 'accessKeyFile'
    > & {
      env?: Record<string, string | undefined>
    } = {}
  ): AccessKeyTokenSource {
    const { env = processEnv(), ...rest } = options
    return new AccessKeyTokenSource({
      ...rest,
      ...readAccessKeyEnv(env)
    })
  }

  constructor(options: AccessKeyTokenSourceOptions) {
    if (!options || typeof options !== 'object')
      throw new WaltIdWalletError(
        'create',
        'AccessKeyTokenSource needs { gateway, accessKey }'
      )
    if (options.accessKey !== undefined && options.accessKeyFile !== undefined)
      throw new WaltIdWalletError(
        'create',
        'give accessKey or accessKeyFile, not both'
      )
    const accessKey =
      options.accessKeyFile !== undefined
        ? readKeyFile(options.accessKeyFile)
        : options.accessKey
    const parsed = parseAccessKey(accessKey)
    if (options.actor !== undefined && typeof options.actor !== 'function') {
      const problem = actorProblem(options.actor)
      if (problem)
        throw new WaltIdWalletError(
          'create',
          `${problem}; pass an opaque user id, or a function that returns one`,
          undefined,
          { code: 'invalid_request', hint: ACTOR_HINT }
        )
    }
    this.#allowInsecureTransport = options.allowInsecureTransport === true
    this.gateway = normalizeGateway(
      options.gateway,
      this.#allowInsecureTransport
    )
    this.resource =
      options.resource === undefined
        ? this.gateway
        : normalizeGateway(options.resource, true, 'resource')
    const scopes = options.scopes ?? ['present']
    if (
      !Array.isArray(scopes) ||
      scopes.length === 0 ||
      new Set(scopes).size !== scopes.length ||
      scopes.some((scope) => !ACCESS_KEY_SCOPES.includes(scope))
    )
      throw new WaltIdWalletError(
        'create',
        `scopes must be a non-empty list of ${ACCESS_KEY_SCOPES.join(', ')}`
      )
    if (options.walletId !== undefined && !WALLET_ID.test(options.walletId))
      throw new WaltIdWalletError(
        'create',
        'walletId must be 1 to 200 of the characters A-Z a-z 0-9 . _ ~ : @ + -'
      )
    if (
      options.address !== undefined &&
      !/^0x[0-9a-fA-F]{40}$/.test(options.address)
    )
      throw new WaltIdWalletError(
        'create',
        'address must be an EVM address (0x and 40 hex characters)'
      )
    try {
      this.#timeoutMs = timeoutOption(
        'timeoutMs',
        options.timeoutMs,
        DEFAULT_TIMEOUT_MS
      )
    } catch (error) {
      throw new WaltIdWalletError('create', errorMessage(error))
    }
    this.#keyId = parsed.keyId
    this.scopes = ACCESS_KEY_SCOPES.filter((scope) => scopes.includes(scope))
    this.#key = (accessKey as string).trim()
    this.#display = parsed.display
    this.#keyFile = options.accessKeyFile
    this.#actor = options.actor
    this.#fetchImpl = options.fetchImpl ?? fetch
    this.#dpopSigner = options.dpopSigner
    this.#walletId = options.walletId
    this.#address = options.address
    this.#organization = options.organization
  }

  /** A log line or `console.log` shows the key id, never the key or a token. */
  toJSON(): Record<string, unknown> {
    return {
      gateway: this.gateway,
      keyId: this.keyId,
      key: this.#display,
      scopes: this.scopes,
      walletId: this.walletId,
      address: this.address,
      organization: this.organization,
      hasToken: this.#session !== undefined
    }
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `AccessKeyTokenSource ${JSON.stringify(this.toJSON())}`
  }

  toString(): string {
    return `AccessKeyTokenSource(${this.keyId})`
  }

  /** The key's id, `ak_…` (not secret). */
  get keyId(): string {
    return this.#keyId
  }

  /** Access tokens go to the gateway only. */
  get endpoint(): string {
    return this.gateway
  }

  /** The wallet the token acts from, once a token was issued. */
  get walletId(): string | undefined {
    return this.#session?.walletId ?? this.#last?.walletId ?? this.#walletId
  }

  /** The address the token acts from, once a token was issued. */
  get address(): string | undefined {
    return this.#session?.address ?? this.#last?.address ?? this.#address
  }

  /** The organisation of the key, once a token was issued. */
  get organization(): string | undefined {
    return (
      this.#session?.organization ??
      this.#last?.organization ??
      this.#organization
    )
  }

  /**
   * Asks for tokens of `address` when no `walletId` or `address` was given: the provider
   * passes the consumer (the chain signer's address). Ignored when the caller pinned one.
   * A cached token of another address is dropped.
   *
   * @internal
   */
  preferAddress(address: string): void {
    if (this.#walletId !== undefined || this.#address !== undefined) return
    if (this.#preferredAddress?.toLowerCase() === address.toLowerCase()) return
    this.#preferredAddress = address
    const session = this.#session
    if (session && session.address.toLowerCase() !== address.toLowerCase()) {
      this.#session = undefined
      this.retire(session)
    }
  }

  /** Whether the address tokens are asked for came from `preferAddress`. @internal */
  get addressPreferred(): boolean {
    return (
      this.#preferredAddress !== undefined &&
      this.#walletId === undefined &&
      this.#address === undefined
    )
  }

  /** A current token: the cached one, or a new one (shared by concurrent callers). */
  async getToken(signal?: AbortSignal): Promise<string> {
    return (await this.current(signal)).token
  }

  /** Forgets the token (only if it is still the current one). The next call gets a new one. */
  invalidate(token?: string): void {
    const session = this.#session
    if (!session) return
    if (token !== undefined && token !== session.token) return
    this.#session = undefined
  }

  /** The `Authorization` and `DPoP` headers of one request to the gateway. */
  async authorize(request: {
    method: string
    url: string
    signal?: AbortSignal
  }): Promise<{ token: string; headers: Record<string, string> }> {
    const target = URL.canParse(request.url) ? new URL(request.url) : undefined
    const gateway = new URL(this.gateway)
    const basePath = gateway.pathname.replace(/\/$/, '')
    if (
      !target ||
      target.origin !== gateway.origin ||
      target.username ||
      target.password ||
      UNSAFE_URL.test(request.url) ||
      target.pathname.includes('%') ||
      (target.pathname !== basePath &&
        !target.pathname.startsWith(`${basePath}/`))
    )
      throw new WaltIdWalletError(
        'authorize',
        'access tokens may only authorize requests to the configured gateway',
        undefined,
        { code: 'wrong_endpoint', hint: NOT_FOUND_HINT }
      )
    const session = await this.current(request.signal)
    const key = await this.dpopKey()
    const actor = await this.actor()
    return {
      token: session.token,
      headers: {
        ...(actor !== undefined ? { 'X-Access-Key-Actor': actor } : {}),
        Authorization: `DPoP ${session.token}`,
        DPoP: await key.proof(
          request.method,
          this.gateway + target.pathname.slice(basePath.length),
          session.token
        )
      }
    }
  }

  /**
   * Gets a token if needed, then asks the gateway what the key may do (`GET auth/account`).
   * The answer holds the key's wallet and address, the credential ids it may present, whether
   * it may act as the organisation, and its DDO signing identity. Use it as a dry run before
   * ordering.
   */
  async check(signal?: AbortSignal): Promise<AccessKeyAccount> {
    this.#client ??= new WalletApi2HttpClient({
      apiUrl: this.gateway,
      token: this,
      allowInsecureTransport: this.#allowInsecureTransport,
      timeoutMs: this.#timeoutMs,
      fetchImpl: this.#fetchImpl
    })
    const account = await this.#client.account(signal)
    if (account.keyId !== this.keyId)
      throw new WaltIdWalletError(
        'auth/account',
        `the gateway answered for the key ${sanitize(account.keyId, 40, null)}, not for ${this.keyId}`,
        undefined,
        { code: 'wrong_endpoint', hint: NOT_FOUND_HINT }
      )
    this.assertOrganization('auth/account', account.organization)
    return account
  }

  /**
   * Ends the current token at the gateway (`POST auth/access-key/revoke` with the token and
   * its proof) and forgets it; the key stays valid and the next call gets a new token. Call
   * it when a job is done (`finally`), so its token does not count toward the key's live
   * tokens until it expires.
   */
  async revoke(signal?: AbortSignal): Promise<void> {
    // A request under way would otherwise leave a token nobody revokes.
    if (this.#pending) await this.#pending.catch(() => undefined)
    const session = this.#session
    this.#session = undefined
    if (!session) return
    await this.revokeToken(session, signal)
  }

  /**
   * Revokes the access key itself, with all its tokens (`POST auth/access-key/revoke` with
   * `token=pxk_…`). You cannot undo it. An admin has to create or rotate a key afterwards.
   * Use it for a key that leaked. The organisation's audit log records the key as revoked by
   * the key holder.
   */
  async revokeKey(signal?: AbortSignal): Promise<void> {
    if (this.#pending) await this.#pending.catch(() => undefined)
    this.#session = undefined
    const url = `${this.gateway}/auth/access-key/revoke`
    const response = await this.post(
      'auth/access-key/revoke',
      url,
      new URLSearchParams({ token: this.#key }),
      {},
      signal
    )
    if (!response.ok) throw this.refusal('auth/access-key/revoke', response)
    this.#refused = new WaltIdWalletError(
      'auth/access-key/token',
      `the access key ${this.keyId} was revoked by revokeKey()`,
      undefined,
      { code: 'key_revoked', hint: defaultHint('key_revoked') }
    )
  }

  /** The actor of this call, checked; `undefined` when none. */
  private async actor(): Promise<string | undefined> {
    const option = this.#actor
    if (option === undefined) return undefined
    const value = typeof option === 'function' ? await option() : option
    if (value === undefined) return undefined
    const problem = actorProblem(value)
    if (problem)
      throw new WaltIdWalletError('authorize', problem, undefined, {
        code: 'invalid_request',
        hint: ACTOR_HINT
      })
    return value as string
  }

  /**
   * After the key was refused: reads `accessKeyFile` again and switches to a key that
   * changed there (a rotation). Answers whether it switched.
   */
  private reloadKey(): boolean {
    if (this.#keyFile === undefined) return false
    let next: string
    let parsed: ParsedAccessKey
    try {
      next = readKeyFile(this.#keyFile).trim()
      parsed = parseAccessKey(next)
    } catch {
      return false
    }
    if (next === this.#key) return false
    this.#key = next
    this.#keyId = parsed.keyId
    this.#display = parsed.display
    this.#refused = undefined
    this.#session = undefined
    return true
  }

  private assertOrganization(path: string, organization: string): void {
    if (this.#organization !== undefined && organization !== this.#organization)
      throw new WaltIdWalletError(
        path,
        `the key belongs to the organisation ${sanitize(organization, 100, null) || '(none)'}, not to ${sanitize(this.#organization, 100, null)}`,
        undefined,
        {
          code: 'organization_mismatch',
          hint: defaultHint('organization_mismatch')
        }
      )
  }

  private dpopKey(): Promise<DpopKey> {
    if (!this.#dpop) {
      const signer = this.#dpopSigner
      this.#dpop = (
        signer ? DpopKey.fromSigner(signer) : DpopKey.create()
      ).catch((error) => {
        this.#dpop = undefined
        throw new WaltIdWalletError(
          'dpop',
          `no DPoP key: ${sanitize(errorMessage(error), MAX_MESSAGE_LENGTH, null)}`,
          undefined,
          { code: 'dpop_invalid' }
        )
      })
    }
    return this.#dpop
  }

  /** A token a newer one replaced: revoked in the background. */
  private retire(session: Session): void {
    if (Date.now() >= session.expiresAt) return
    void this.revokeToken(session).catch(() => undefined)
  }

  private async revokeToken(
    session: Session,
    signal?: AbortSignal
  ): Promise<void> {
    const url = `${this.gateway}/auth/access-key/revoke`
    const key = await this.dpopKey()
    const response = await this.post(
      'auth/access-key/revoke',
      url,
      new URLSearchParams({ token: session.token }),
      {
        Authorization: `DPoP ${session.token}`,
        DPoP: await key.proof('POST', url, session.token)
      },
      signal
    )
    if (!response.ok) throw this.refusal('auth/access-key/revoke', response)
  }

  private async current(signal?: AbortSignal): Promise<Session> {
    signal?.throwIfAborted()
    if (this.#refused && !this.reloadKey()) throw this.#refused
    const session = this.#session
    const now = Date.now()
    if (session && now < session.renewAt) return session
    // A renewal failed a moment ago and the token still works: no new attempt yet.
    if (
      session &&
      now < this.#renewRetryAt &&
      now < session.expiresAt - RENEW_RETRY_MS
    )
      return session
    this.#pending ??= this.requestTokenOrReload().finally(() => {
      this.#pending = undefined
    })
    try {
      return await abortable(this.#pending, signal)
    } catch (error) {
      if (signal?.aborted) throw error
      // A renewal that fails for a passing reason while the token still has a few seconds
      // left keeps it.
      if (
        session &&
        this.#session === session &&
        error instanceof WaltIdWalletError &&
        error.code !== undefined &&
        TRANSIENT_CODES.has(error.code) &&
        Date.now() < session.expiresAt - RENEW_RETRY_MS
      ) {
        this.#renewRetryAt = Date.now() + RENEW_RETRY_MS
        return session
      }
      if (this.#session === session) this.#session = undefined
      throw error
    }
  }

  /** The token request; once more with the key file's new key when the key was refused. */
  private async requestTokenOrReload(): Promise<Session> {
    try {
      return await this.requestToken()
    } catch (error) {
      if (this.#refused === error && this.reloadKey())
        return this.requestToken()
      throw error
    }
  }

  /** `POST auth/access-key/token`: the key, the scope and the wallet, with a DPoP proof. */
  private async requestToken(): Promise<Session> {
    const key = await this.dpopKey()
    const url = `${this.gateway}/auth/access-key/token`
    const form = new URLSearchParams({
      grant_type: 'client_credentials',
      client_secret: this.#key,
      resource: this.resource,
      scope: this.scopes.join(' ')
    })
    const address = this.#address ?? this.#preferredAddress
    if (this.#walletId !== undefined) form.set('wallet_id', this.#walletId)
    else if (address !== undefined) form.set('address', address)

    const issued = await this.post('auth/access-key/token', url, form, {
      DPoP: await key.proof('POST', url)
    })
    if (!issued.ok) {
      const error = this.refusal('auth/access-key/token', issued)
      if (error.code && KEY_REFUSED.test(error.code)) this.#refused = error
      throw error
    }
    const answer = this.json('auth/access-key/token', issued.body)
    const token = answer.access_token
    const expiresIn = answer.expires_in
    const walletId = answer.wallet_id
    const answeredAddress = answer.address
    const organization = answer.organization
    if (
      typeof token !== 'string' ||
      !ACCESS_TOKEN.test(token) ||
      typeof answer.token_type !== 'string' ||
      answer.token_type.toLowerCase() !== 'dpop' ||
      typeof expiresIn !== 'number' ||
      !Number.isSafeInteger(expiresIn) ||
      expiresIn < 1 ||
      expiresIn > MAX_EXPIRES_IN_SECONDS ||
      typeof walletId !== 'string' ||
      !WALLET_ID.test(walletId) ||
      typeof answeredAddress !== 'string' ||
      typeof organization !== 'string'
    )
      throw new WaltIdWalletError(
        'auth/access-key/token',
        'the gateway answered no usable access token (a pxt_ token of type DPoP, its lifetime, the wallet, its address and the organisation)',
        issued.status,
        { code: 'wrong_endpoint', hint: NOT_FOUND_HINT }
      )
    if (isRecord(answer.key) && answer.key.id !== this.keyId)
      throw new WaltIdWalletError(
        'auth/access-key/token',
        `the gateway issued a token for another key than ${this.keyId}`,
        issued.status,
        { code: 'wrong_endpoint', hint: NOT_FOUND_HINT }
      )
    const scopes =
      typeof answer.scope === 'string'
        ? answer.scope.split(' ').filter(Boolean)
        : [...this.scopes]
    const missing = this.scopes.filter((scope) => !scopes.includes(scope))
    if (missing.length)
      throw new WaltIdWalletError(
        'auth/access-key/token',
        `the gateway issued a token without the scope ${missing.join(', ')}`,
        issued.status,
        { code: 'invalid_scope', hint: defaultHint('invalid_scope') }
      )
    if (this.#walletId !== undefined && walletId !== this.#walletId)
      throw new WaltIdWalletError(
        'auth/access-key/token',
        `the gateway issued a token for the wallet ${sanitize(walletId, 100, null)}, not for ${this.#walletId}`,
        issued.status,
        { code: 'wallet_mismatch', hint: defaultHint('wallet_mismatch') }
      )
    if (
      address !== undefined &&
      answeredAddress.toLowerCase() !== address.toLowerCase()
    )
      throw new WaltIdWalletError(
        'auth/access-key/token',
        `the gateway issued a token for ${sanitize(answeredAddress, 42, null)}, not for ${address}`,
        issued.status,
        this.addressPreferred
          ? {
              code: 'consumer_mismatch',
              hint: defaultHint('consumer_mismatch')
            }
          : { code: 'wallet_mismatch', hint: defaultHint('wallet_mismatch') }
      )
    this.assertOrganization('auth/access-key/token', organization)

    const now = Date.now()
    const lifetime = expiresIn * 1000
    const session: Session = {
      token,
      expiresAt: now + lifetime,
      renewAt: now + lifetime - Math.min(RENEW_BEFORE_MS, lifetime / 2),
      tokenId: typeof answer.token_id === 'string' ? answer.token_id : '',
      walletId,
      address: answeredAddress,
      organization,
      scopes
    }
    const replaced = this.#session
    this.#session = session
    this.#renewRetryAt = 0
    this.#last = { walletId, address: answeredAddress, organization }
    if (replaced && replaced.token !== session.token) this.retire(replaced)
    return session
  }

  private async post(
    path: string,
    url: string,
    form: URLSearchParams,
    headers: Record<string, string> = {},
    signal?: AbortSignal
  ): Promise<Awaited<ReturnType<typeof fetchText>>> {
    try {
      return await fetchText(
        this.#fetchImpl,
        url,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
            ...headers
          },
          body: form.toString()
        },
        {
          timeoutMs: this.#timeoutMs,
          maxBodyBytes: MAX_ANSWER_BYTES,
          rejectRedirects: true,
          signal
        }
      )
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      const code = networkFailureCode(error)
      throw new WaltIdWalletError(
        path,
        `${this.gateway}: ${sanitize(errorMessage(error), MAX_MESSAGE_LENGTH, null)}`,
        undefined,
        { code, hint: defaultHint(code) }
      )
    }
  }

  private json(path: string, body: string): Record<string, unknown> {
    try {
      const parsed: unknown = JSON.parse(body)
      if (isRecord(parsed)) return parsed
    } catch {
      // below
    }
    throw new WaltIdWalletError(
      path,
      `${this.gateway} answered with something that is not JSON: it is not the wallet UI's API gateway (<wallet URL>/api/gateway).`,
      undefined,
      { code: 'wrong_endpoint', hint: NOT_FOUND_HINT }
    )
  }

  /** A non-2xx answer as a `WaltIdWalletError` with its code; never the request body. */
  private refusal(
    path: string,
    response: Awaited<ReturnType<typeof fetchText>>
  ): WaltIdWalletError {
    const refusal = gatewayRefusal(response.body)
    const retryAfter = Number(response.retryAfter)
    const extra =
      Number.isFinite(retryAfter) && retryAfter >= 0 ? { retryAfter } : {}
    if (!refusal) {
      const code = response.status === 429 ? 'rate_limited' : 'wrong_endpoint'
      return new WaltIdWalletError(
        path,
        code === 'rate_limited'
          ? `${this.gateway} answered 429 Too Many Requests.`
          : `${this.gateway} answered ${sanitize(`${response.status} ${response.statusText}`.trim(), 100, null)} without an access-key error: it is not the wallet UI's API gateway (<wallet URL>/api/gateway), or the gateway is not deployed.`,
        response.status,
        { code, hint: defaultHint(code), ...extra }
      )
    }
    const hint =
      refusal.code === 'not_found'
        ? NOT_FOUND_HINT
        : (refusal.hint ?? defaultHint(refusal.code))
    return new WaltIdWalletError(
      path,
      `${refusal.message} (${refusal.code})${hint ? ` ${hint}` : ''}`,
      response.status,
      { code: refusal.code, ...(hint ? { hint } : {}), ...extra }
    )
  }
}

/** The trimmed contents of a key file; the error names neither the path nor the contents. */
function readKeyFile(path: unknown): string {
  if (typeof path !== 'string' || !path.trim())
    throw new WaltIdWalletError(
      'create',
      'accessKeyFile must be a file path',
      undefined,
      { code: 'access_key_missing', hint: defaultHint('access_key_missing') }
    )
  try {
    return readFileSync(path.trim(), 'utf8').trim()
  } catch (error) {
    const code = (error as { code?: unknown }).code
    throw new WaltIdWalletError(
      'create',
      `the access key file could not be read (${typeof code === 'string' ? code : 'error'})`,
      undefined,
      {
        code: 'access_key_missing',
        hint: `Operator: check that ${ACCESS_KEY_FILE_ENV} names the mounted secret and the process may read it.`
      }
    )
  }
}

/**
 * `{ gateway, accessKey | accessKeyFile }` from `PONTUSX_ACCESS_KEY` or
 * `PONTUSX_ACCESS_KEY_FILE` (not both), and `PONTUSX_WALLET_URL`.
 *
 * @internal
 */
export function readAccessKeyEnv(env: Record<string, string | undefined>): {
  gateway: string
} & ({ accessKey: string } | { accessKeyFile: string }) {
  const accessKey = env[ACCESS_KEY_ENV]?.trim()
  const accessKeyFile = env[ACCESS_KEY_FILE_ENV]?.trim()
  const walletUrl = env[WALLET_URL_ENV]?.trim()
  if (accessKey && accessKeyFile)
    throw new WaltIdWalletError(
      'create',
      `${ACCESS_KEY_ENV} and ${ACCESS_KEY_FILE_ENV} are both set: set one`,
      undefined,
      {
        code: 'access_key_missing',
        hint: `Developer or operator: unset ${ACCESS_KEY_ENV} when the key is mounted as a file.`
      }
    )
  if (!accessKey && !accessKeyFile)
    throw new WaltIdWalletError(
      'create',
      `${ACCESS_KEY_ENV} (or ${ACCESS_KEY_FILE_ENV}) is not set`,
      undefined,
      { code: 'access_key_missing', hint: defaultHint('access_key_missing') }
    )
  if (!walletUrl)
    throw new WaltIdWalletError(
      'create',
      `${WALLET_URL_ENV} is not set: the wallet UI's URL, e.g. https://wallet.example.org`,
      undefined,
      {
        code: 'access_key_missing',
        hint: `Developer: set ${WALLET_URL_ENV} to the URL of your organisation's wallet UI.`
      }
    )
  const gateway = AccessKeyTokenSource.gatewayUrl(walletUrl)
  return accessKeyFile
    ? { gateway, accessKeyFile }
    : { gateway, accessKey: accessKey as string }
}

function processEnv(): Record<string, string | undefined> {
  return (
    (globalThis as { process?: { env?: Record<string, string | undefined> } })
      .process?.env ?? {}
  )
}

/** `promise`, or the signal's reason as soon as `signal` aborts (the work goes on). */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

/** Control characters, backslashes and whitespace inside the URL. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
const UNSAFE_URL = /[\u0000- \u007f-\u009f\\]/

/**
 * The gateway URL without a trailing slash, as a URL parser reads it except for an explicit
 * default port: an `https://` URL (or `http://` on a loopback host with
 * `allowInsecureTransport`) without user info, query, fragment, an empty port, control
 * characters, backslashes or anything the parser would rewrite (upper-case host, `..`,
 * percent-encoding). wallet-api2 compares every DPoP `htu` with its configured URL byte for
 * byte, so nautilus uses the URL as given.
 */
function normalizeGateway(
  input: unknown,
  allowInsecureTransport: boolean,
  name = 'gateway'
): string {
  const refuse = (why: string) =>
    new WaltIdWalletError(
      'create',
      `${name} ${why}, e.g. https://wallet.example.org/api/gateway${typeof input === 'string' ? ` (got ${sanitize(input, 200, null)})` : ''}`
    )
  if (typeof input !== 'string' || !input.trim())
    throw refuse('is required: the wallet UI API gateway URL')
  const gateway = input.trim().replace(/\/+$/, '')
  if (UNSAFE_URL.test(gateway))
    throw refuse(
      'must not contain whitespace, control characters or backslashes'
    )
  if (!/^https?:\/\/[^/?#@]+(?:\/[^?#]*)?$/i.test(gateway))
    throw refuse('must be an https URL without query, fragment or user info')
  if (gateway.includes('%')) throw refuse('must not be percent-encoded')
  if (/^https?:\/\/[^/]*:(?:\/|$)/i.test(gateway))
    throw refuse('must not have an empty port')
  let parsed: URL
  try {
    parsed = new URL(gateway)
  } catch {
    throw refuse('is not a valid URL')
  }
  if (
    parsed.protocol === 'http:' &&
    !(allowInsecureTransport && isLoopbackHost(parsed.hostname))
  )
    throw refuse(
      'must use https:// (the access key travels to it); plain http:// is accepted only on localhost with allowInsecureTransport'
    )
  const path = parsed.pathname.replace(/\/+$/, '')
  const read = `${parsed.origin}${path}`
  // URL.origin omits a default port even when wallet-api2 includes it in its signed bytes.
  const defaultPort = parsed.protocol === 'https:' ? '443' : '80'
  const explicitDefault =
    !parsed.port && gateway === `${parsed.origin}:${defaultPort}${path}`
  if (read !== gateway && !explicitDefault)
    throw refuse(
      `must be written as a URL parser reads it (${sanitize(read, 200, null)}): lower-case host, no dot segments or percent-encoding`
    )
  return gateway
}
