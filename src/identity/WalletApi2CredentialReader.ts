/**
 * Reads the credential list of a walt.id wallet-api2 wallet (`GET /wallet/{walletId}/credentials`)
 * as metadata: id, format, issuer, when it was added and which store holds it. Never the
 * credentials themselves.
 *
 * With an org-issued access key the reader asks for its own token with the scope
 * `read_credentials`, separate from the presenting and the DDO signing tokens. The list then
 * holds only the credentials in the key's scope, and wallet-api2 leaves out `subject` and
 * `label`, as in a presentation preview.
 */
import {
  AccessKeyTokenSource,
  type AccessKeyTokenSourceOptions,
  readAccessKeyEnv
} from './waltid/accessKey.js'
import { WaltIdWalletError } from './waltid/client.js'
import {
  type WalletApi2CredentialMetadata,
  WalletApi2HttpClient,
  type WalletApi2TokenSource
} from './waltid/wallet2.js'

/** The hint of a refusal because the token or the key lacks `read_credentials`. */
const READ_SCOPE_HINT =
  'Admin: turn on "Read credential list" for the key (Wallet UI → Access keys). Developer: use WalletApi2CredentialReader.withAccessKey (it asks for the scope read_credentials).'

/** The hint of a token source that does not ask for `read_credentials`. */
const SCOPE_NOT_REQUESTED_HINT =
  'Developer: use WalletApi2CredentialReader.withAccessKey, or pass an AccessKeyTokenSource whose scopes include read_credentials.'

export interface WalletApi2CredentialReaderOptions {
  /**
   * The token source that authorizes the requests. Use an `AccessKeyTokenSource` with the
   * scope `read_credentials` (`WalletApi2CredentialReader.withAccessKey` makes one), or any
   * `WalletApi2TokenSource` (a Hanko session token: pass `walletId` and `walletApi`).
   */
  tokenSource: WalletApi2TokenSource & { readonly scopes?: readonly string[] }
  /** Defaults to the token's wallet. */
  walletId?: string
  /** Defaults to the token source's gateway (`tokenSource.endpoint`). */
  walletApi?: string
  allowInsecureTransport?: boolean
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

/** What `WalletApi2CredentialReader.withAccessKey` takes. */
export type WalletApi2CredentialReaderAccessKeyOptions = Omit<
  AccessKeyTokenSourceOptions,
  'scopes'
>

export class WalletApi2CredentialReader {
  /**
   * Creates a reader for an org-issued access key. The reader gets its own token source with
   * the scope `read_credentials`. For a key with several wallets, pass `walletId` or
   * `address`. Call `check()` or `revoke()` on `reader.tokenSource`.
   */
  static withAccessKey(
    options: WalletApi2CredentialReaderAccessKeyOptions
  ): WalletApi2CredentialReader & {
    readonly tokenSource: AccessKeyTokenSource
  } {
    const tokenSource = new AccessKeyTokenSource({
      ...options,
      scopes: ['read_credentials']
    })
    return new WalletApi2CredentialReader({
      tokenSource,
      walletId: options.walletId,
      allowInsecureTransport: options.allowInsecureTransport,
      timeoutMs: options.timeoutMs,
      fetchImpl: options.fetchImpl
    }) as WalletApi2CredentialReader & {
      readonly tokenSource: AccessKeyTokenSource
    }
  }

  /**
   * Calls `withAccessKey` with the key from `PONTUSX_ACCESS_KEY` (or the file in
   * `PONTUSX_ACCESS_KEY_FILE`) and the wallet UI from `PONTUSX_WALLET_URL`, or from `env`.
   */
  static fromEnv(
    options: Omit<
      WalletApi2CredentialReaderAccessKeyOptions,
      'gateway' | 'accessKey' | 'accessKeyFile'
    > & {
      env?: Record<string, string | undefined>
    } = {}
  ): WalletApi2CredentialReader & {
    readonly tokenSource: AccessKeyTokenSource
  } {
    const { env, ...rest } = options
    return WalletApi2CredentialReader.withAccessKey({
      ...rest,
      ...readAccessKeyEnv(
        env ??
          (
            globalThis as {
              process?: { env?: Record<string, string | undefined> }
            }
          ).process?.env ??
          {}
      )
    })
  }

  /** The token source the requests are authorized with. */
  readonly tokenSource: WalletApi2CredentialReaderOptions['tokenSource']
  readonly #walletId?: string
  readonly #client: WalletApi2HttpClient

  constructor(options: WalletApi2CredentialReaderOptions) {
    if (!options?.tokenSource)
      throw new Error(
        'WalletApi2CredentialReader needs a token source (tokenSource).'
      )
    const walletApi = options.walletApi ?? options.tokenSource.endpoint
    if (!walletApi)
      throw new Error(
        'WalletApi2CredentialReader needs walletApi for a token source that names no gateway.'
      )
    if (
      options.walletId !== undefined &&
      (typeof options.walletId !== 'string' || !options.walletId)
    )
      throw new Error(
        'WalletApi2CredentialReader: walletId must be a non-empty string.'
      )
    this.tokenSource = options.tokenSource
    this.#walletId = options.walletId
    this.#client = new WalletApi2HttpClient({
      apiUrl: walletApi,
      token: options.tokenSource,
      allowInsecureTransport: options.allowInsecureTransport,
      timeoutMs: options.timeoutMs,
      fetchImpl: options.fetchImpl
    })
  }

  /** What a log line shows: never a token or the key. */
  toJSON(): Record<string, unknown> {
    return {
      walletId: this.#walletId ?? this.tokenSource.walletId,
      tokenSource:
        this.tokenSource instanceof AccessKeyTokenSource
          ? this.tokenSource.toJSON()
          : undefined
    }
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `WalletApi2CredentialReader ${JSON.stringify(this.toJSON())}`
  }

  /**
   * The credentials of the wallet, as metadata. With an access key: the token's wallet, and
   * only the credentials in the key's scope.
   */
  async listCredentials(
    signal?: AbortSignal
  ): Promise<WalletApi2CredentialMetadata[]> {
    if (signal?.aborted) throw signal.reason
    const scopes = this.tokenSource.scopes
    // nautilus's own code: the token source never asked for the scope. The key's right is
    // the gateway's to refuse (invalid_scope, scope_not_enabled).
    if (scopes && !scopes.includes('read_credentials'))
      throw new WaltIdWalletError(
        'credentials',
        'the token source does not ask for the scope read_credentials',
        undefined,
        { code: 'scope_not_requested', hint: SCOPE_NOT_REQUESTED_HINT }
      )
    try {
      let walletId = this.#walletId
      if (!walletId) {
        // Only AccessKeyTokenSource takes a signal; WalletApi2TokenSource does not name one
        if (this.tokenSource instanceof AccessKeyTokenSource)
          await this.tokenSource.getToken(signal)
        else await this.tokenSource.getToken()
        if (signal?.aborted) throw signal.reason
        walletId = this.tokenSource.walletId
      }
      if (!walletId)
        throw new WaltIdWalletError(
          'credentials',
          'the token source names no wallet; pass walletId',
          undefined,
          { code: 'invalid_request', hint: 'Developer: pass walletId.' }
        )
      return await this.#client.listCredentials(walletId, signal)
    } catch (error) {
      // The hint names the access key's right; another token has no such right
      throw this.tokenSource instanceof AccessKeyTokenSource
        ? withReadScopeHint(error)
        : error
    }
  }
}

/**
 * A refusal of an access token for a missing `read_credentials`, with the hint that names
 * the key's right.
 */
function withReadScopeHint(error: unknown): unknown {
  if (
    !(error instanceof WaltIdWalletError) ||
    (error.code !== 'scope_not_enabled' && error.code !== 'invalid_scope')
  )
    return error
  const wrapped = new WaltIdWalletError(
    'credentials',
    error.message.replace(/^\[walt\.id\] [^:]*: /, ''),
    error.status,
    { code: error.code, hint: READ_SCOPE_HINT, retryAfter: error.retryAfter }
  )
  wrapped.cause = error
  return wrapped
}
