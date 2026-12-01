/**
 * Answers the OpenID4VP 1.0 request of a node with the native SSI module from a walt.id
 * **wallet-api2** (the pontusx identity wallet).
 *
 *   nautilus -> node `ssiInitiate` -> verifier-api2 session, `openid4vp://` request
 *   wallet-api2 preview-handle (resolves the request) -> submit-handle -> verifier-api2
 *   nautilus -> node `ssiStatus` until verified
 *
 * nautilus opens the session and checks the result itself (`PolicySessionResolver`). This
 * provider does the part in between, and trusts none of the request, which for a download
 * comes from the node the publisher chose:
 *
 *   - the request must be an `openid4vp://` URL whose `request_uri` is `https://` (or
 *     `http://` on a loopback host), and point at the node's announced verifier host;
 *   - the preview's `response_uri`, where the presentation is posted, must be on that host;
 *   - every DCQL query the preview offers credentials for must be one the node asked for;
 *   - every `transaction_data` item must be the node's asset-access type and name this
 *     consumer, asset and service;
 *   - only credentials the wallet offered for a query are presented.
 *
 * A request that fails a check is declined (`reject-handle`), so the handle is not left
 * open. Selection is **headless by default**: for every required combination of DCQL
 * queries, the first one the wallet can satisfy, with the first matching credential of
 * each query. Supply `onSelectCredentials` to drive a UI instead.
 */
import type { DcqlQuery } from '../ddo/types.js'
import { debugEnabled, debugRaw } from '../log/debug.js'
import { sanitize, sessionIdRemover } from '../node/messages.js'
import type {
  CredentialChallenge,
  CredentialPreparation,
  CredentialProvider
} from './CredentialProvider.js'
import {
  assertPresentationRequest,
  presentationUrlProblem
} from './requestChecks.js'
import {
  ASSET_ACCESS_TRANSACTION_DATA_TYPE,
  normalizeVerifierHost,
  requestUriHost
} from './ssi.js'
import { CredentialPresentationError } from './WaltIdProvider.js'
import {
  AccessKeyTokenSource,
  type AccessKeyTokenSourceOptions,
  readAccessKeyEnv
} from './waltid/accessKey.js'
import { WaltIdWalletError } from './waltid/client.js'
import { accessKeyCodeReason, defaultHint } from './waltid/gatewayErrors.js'
import {
  type AccessKeyAccount,
  type WalletApi2,
  type WalletApi2CredentialOption,
  WalletApi2HttpClient,
  type WalletApi2Preview,
  type WalletApi2TokenSource
} from './waltid/wallet2.js'

/** How much of the wallet's message goes into a `CredentialPresentationError`. */
const MAX_PRESENTATION_ERROR_LENGTH = 500

/** The credentials chosen for a presentation: credential ids by DCQL query id. */
export type CredentialSelection = Record<string, string[]>

export interface WalletApi2CredentialProviderOptions {
  /** Base URL of wallet-api2. Ignored if `wallet` is supplied. */
  walletApi?: string
  /**
   * The account's wallet-api2 session token (a Hanko session JWT on the platform), or a
   * function returning a current one, or a `WalletApi2TokenSource` (an
   * `AccessKeyTokenSource`, see `withAccessKey`). Required with `walletApi`. The provider
   * never logs it.
   */
  token?: string | (() => string | Promise<string>) | WalletApi2TokenSource
  /** A custom wallet-api2 implementation, e.g. a backend-for-frontend, or for tests. */
  wallet?: WalletApi2
  /**
   * The wallet to present from. By default the organisation's wallet of the consumer's
   * address (`GET /org/wallets`), so the wallet always belongs to the account that pays.
   */
  walletId?: string
  /** The holder DID to sign as. By default wallet-api2's choice for the request. */
  holderDid?: string
  /**
   * The verifier host to expect when the node does not announce one
   * (`status.ssi.verifierPublicHost`). A node that announces one is always checked
   * against its own.
   */
  expectedVerifierHost?: string
  /**
   * Accept a plain `http://` wallet URL or `request_uri` on a host other than a loopback
   * one, e.g. a stack on a private network. Default `false`. Link-local and cloud metadata
   * addresses are refused either way.
   */
  allowInsecureTransport?: boolean
  /**
   * Choose the credentials to present. Gets the wallet's matches by DCQL query and the
   * preview (verifier, `transaction_data`, required combinations, holder); returns
   * credential ids by query id. Only offered credentials are accepted, one per query
   * unless the query allows several. Default: the first satisfiable combination of every
   * requirement, the first match of each query.
   */
  onSelectCredentials?: (
    matches: Record<string, WalletApi2CredentialOption[]>,
    preview: WalletApi2Preview
  ) => Promise<CredentialSelection>
}

/**
 * What `withAccessKey` takes: the API gateway, the key, and the provider's own options.
 * `address` defaults to the consumer of each order (the chain signer's address).
 */
export type WalletApi2AccessKeyOptions = Omit<
  AccessKeyTokenSourceOptions,
  'scopes'
> &
  Omit<WalletApi2CredentialProviderOptions, 'walletApi' | 'token' | 'wallet'>

/** A token source that can say what its key may do (`AccessKeyTokenSource`). */
type AccountTokenSource = WalletApi2TokenSource & {
  check(signal?: AbortSignal): Promise<AccessKeyAccount>
}

function isAccessKeySource(
  source: WalletApi2TokenSource | undefined
): source is AccountTokenSource {
  return (
    !!source &&
    typeof (source as Partial<AccountTokenSource>).check === 'function'
  )
}

function isTokenSource(value: unknown): value is WalletApi2TokenSource {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as WalletApi2TokenSource).getToken === 'function' &&
    typeof (value as WalletApi2TokenSource).invalidate === 'function'
  )
}

/** The note added to `no-matching-credential` when presenting with an access token. */
const ACCESS_LIST_HINT =
  'Admin: an access key presents only the credentials in its scope; add the credential the asset asks for to the key (Wallet UI → Access keys → the key → Scope).'

/** Where an admin changes an access key. */
const KEY_SCOPE_PAGE = 'Wallet UI → Access keys → the key → Scope'

export class WalletApi2CredentialProvider implements CredentialProvider {
  /**
   * Presents with an org-issued access key, for scripts, CI jobs and local MCP servers. The
   * provider exchanges the key (`pxk_…`) at the wallet UI's API gateway for short-lived,
   * DPoP-bound access tokens (`AccessKeyTokenSource`) with the scope `present`. The gateway
   * URL is the only endpoint. Call `check()` or `revoke()` on `credentials.tokenSource`.
   *
   * Without `walletId` or `address`, the provider asks for tokens for the consumer of the
   * order (the chain signer's address), and the key must have a wallet for it.
   */
  static withAccessKey(
    options: WalletApi2AccessKeyOptions
  ): WalletApi2CredentialProvider & {
    readonly tokenSource: AccessKeyTokenSource
  } {
    const {
      gateway,
      accessKey,
      accessKeyFile,
      walletId,
      address,
      organization,
      actor,
      resource,
      timeoutMs,
      dpopSigner,
      fetchImpl,
      ...rest
    } = options
    const tokenSource = new AccessKeyTokenSource({
      gateway,
      accessKey,
      accessKeyFile,
      walletId,
      address,
      organization,
      actor,
      resource,
      timeoutMs,
      dpopSigner,
      fetchImpl,
      scopes: ['present'],
      allowInsecureTransport: rest.allowInsecureTransport
    })
    const provider = new WalletApi2CredentialProvider({
      ...rest,
      ...(walletId ? { walletId } : {}),
      walletApi: tokenSource.gateway,
      wallet: new WalletApi2HttpClient({
        apiUrl: tokenSource.gateway,
        token: tokenSource,
        allowInsecureTransport: rest.allowInsecureTransport,
        timeoutMs,
        fetchImpl
      }),
      token: tokenSource
    })
    // Without a pinned wallet or address, every consumer gets its own token (and client),
    // so concurrent orders for different addresses never take each other's token.
    if (walletId === undefined && address === undefined)
      provider.#clientFor = (source) =>
        new WalletApi2HttpClient({
          apiUrl: tokenSource.gateway,
          token: source,
          allowInsecureTransport: rest.allowInsecureTransport,
          timeoutMs,
          fetchImpl
        })
    return provider as WalletApi2CredentialProvider & {
      readonly tokenSource: AccessKeyTokenSource
    }
  }

  /**
   * Calls `withAccessKey` with the key from `PONTUSX_ACCESS_KEY` (or the file in
   * `PONTUSX_ACCESS_KEY_FILE`) and the wallet UI from `PONTUSX_WALLET_URL`, or from `env`. The
   * gateway is `<PONTUSX_WALLET_URL>/api/gateway`.
   */
  static fromEnv(
    options: Omit<
      WalletApi2AccessKeyOptions,
      'gateway' | 'accessKey' | 'accessKeyFile'
    > & {
      env?: Record<string, string | undefined>
    } = {}
  ): WalletApi2CredentialProvider & {
    readonly tokenSource: AccessKeyTokenSource
  } {
    const { env, ...rest } = options
    return WalletApi2CredentialProvider.withAccessKey({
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

  readonly #wallet: WalletApi2
  readonly #options: WalletApi2CredentialProviderOptions
  /** The token source, when `token` is one (an `AccessKeyTokenSource`). */
  readonly #source?: WalletApi2TokenSource
  /** The access key's token source, when the provider presents with an access key. */
  readonly tokenSource?: AccessKeyTokenSource
  /**
   * The pre-flight of the access token, kept for the token it ran with and at most
   * `PREFLIGHT_TTL_MS`; dropped whenever `prepare()` fails from it, so an admin's fix takes
   * effect at the next call.
   */
  #preflight = new WeakMap<
    WalletApi2TokenSource,
    { token: string; at: number; account: Promise<AccessKeyAccount> }
  >()
  /** Makes the wallet client of a per-consumer token source (`withAccessKey`). */
  #clientFor?: (source: AccessKeyTokenSource) => WalletApi2
  /** The per-consumer token sources and their clients, by lower-cased address. */
  #consumers = new Map<
    string,
    { source: AccessKeyTokenSource; wallet: WalletApi2 }
  >()

  constructor(options: WalletApi2CredentialProviderOptions) {
    if (!options.wallet && !(options.walletApi && options.token))
      throw new Error(
        'WalletApi2CredentialProvider needs a walletApi URL and its session token, or a wallet implementation.'
      )

    const expectedHost = options.expectedVerifierHost
    if (
      expectedHost !== undefined &&
      (typeof expectedHost !== 'string' || !normalizeVerifierHost(expectedHost))
    )
      throw new Error(
        "WalletApi2CredentialProvider: expectedVerifierHost must be a host name (leave it out to use the node's)."
      )
    this.#options = options
    if (isTokenSource(options.token)) this.#source = options.token
    if (options.token instanceof AccessKeyTokenSource)
      this.tokenSource = options.token
    this.#wallet =
      options.wallet ??
      new WalletApi2HttpClient({
        apiUrl: options.walletApi as string,
        token: options.token as NonNullable<typeof options.token>,
        allowInsecureTransport: options.allowInsecureTransport
      })
  }

  /**
   * The token source and wallet client for `consumer`: with `withAccessKey` and no pinned
   * wallet or address, a token of the consumer's own (`AccessKeyTokenSource.forAddress`);
   * otherwise the provider's.
   */
  private access(consumer: string): {
    source?: WalletApi2TokenSource
    wallet: WalletApi2
  } {
    const clientFor = this.#clientFor
    const tokenSource = this.tokenSource
    if (!clientFor || !tokenSource)
      return { source: this.#source, wallet: this.#wallet }
    const id = consumer.toLowerCase()
    let entry = this.#consumers.get(id)
    const source = tokenSource.forAddress(consumer)
    if (!entry || entry.source !== source) {
      entry = { source, wallet: clientFor(source) }
      this.#consumers.set(id, entry)
      // The token source keeps at most a few per-address sources; so does this map.
      if (this.#consumers.size > 64) {
        const oldest = this.#consumers.keys().next().value as string
        this.#consumers.delete(oldest)
      }
    }
    return entry
  }

  /**
   * Resolves the consumer's wallet before nautilus opens a session at the node, so a wallet
   * account without a wallet for the consumer's address (or a rejected token) fails with
   * `wallet-setup` and no pending session is left behind.
   *
   * With an access key: gets a token for the consumer's address (a refusal of the key is
   * `access-key`), checks that the token acts from the consumer and from a pinned
   * `walletId`, and runs the pre-flight (`check()`, at most once a minute per token): a key
   * whose scope allows no presenting, or that has no credentials, fails here
   * (`out-of-scope`, `no-matching-credential`), before a session is opened. A key may
   * present to any verifier.
   */
  async prepare(context: CredentialPreparation): Promise<void> {
    const { source, wallet } = this.access(context.consumerAddress)
    if (!isAccessKeySource(source)) {
      await this.resolveWallet(context.consumerAddress, wallet)
      return
    }
    await this.accessKeyWallet(context.consumerAddress, source)
    try {
      await this.checkAccount(source)
    } catch (error) {
      this.#preflight.delete(source)
      throw error
    }
  }

  /** The pre-flight's verdict for `context`; throws when the key cannot present. */
  private async checkAccount(source: AccountTokenSource): Promise<void> {
    const token = await source.getToken()
    let cached = this.#preflight.get(source)
    if (
      !cached ||
      cached.token !== token ||
      Date.now() - cached.at > PREFLIGHT_TTL_MS
    ) {
      cached = { token, at: Date.now(), account: source.check() }
      this.#preflight.set(source, cached)
    }
    let account: AccessKeyAccount
    try {
      account = await cached.account
    } catch (error) {
      throw walletError(
        'The access key pre-flight (auth/account) failed',
        error,
        (t) => t,
        true
      )
    }

    const key = `The access key ${sanitize(account.keyId, 40, null)}${account.keyName ? ` (${sanitize(account.keyName, 80, null)})` : ''}`
    if (!account.scopes.includes('present'))
      throw new CredentialPresentationError(
        `${key} has a token without the scope present, so it cannot present. Admin: allow "present" on the key (${KEY_SCOPE_PAGE}).`,
        { code: 'scope_not_enabled', hint: defaultHint('scope_not_enabled') },
        'out-of-scope'
      )

    if (!account.credentialIds.length)
      throw new CredentialPresentationError(
        `${key} has no credentials in its scope. ${ACCESS_LIST_HINT}`,
        { code: 'no_presentable_credentials', hint: ACCESS_LIST_HINT },
        'no-matching-credential'
      )

    // wallet-api2 refuses a did:web holder without "present as the organisation"; say so
    // before a session is opened at the node.
    const holder = this.#options.holderDid
    if (holder?.startsWith('did:web:') && !account.presentAsOrg)
      throw new CredentialPresentationError(
        `${key} may not present as the organisation (${sanitize(holder, 200, null)}): "present as the organisation" is off. Admin: turn it on for the key (${KEY_SCOPE_PAGE}); developer: or leave holderDid out.`,
        {
          code: 'did_web_holder_disabled',
          hint: defaultHint('did_web_holder_disabled')
        },
        'out-of-scope'
      )
  }

  /**
   * Presents for one session. With an access token, a preview that newer previews of the
   * same token replaced (`handle_evicted`) is made again once, which asks
   * `onSelectCredentials` again.
   */
  async present(challenge: CredentialChallenge): Promise<void> {
    try {
      await this.presentOnce(challenge)
    } catch (error) {
      // The handle was replaced by newer previews of the same token: preview again, once.
      if (
        error instanceof CredentialPresentationError &&
        (error.details as { code?: unknown } | undefined)?.code ===
          'handle_evicted'
      )
        return this.presentOnce(challenge)
      throw error
    }
  }

  private async presentOnce(challenge: CredentialChallenge): Promise<void> {
    if (challenge.protocol !== 'oid4vp')
      throw new CredentialPresentationError(
        `${challenge.node.nodeUri} has a policy server, whose presentation requests walt.id's wallet-api2 cannot answer. Use a WaltIdCredentialProvider.`,
        undefined,
        'request-invalid'
      )

    const requestUri = challenge.redirectUri
    assertPresentationRequest(
      requestUri,
      this.#options.allowInsecureTransport === true
    )

    const expected =
      challenge.verifierHost ?? this.#options.expectedVerifierHost
    const verifierHost =
      expected === undefined ? undefined : normalizeVerifierHost(expected)
    // A verifier host that was given but is blank would turn both host checks off.
    if (expected !== undefined && !verifierHost)
      throw new CredentialPresentationError(
        "The verifier host to check the request against is blank. Pass expectedVerifierHost as a host name, or leave it out to use the node's.",
        undefined,
        'request-invalid'
      )
    const requestHost = requestUriHost(requestUri)
    if (verifierHost && requestHost !== verifierHost)
      throw new CredentialPresentationError(
        `The presentation request points at ${requestHost ?? 'no request_uri'}, not at the node's verifier (${verifierHost}).`,
        undefined,
        'request-invalid'
      )

    const { source, wallet } = this.access(challenge.consumerAddress)
    const walletId = await this.walletFor(
      challenge.consumerAddress,
      source,
      wallet
    )
    const remove = sessionIdRemover(challenge.sessionId)

    let opened: Awaited<ReturnType<WalletApi2['previewPresentation']>>
    try {
      opened = await wallet.previewPresentation(walletId, {
        requestUrl: requestUri,
        ...(this.#options.holderDid ? { did: this.#options.holderDid } : {})
      })
    } catch (error) {
      throw walletError(
        'The wallet could not read the presentation request',
        error,
        remove,
        isAccessKeySource(source)
      )
    }

    const { handle, preview } = opened
    const decline = async (
      errorCode: string,
      error: unknown
    ): Promise<never> => {
      try {
        await wallet.rejectPresentation(walletId, { handle, errorCode })
      } catch (rejectError) {
        if (debugEnabled('sensitive', 'wallet'))
          debugRaw('wallet', 'reject-handle failed', rejectError)
      }
      throw error
    }

    // wallet-api2 answers an invalid preview with `access_denied` when no credential combination
    // of the wallet satisfies the request (for an access token: also when the credentials it
    // would need are not in the key's scope).
    if (!preview.valid && preview.error?.code === 'access_denied')
      return decline(
        'access_denied',
        new CredentialPresentationError(
          `The wallet holds no credential combination that satisfies the presentation request${preview.error.message ? ` (${remove(sanitize(remove(preview.error.message), MAX_PRESENTATION_ERROR_LENGTH, null))})` : ''}.${isAccessKeySource(source) ? ` ${ACCESS_LIST_HINT}` : ''}`,
          { errorCode: 'access_denied' },
          'no-matching-credential'
        )
      )

    if (!preview.valid)
      return decline(
        preview.error?.code ?? 'invalid_request',
        new CredentialPresentationError(
          `The wallet refused the presentation request (${preview.error?.code ?? 'invalid_request'}${preview.error?.message ? `: ${remove(sanitize(remove(preview.error.message), MAX_PRESENTATION_ERROR_LENGTH, null))}` : ''}).`,
          preview.error ? { errorCode: preview.error.code } : undefined,
          'request-invalid'
        )
      )

    const problem = requestProblem(
      preview,
      challenge,
      verifierHost,
      this.#options.allowInsecureTransport === true
    )
    if (problem)
      return decline(
        'invalid_request',
        new CredentialPresentationError(problem, undefined, 'request-invalid')
      )

    const matches: Record<string, WalletApi2CredentialOption[]> =
      Object.create(null)
    for (const option of preview.credentialOptions) {
      const list = matches[option.queryId] ?? []
      list.push(option)
      matches[option.queryId] = list
    }

    let selection: CredentialSelection
    if (this.#options.onSelectCredentials) {
      try {
        selection = await this.#options.onSelectCredentials(matches, preview)
      } catch (error) {
        return decline('access_denied', error)
      }
      const invalid = selectionProblem(selection, matches)
      if (invalid)
        return decline(
          'access_denied',
          new CredentialPresentationError(invalid, undefined, 'none-selected')
        )
    } else {
      const chosen = defaultSelection(preview, matches, challenge.dcql)
      if ('missing' in chosen)
        return decline(
          'access_denied',
          new CredentialPresentationError(
            `The wallet holds no credentials for ${chosen.missing.map((ids) => ids.join(' + ')).join(', or ')}, which the presentation requires.${isAccessKeySource(source) ? ` ${ACCESS_LIST_HINT}` : ''}`,
            { missing: chosen.missing },
            'no-matching-credential'
          )
        )
      selection = chosen.selection
    }

    const selectedCredentialOptions = Object.entries(selection).flatMap(
      ([queryId, ids]) => ids.map((credentialId) => ({ queryId, credentialId }))
    )
    if (!selectedCredentialOptions.length)
      return decline(
        'access_denied',
        new CredentialPresentationError(
          'No credentials were selected to present.',
          undefined,
          'none-selected'
        )
      )

    const sdQueries = new Set(
      challenge.dcql?.credentials
        .filter((query) => query?.format === 'dc+sd-jwt')
        .map((query) => query.id)
    )
    const boundQueries = new Set(
      preview.transactionData.flatMap((item) => item.credentialQueryIds ?? [])
    )
    for (const { queryId, credentialId } of selectedCredentialOptions) {
      const isSdJwt =
        sdQueries.has(queryId) ||
        matches[queryId].some(
          (option) =>
            option.credentialId === credentialId &&
            option.format === 'dc+sd-jwt'
        )
      if (isSdJwt && !boundQueries.has(queryId))
        return decline(
          'invalid_request',
          new CredentialPresentationError(
            `The selected dc+sd-jwt query "${queryId.slice(0, 64)}" has no asset-access transaction data.`,
            undefined,
            'request-invalid'
          )
        )
    }

    const keyId = preview.holder?.keyId ?? preview.keyId
    let result: Awaited<ReturnType<WalletApi2['submitPresentation']>>
    try {
      result = await wallet.submitPresentation(walletId, {
        handle,
        selectedCredentialOptions,
        ...(keyId ? { keyId } : {}),
        ...(preview.holder ? { did: preview.holder.did } : {})
      })
    } catch (error) {
      throw walletError(
        'The wallet could not present the credentials',
        error,
        remove,
        isAccessKeySource(source)
      )
    }

    if (result.transmissionSuccess === false)
      throw new CredentialPresentationError(
        'The verifier rejected the presentation.',
        undefined,
        'verifier-rejected'
      )
  }

  /** Wallet ids already resolved, by lower-cased address. */
  private readonly wallets = new Map<string, string>()

  /** The wallet to present from: the access token's, the pinned one, or the organisation's for `address`. */
  private async walletFor(
    address: string,
    source: WalletApi2TokenSource | undefined,
    wallet: WalletApi2
  ): Promise<string> {
    if (isAccessKeySource(source)) return this.accessKeyWallet(address, source)
    return (
      this.#options.walletId ||
      this.wallets.get(address.toLowerCase()) ||
      (await this.resolveWallet(address, wallet))
    )
  }

  /** Resolve the pinned or address-matched wallet against the current account. */
  private async resolveWallet(
    address: string,
    wallet: WalletApi2 = this.#wallet
  ): Promise<string> {
    let wallets: Awaited<ReturnType<WalletApi2['listWallets']>>
    try {
      wallets = await wallet.listWallets()
    } catch (error) {
      if (
        error instanceof WaltIdWalletError &&
        error.code === 'hanko_token_not_accepted'
      )
        throw walletError(
          "Could not list the organisation's wallets",
          error,
          (t) => t
        )
      throw new CredentialPresentationError(
        `Could not list the organisation's wallets (${error instanceof Error ? error.message : String(error)}).`,
        undefined,
        'wallet-setup'
      )
    }

    const pinned = this.#options.walletId
    if (pinned) {
      if (!wallets.some((wallet) => wallet.walletId === pinned))
        throw new CredentialPresentationError(
          'The wallet account has no access to the configured walletId.',
          undefined,
          'wallet-setup'
        )
      return pinned
    }

    const own = wallets.find(
      (wallet) => wallet.address?.toLowerCase() === address.toLowerCase()
    )
    if (!own)
      throw new CredentialPresentationError(
        `The wallet account has no wallet for ${address}, the address the session is bound to. Link the address in the wallet, or pass the walletId of that address's wallet.`,
        undefined,
        'wallet-setup'
      )

    this.wallets.set(address.toLowerCase(), own.walletId)
    return own.walletId
  }

  /**
   * The wallet of an access token: the one it was issued for. Gets a token when needed (for
   * the consumer's address, unless `walletId` or `address` was pinned); the token must act
   * from `consumer`, and from a pinned `walletId`.
   */
  private async accessKeyWallet(
    consumer: string,
    source: AccountTokenSource
  ): Promise<string> {
    const keySource =
      source instanceof AccessKeyTokenSource ? source : undefined
    keySource?.preferAddress(consumer)
    try {
      await source.getToken()
    } catch (error) {
      if (
        keySource?.addressPreferred &&
        error instanceof WaltIdWalletError &&
        (error.code === 'wallet_not_in_scope' ||
          error.code === 'consumer_mismatch')
      )
        throw new CredentialPresentationError(
          `The access key ${keySource.keyId} has no wallet for ${consumer}, the address that signs the order. Order with the address of a wallet in the key's scope, or ask an admin to add the wallet of ${consumer} to the key.`,
          {
            code: 'consumer_mismatch',
            hint: defaultHint('consumer_mismatch')
          },
          'out-of-scope'
        )
      throw walletError(
        'Could not get an access token for the access key',
        error,
        (t) => t,
        true
      )
    }
    const actsFrom = source.address
    if (actsFrom && actsFrom.toLowerCase() !== consumer.toLowerCase())
      throw new CredentialPresentationError(
        `The access token acts from ${sanitize(actsFrom, 42, null)}, but the order is for ${consumer}. The wallet presents for its own address only: order with ${sanitize(actsFrom, 42, null)}, or leave address and walletId out so the token is asked for the consumer.`,
        {
          code: 'consumer_mismatch',
          hint: defaultHint('consumer_mismatch')
        },
        'out-of-scope'
      )
    const walletId = source.walletId
    if (!walletId)
      throw new CredentialPresentationError(
        'The access token names no wallet.',
        { code: 'wrong_endpoint' },
        'access-key'
      )
    if (this.#options.walletId && this.#options.walletId !== walletId)
      throw new CredentialPresentationError(
        `walletId ${this.#options.walletId} is not the wallet of the access token (${walletId}).`,
        { code: 'wallet_mismatch', hint: defaultHint('wallet_mismatch') },
        'out-of-scope'
      )
    return walletId
  }
}

/**
 * What is wrong with a preview, or `undefined`: a `response_uri` off the verifier host, a
 * credential offered for a query the node did not ask for, or `transaction_data` the node
 * did not attach for this consumer, asset and service.
 */
function requestProblem(
  preview: WalletApi2Preview,
  challenge: CredentialChallenge,
  verifierHost: string | undefined,
  allowInsecure: boolean
): string | undefined {
  if (preview.responseUri !== undefined) {
    const problem = presentationUrlProblem(
      preview.responseUri,
      'response_uri',
      allowInsecure
    )
    if (problem) return problem
  }
  if (verifierHost) {
    let responseHost: string | undefined
    try {
      responseHost = preview.responseUri
        ? new URL(preview.responseUri).host.toLowerCase()
        : undefined
    } catch {
      responseHost = undefined
    }
    if (responseHost !== verifierHost)
      return `The presentation would be posted to ${responseHost ?? 'no response_uri'}, not to the node's verifier (${verifierHost}).`
  }

  const asked = queryIds(challenge.dcql)
  if (asked) {
    const unasked = [
      ...preview.credentialOptions.map((option) => option.queryId),
      ...preview.credentialRequirements.flatMap((requirement) =>
        requirement.options.flat()
      )
    ].find((id) => !asked.has(id))
    if (unasked !== undefined)
      return `The presentation request asks for the credential query "${unasked.slice(0, 64)}", which the node's session does not.`
  }

  const sets = challenge.dcql?.credential_sets
  if (
    !preview.credentialRequirements.length &&
    sets !== undefined &&
    (!Array.isArray(sets) ||
      sets.length === 0 ||
      !sets.every(
        (set) =>
          set &&
          (set.required === undefined || typeof set.required === 'boolean') &&
          Array.isArray(set.options) &&
          set.options.length > 0 &&
          set.options.every(
            (option) =>
              Array.isArray(option) &&
              option.length > 0 &&
              option.every((id) => asked?.has(id))
          )
      ))
  )
    return 'The session has invalid DCQL credential sets.'

  for (const item of preview.transactionData) {
    const details = { ...(item.rawJson ?? {}), ...(item.details ?? {}) }
    if (item.type !== ASSET_ACCESS_TRANSACTION_DATA_TYPE)
      return `The presentation request carries transaction data of an unknown type (${String(item.type).slice(0, 100)}).`
    const consumer = details.consumer_address
    if (
      typeof consumer !== 'string' ||
      consumer.toLowerCase() !== challenge.consumerAddress.toLowerCase()
    )
      return `The presentation request is bound to another account (${String(consumer).slice(0, 42)}), not to ${challenge.consumerAddress}.`
    if (details.document_id !== challenge.asset.id)
      return 'The presentation request is bound to another asset.'
    if (details.service_id !== challenge.serviceId)
      return 'The presentation request is bound to another service.'
  }

  return undefined
}

/** The ids of a DCQL query's credential queries, or `undefined` without one. */
function queryIds(dcql: DcqlQuery | undefined): Set<string> | undefined {
  if (!dcql || !Array.isArray(dcql.credentials)) return undefined
  return new Set(
    dcql.credentials
      .map((credential) => credential?.id)
      .filter((id): id is string => typeof id === 'string')
  )
}

/** Why a selection cannot be presented, or `undefined`. */
function selectionProblem(
  selection: unknown,
  matches: Record<string, WalletApi2CredentialOption[]>
): string | undefined {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection))
    return 'onSelectCredentials must return credential ids by DCQL query id.'

  for (const [queryId, ids] of Object.entries(selection)) {
    const offered = Object.hasOwn(matches, queryId)
      ? matches[queryId]
      : undefined
    if (!offered || !Array.isArray(ids))
      return `onSelectCredentials chose credentials for "${queryId.slice(0, 64)}", for which the wallet offered none.`
    if (
      !ids.every((id) => offered.some((option) => option.credentialId === id))
    )
      return `onSelectCredentials chose a credential the wallet did not offer for "${queryId.slice(0, 64)}".`
    if (ids.length > 1 && !offered.some((option) => option.multiple))
      return `The query "${queryId.slice(0, 64)}" takes one credential.`
  }

  return undefined
}

/**
 * The default selection: every required combination satisfied with its first option the
 * wallet holds credentials for, the first match of each of its queries. When the preview
 * omits requirements, use the node's DCQL. Optional sets need explicit selection.
 */
function defaultSelection(
  preview: WalletApi2Preview,
  matches: Record<string, WalletApi2CredentialOption[]>,
  dcql: DcqlQuery | undefined
): { selection: CredentialSelection } | { missing: string[][] } {
  let requirements = preview.credentialRequirements
  if (!requirements.length && dcql) {
    requirements = dcql.credential_sets
      ? dcql.credential_sets.filter((set) => set.required !== false)
      : [{ options: [[...(queryIds(dcql) ?? [])]] }]
  }

  const selection: CredentialSelection = Object.create(null)
  const missing: string[][] = []

  for (const requirement of requirements) {
    const option = requirement.options.find((ids) =>
      ids.every((id) => matches[id]?.length)
    )
    if (!option) {
      missing.push(...requirement.options)
      continue
    }
    for (const id of option) selection[id] ??= [matches[id][0].credentialId]
  }

  return missing.length ? { missing } : { selection }
}

/** A wallet-api2 failure as a `CredentialPresentationError` (`wallet-failed`). */
function walletError(
  what: string,
  error: unknown,
  remove: (text: string) => string,
  accessToken = false
): CredentialPresentationError {
  if (error instanceof CredentialPresentationError) return error
  const message =
    error instanceof Error ? error.message : String(error ?? 'unknown error')
  const errorMessage = remove(
    sanitize(remove(message), MAX_PRESENTATION_ERROR_LENGTH, null)
  )
  const status = error instanceof WaltIdWalletError ? error.status : undefined
  const code = error instanceof WaltIdWalletError ? error.code : undefined
  const hint = error instanceof WaltIdWalletError ? error.hint : undefined
  const retryAfter =
    error instanceof WaltIdWalletError ? error.retryAfter : undefined

  const missingGrant = accessToken && code === 'credential_not_in_scope'
  return new CredentialPresentationError(
    `${what}: ${errorMessage}${missingGrant ? ` ${ACCESS_LIST_HINT}` : ''}`,
    {
      errorMessage,
      ...(status ? { status } : {}),
      ...(code ? { code } : {}),
      ...(hint
        ? { hint: remove(hint) }
        : missingGrant
          ? { hint: ACCESS_LIST_HINT }
          : accessToken && code && defaultHint(code)
            ? { hint: defaultHint(code) }
            : {}),
      ...(retryAfter !== undefined ? { retryAfter } : {})
    },
    // The gateway also returns hanko_token_not_accepted to a Bearer request.
    code && (accessToken || code === 'hanko_token_not_accepted')
      ? accessKeyCodeReason(code)
      : status === 401 || status === 403
        ? 'wallet-setup'
        : 'wallet-failed'
  )
}

/** How long a pre-flight answer is reused for the same token. */
const PREFLIGHT_TTL_MS = 60_000
