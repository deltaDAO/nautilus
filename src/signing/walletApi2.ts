/**
 * Signs the DDO credential with a key held in walt.id wallet-api2
 * (`POST /wallet/{walletId}/keys/{keyId}/sign`), as the pontusx market does. Scripts and CI
 * jobs use it with an org-issued access key whose scope allows signing DDOs (`sign_ddo`).
 *
 * For access tokens, wallet-api2's DDO gate signs DDO credentials only in the market's shape.
 * The top level holds `@context`, `id`, `type` (`['VerifiableCredential']`), `issuer`,
 * `version`, `credentialSubject` and `additionalDdos`, and nothing else. So the credential
 * carries none of the JWT claims `iss`, `sub` and `jti` that the other signers add.
 * `credentialSubject` holds only the DDO's own fields. `prepareDocument` gives the publish
 * flow that shape before it validates, so the flow signs the document it validated.
 *
 * With an access token, wallet-api2 signs only a DDO that the token's own address approved:
 * each request carries an EIP-191 address proof by the publisher, the chain signer whose
 * address is the token's (contract "DDO address proof"). The proof message is
 *
 *   Pontus-X DDO signing v1
 *   chainId: <credentialSubject.chainId>
 *   did: <the DDO's id>
 *   payloadSha256: <hex SHA-256 of the RFC 8785 (JCS) canonical JSON of the DDO credential>
 *   issuedAt: <ISO-8601 UTC, seconds>
 *
 * and every `additionalDdos` entry gets one more, in the same order, whose `payloadSha256`
 * is the SHA-256 of that entry's JCS, with that entry's own `did` and `chainId`.
 */
import { createHash, createPublicKey, verify } from 'node:crypto'
import type { Signer } from 'ethers'
import { compactVerify, type JWK } from 'jose'
import {
  AccessKeyTokenSource,
  type AccessKeyTokenSourceOptions,
  readAccessKeyEnv
} from '../identity/waltid/accessKey.js'
import { WaltIdWalletError } from '../identity/waltid/client.js'
import { defaultHint, quoteText } from '../identity/waltid/gatewayErrors.js'
import {
  type AccessKeyAccount,
  type DdoAddressProof,
  WalletApi2HttpClient,
  type WalletApi2TokenSource
} from '../identity/waltid/wallet2.js'
import { sanitize } from '../node/messages.js'
import { JWS_SIGNING_ALLOWANCE } from '../publish/envelope.js'
import { canonicalJson } from '../utils/jcs.js'
import { CREDENTIAL_TYPE } from './claims.js'
import type { DdoSigner, SignedCredential } from './vc.js'

/** The top-level fields wallet-api2 accepts in a DDO credential signed with an access token. */
export const WALLET_API2_DDO_FIELDS: readonly string[] = [
  '@context',
  'id',
  'type',
  'issuer',
  'version',
  'credentialSubject',
  'additionalDdos'
]

/** The `credentialSubject` fields it accepts. */
export const WALLET_API2_DDO_SUBJECT_FIELDS: readonly string[] = [
  'chainId',
  'nftAddress',
  'metadata',
  'services',
  'credentials',
  'license',
  'dataspace',
  'stats'
]

/** JWS algorithms a wallet-api2 key signs with. */
const JWS_ALGORITHMS = new Set([
  'ES256',
  'ES384',
  'ES512',
  'ES256K',
  'EdDSA',
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512'
])

const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

export interface WalletApi2VcSignerOptions {
  /**
   * The token source that authorizes the requests. Use an `AccessKeyTokenSource` with the
   * scope `sign_ddo` (`WalletApi2VcSigner.withAccessKey` makes one), or any
   * `WalletApi2TokenSource`. With a source that cannot tell its signing identity (a Hanko
   * token), pass `keyId`, `issuer`, `walletId` and `walletApi`.
   */
  tokenSource: WalletApi2TokenSource & {
    readonly scopes?: readonly string[]
    check?(signal?: AbortSignal): Promise<AccessKeyAccount>
  }
  /**
   * The wallet key to sign with (wallet-api2's key id). With an access key, it defaults to
   * the key that `GET auth/account` names (`signing.keyId`).
   */
  keyId?: string
  /**
   * The DID that issues the credential. It must be a DID of the key's wallet whose
   * verification methods include `keyId`'s key. With an access key, it defaults to
   * `signing.did` of `GET auth/account`. The organisation's did:web needs "present as the organisation" on
   * the key.
   */
  issuer?: string
  /**
   * Look up the public JWK authorised to issue credentials for the exact verification
   * method DID URL (the JWS kid). Use a trusted issuer document or pinned mapping.
   * Return undefined for an unknown or unauthorised method. Throw if the lookup fails.
   */
  resolveVerificationKey: (
    kid: string
  ) => JWK | undefined | Promise<JWK | undefined>
  /** Defaults to the token's wallet. */
  walletId?: string
  /**
   * The chain signer that publishes. With an access key it is required: it signs the DDO
   * address proof (EIP-191), and its address must be the token's address (the key's wallet).
   * Without a pinned `walletId` or `address` its address also picks the key's wallet.
   */
  signer?: Signer
  /** Defaults to the token source's gateway (`tokenSource.endpoint`). */
  walletApi?: string
  allowInsecureTransport?: boolean
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

/** What `WalletApi2VcSigner.withAccessKey` takes. */
export type WalletApi2VcSignerAccessKeyOptions = Omit<
  AccessKeyTokenSourceOptions,
  'scopes'
> &
  Pick<
    WalletApi2VcSignerOptions,
    'keyId' | 'issuer' | 'resolveVerificationKey' | 'signer'
  >

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether two JSON values are equal, key order aside. */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b))
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((entry, i) => jsonEqual(entry, b[i]))
    )
  if (isPlainObject(a) || isPlainObject(b)) {
    if (!isPlainObject(a) || !isPlainObject(b)) return false
    const keys = Object.keys(a)
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]))
    )
  }
  return a === b
}

/** The JSON text of a base64url JWS part. */
function decodeText(part: string): string {
  return Buffer.from(part, 'base64url').toString('utf8')
}

/**
 * Whether JSON `text` has an object with the same key twice. `JSON.parse` keeps the last
 * one silently, so a JWS could carry a payload another parser reads differently.
 */
function hasDuplicateKeys(text: string): boolean {
  const frames: { object: boolean; keys: Set<string>; expectKey: boolean }[] =
    []
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const top = frames.at(-1)
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      if (top?.object && top.expectKey) {
        let key: string
        try {
          key = JSON.parse(text.slice(i, j + 1))
        } catch {
          return true
        }
        if (top.keys.has(key)) return true
        top.keys.add(key)
        top.expectKey = false
      }
      i = j
    } else if (c === '{')
      frames.push({ object: true, keys: new Set(), expectKey: true })
    else if (c === '[')
      frames.push({ object: false, keys: new Set(), expectKey: false })
    else if (c === '}' || c === ']') frames.pop()
    else if (c === ',' && top?.object) top.expectKey = true
  }
  return false
}

/**
 * `payloadSha256` of a DDO address proof: the lowercase hex SHA-256 of the RFC 8785 (JCS)
 * canonical JSON of `value` (the DDO credential without the proof members, or one
 * `additionalDdos` entry). Throws for a value JCS cannot write.
 */
export function ddoProofPayloadSha256(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
}

/**
 * The `did` and `chainId` an `additionalDdos` entry's proof names: the entry's own (`id`, and
 * `credentialSubject.chainId` or `chainId`), each falling back to the asset's when the entry
 * has none (the market's entries are `{ type, data }`).
 */
function additionalDdoIdentity(
  entry: unknown,
  asset: { did: string; chainId: number }
): { did: string; chainId: number } {
  if (!isPlainObject(entry)) return asset
  const subject = isPlainObject(entry.credentialSubject)
    ? entry.credentialSubject
    : {}
  const chainId = subject.chainId ?? entry.chainId
  return {
    did:
      typeof entry.id === 'string' && entry.id.startsWith('did:')
        ? entry.id
        : asset.did,
    chainId:
      typeof chainId === 'number' &&
      Number.isSafeInteger(chainId) &&
      chainId > 0
        ? chainId
        : asset.chainId
  }
}

/**
 * The text of a DDO address proof (contract "DDO address proof"): five lines joined by
 * `\n`, without a trailing newline.
 */
export function ddoAddressProofMessage(fields: {
  chainId: number
  did: string
  payloadSha256: string
  issuedAt: string
}): string {
  return [
    'Pontus-X DDO signing v1',
    `chainId: ${fields.chainId}`,
    `did: ${fields.did}`,
    `payloadSha256: ${fields.payloadSha256}`,
    `issuedAt: ${fields.issuedAt}`
  ].join('\n')
}

/** The header members wallet-api2 writes; anything else (`crit`, `b64`, `jwk`) is refused. */
const HEADER_MEMBERS = new Set(['alg', 'kid', 'typ'])

function signingError(message: string, hint: string): WaltIdWalletError {
  return new WaltIdWalletError('keys/sign', message, undefined, {
    code: 'signature_invalid',
    hint
  })
}

/** Signs DDOs with a wallet-api2 key, authenticated by an access key (or another token source). */
export class WalletApi2VcSigner implements DdoSigner {
  /**
   * Creates a signer for an org-issued access key. The signer gets its own token source with
   * the scope `sign_ddo`, so its token is separate from the presenting one. It takes the
   * signing key and issuer DID from `GET auth/account` unless you give `keyId` and `issuer`.
   * Call `check()` or `revoke()` on `signer.tokenSource`.
   */
  static withAccessKey(
    options: WalletApi2VcSignerAccessKeyOptions
  ): WalletApi2VcSigner & { readonly tokenSource: AccessKeyTokenSource } {
    const {
      keyId,
      issuer,
      resolveVerificationKey,
      signer,
      walletId,
      ...source
    } = options
    const tokenSource = new AccessKeyTokenSource({
      ...source,
      walletId,
      scopes: ['sign_ddo']
    })
    const vcSigner = new WalletApi2VcSigner({
      tokenSource,
      keyId,
      issuer,
      resolveVerificationKey,
      walletId,
      signer,
      allowInsecureTransport: options.allowInsecureTransport,
      timeoutMs: options.timeoutMs,
      fetchImpl: options.fetchImpl
    })
    return vcSigner as WalletApi2VcSigner & {
      readonly tokenSource: AccessKeyTokenSource
    }
  }

  /**
   * Calls `withAccessKey` with the key from `PONTUSX_ACCESS_KEY` (or the file in
   * `PONTUSX_ACCESS_KEY_FILE`) and the wallet UI from `PONTUSX_WALLET_URL`, or from `env`.
   */
  static fromEnv(
    options: Omit<
      WalletApi2VcSignerAccessKeyOptions,
      'gateway' | 'accessKey' | 'accessKeyFile'
    > & {
      env?: Record<string, string | undefined>
    }
  ): WalletApi2VcSigner & { readonly tokenSource: AccessKeyTokenSource } {
    const { env, ...rest } = options
    return WalletApi2VcSigner.withAccessKey({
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
  readonly tokenSource: WalletApi2VcSignerOptions['tokenSource']
  readonly #options: WalletApi2VcSignerOptions
  readonly #client: WalletApi2HttpClient
  /** The chain signer that signs the address proof and picks the wallet. */
  readonly #publisher?: Signer
  /** The key id and issuer, once known (options, or `auth/account`). */
  #identity?: {
    keyId: string
    issuer: string
    walletId?: string
    /** The token's address, which must sign the address proof. */
    address?: string
  }

  constructor(options: WalletApi2VcSignerOptions) {
    if (!options?.tokenSource)
      throw new Error('WalletApi2VcSigner needs a token source (tokenSource).')
    const canCheck = typeof options.tokenSource.check === 'function'
    if (
      options.keyId !== undefined &&
      (typeof options.keyId !== 'string' || !options.keyId)
    )
      throw new Error('WalletApi2VcSigner: keyId must be a non-empty string.')
    if (
      options.issuer !== undefined &&
      (typeof options.issuer !== 'string' || !options.issuer.startsWith('did:'))
    )
      throw new Error('WalletApi2VcSigner: issuer must be a DID.')
    if (!canCheck && (!options.keyId || !options.issuer))
      throw new Error(
        'WalletApi2VcSigner needs keyId and issuer with a token source that is not an access key.'
      )
    if (typeof options.resolveVerificationKey !== 'function')
      throw new Error(
        'WalletApi2VcSigner needs a trusted resolveVerificationKey.'
      )
    const walletApi = options.walletApi ?? options.tokenSource.endpoint
    if (!walletApi)
      throw new Error(
        'WalletApi2VcSigner needs walletApi for a token source that names no gateway.'
      )
    if (
      options.signer !== undefined &&
      typeof options.signer?.getAddress !== 'function'
    )
      throw new Error(
        'WalletApi2VcSigner: signer must be an ethers Signer (the chain signer that publishes).'
      )
    this.tokenSource = options.tokenSource
    this.#options = options
    this.#publisher = options.signer
    this.#client = new WalletApi2HttpClient({
      apiUrl: walletApi,
      token: options.tokenSource,
      allowInsecureTransport: options.allowInsecureTransport,
      timeoutMs: options.timeoutMs,
      fetchImpl: options.fetchImpl
    })
    if (options.keyId && options.issuer && !canCheck)
      this.#identity = { keyId: options.keyId, issuer: options.issuer }
  }

  /** What a log line shows: never a token or the key. */
  toJSON(): Record<string, unknown> {
    return {
      keyId: this.#identity?.keyId ?? this.#options.keyId,
      issuer: this.#identity?.issuer ?? this.#options.issuer,
      tokenSource:
        this.tokenSource instanceof AccessKeyTokenSource
          ? this.tokenSource.toJSON()
          : undefined
    }
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `WalletApi2VcSigner ${JSON.stringify(this.toJSON())}`
  }

  /**
   * Returns the issuer DID. With an access key, it also runs the pre-flight. It asks
   * `GET auth/account` whether the key may sign DDOs, with which wallet key and DID, and as
   * the organisation's did:web; and it checks that the chain signer is the token's address,
   * which signs the address proof. So a key or a setup that cannot sign fails before publish
   * mints anything.
   */
  async getIssuer(): Promise<string> {
    return (await this.identity()).issuer
  }

  /** The chain signer's address; a failing signer is `signer_failed`. */
  private async publisherAddress(): Promise<string> {
    const publisher = this.#publisher
    if (!publisher)
      throw new WaltIdWalletError(
        'keys/sign',
        'Signing with an access key needs the chain signer that publishes: it signs the DDO address proof.',
        undefined,
        {
          code: 'signer_failed',
          hint: 'Developer: pass signer (the chain signer that publishes) to WalletApi2VcSigner.withAccessKey or fromEnv.'
        }
      )
    try {
      return await publisher.getAddress()
    } catch (error) {
      throw new WaltIdWalletError(
        'keys/sign',
        `the chain signer could not give its address (${error instanceof Error ? sanitize(error.message, 200, null) : 'unknown error'})`,
        undefined,
        { code: 'signer_failed', hint: defaultHint('signer_failed') }
      )
    }
  }

  /** Refuses a chain signer that is not the token's address: its proof would be refused. */
  private assertPublisher(publisher: string, address: string): void {
    if (publisher.toLowerCase() !== address.toLowerCase())
      throw new WaltIdWalletError(
        'keys/sign',
        `The chain signer ${sanitize(publisher, 42, null)} is not the address of the access token (${sanitize(address, 42, null)}); wallet-api2 accepts the DDO address proof only from the token's address.`,
        undefined,
        {
          code: 'signer_failed',
          hint: "Developer: publish with the wallet's address (the account the key's wallet belongs to), or pin that wallet's address."
        }
      )
  }

  /** The key id, issuer and wallet to sign with, checked against the key's grant. */
  private async identity(): Promise<{
    keyId: string
    issuer: string
    walletId?: string
    address?: string
  }> {
    this.assertRequestedScope()
    const source = this.tokenSource
    if (typeof source.check !== 'function') {
      const identity = this.#identity
      if (!identity) throw new Error('unreachable: identity without check()')
      return identity
    }
    const publisher = await this.publisherAddress()
    if (source instanceof AccessKeyTokenSource) source.preferAddress(publisher)
    const account = await source.check()
    if (!account.ddoSigning || !account.scopes.includes('sign_ddo'))
      throw this.scopeError(account.ddoSigning)
    const issuer = this.#options.issuer ?? account.signing?.did
    const keyId = this.#options.keyId ?? account.signing?.keyId
    if (!issuer || !keyId)
      throw new WaltIdWalletError(
        'keys/sign',
        'The access key names no signing key and DID (auth/account has no signing), and none were given.',
        undefined,
        {
          code: 'ddo_signing_disabled',
          hint: 'Admin: check that the key may sign DDOs and that its wallet has a signing key; developer: or pass keyId and issuer.'
        }
      )
    // wallet-api2 refuses every did:web issuer without "present as the organisation", the
    // key's own default DID included.
    if (issuer.startsWith('did:web:') && !account.presentAsOrg)
      throw new WaltIdWalletError(
        'keys/sign',
        `Signing as ${sanitize(issuer, 200, null)} requires "present as the organisation" on the access key.`,
        undefined,
        {
          code: 'did_web_holder_disabled',
          hint: defaultHint('did_web_holder_disabled')
        }
      )
    const walletId =
      this.#options.walletId ?? source.walletId ?? account.walletId
    if (walletId !== account.walletId)
      throw new WaltIdWalletError(
        'keys/sign',
        'The signing wallet must be the wallet of the access token.',
        undefined,
        { code: 'wallet_mismatch', hint: defaultHint('wallet_mismatch') }
      )
    this.assertPublisher(publisher, account.address)
    this.#identity = {
      keyId,
      issuer,
      walletId: account.walletId,
      address: account.address
    }
    return this.#identity
  }

  private assertRequestedScope(): void {
    const scopes = this.tokenSource.scopes
    if (scopes && !scopes.includes('sign_ddo')) throw this.scopeError(true)
  }

  private scopeError(ddoSigning: boolean): WaltIdWalletError {
    return new WaltIdWalletError(
      'keys/sign',
      'Signing DDOs requires the scope sign_ddo and DDO signing allowed on the access key.',
      undefined,
      {
        code: ddoSigning ? 'scope_not_enabled' : 'ddo_signing_disabled',
        hint: 'Developer: use WalletApi2VcSigner.withAccessKey (it asks for the scope sign_ddo); admin: allow "sign DDOs" on the key (Wallet UI → Access keys).'
      }
    )
  }

  /**
   * Returns `ddo` with only the fields wallet-api2 signs. It leaves out the other top-level
   * fields (indexer data) and the `credentialSubject` fields outside its list (`id` and
   * `version`, which the node does not need).
   */
  prepareDocument(ddo: Record<string, unknown>): Record<string, unknown> {
    const shaped: Record<string, unknown> = {}
    for (const key of WALLET_API2_DDO_FIELDS)
      if (Object.hasOwn(ddo, key) && ddo[key] !== undefined)
        shaped[key] = ddo[key]
    // sign() sends this type; the document that is validated and returned has it too.
    shaped.type = [...CREDENTIAL_TYPE]
    if (isPlainObject(ddo.credentialSubject)) {
      const subject: Record<string, unknown> = {}
      for (const key of WALLET_API2_DDO_SUBJECT_FIELDS)
        if (
          Object.hasOwn(ddo.credentialSubject, key) &&
          ddo.credentialSubject[key] !== undefined
        )
          subject[key] = ddo.credentialSubject[key]
      shaped.credentialSubject = subject
    }
    return shaped
  }

  async sign(ddo: Record<string, unknown>): Promise<SignedCredential> {
    const extra = Object.keys(ddo).filter(
      (key) => !WALLET_API2_DDO_FIELDS.includes(key) && ddo[key] !== undefined
    )
    const subject = isPlainObject(ddo.credentialSubject)
      ? ddo.credentialSubject
      : undefined
    const extraSubject = subject
      ? Object.keys(subject).filter(
          (key) =>
            !WALLET_API2_DDO_SUBJECT_FIELDS.includes(key) &&
            subject[key] !== undefined
        )
      : []
    if (extra.length || extraSubject.length)
      throw new WaltIdWalletError(
        'keys/sign',
        `wallet-api2 signs only the DDO fields ${WALLET_API2_DDO_FIELDS.join(', ')} (credentialSubject: ${WALLET_API2_DDO_SUBJECT_FIELDS.join(', ')}); this DDO also has ${[...extra, ...extraSubject.map((key) => `credentialSubject.${key}`)].join(', ')}. Pass it through prepareDocument() first (publish and edit do).`,
        undefined,
        {
          code: 'not_a_ddo',
          hint: 'Developer: sign through publish() or edit(), or call prepareDocument() before sign().'
        }
      )

    this.assertRequestedScope()
    const identity = this.#identity ?? (await this.identity())
    const { issuer, keyId } = identity

    const declared = ddo.issuer
    if (typeof declared === 'string' && declared && declared !== issuer)
      throw new WaltIdWalletError(
        'keys/sign',
        `The DDO declares issuer ${quoteText(declared, 200)} but it is being signed by "${issuer}". Either remove setIssuer(), or sign with the identity you declared.`,
        undefined,
        {
          code: 'issuer_mismatch',
          hint: 'Developer: make setIssuer() and the signer issuer the same DID.'
        }
      )

    // Freeze the JSON value we send and compare, including omission of optional fields.
    const credential = JSON.parse(
      JSON.stringify({
        ...ddo,
        type: [...CREDENTIAL_TYPE],
        issuer
      })
    ) as Record<string, unknown>

    let walletId = this.#options.walletId ?? identity.walletId
    if (!walletId) {
      await this.tokenSource.getToken()
      walletId = this.tokenSource.walletId
    }
    if (!walletId)
      throw new WaltIdWalletError(
        'keys/sign',
        'the token source names no wallet; pass walletId',
        undefined,
        { code: 'invalid_request', hint: 'Developer: pass walletId.' }
      )

    const proofs =
      typeof this.tokenSource.check === 'function'
        ? await this.addressProofs(credential, identity.address)
        : undefined
    const jws = await this.#client.signDdo(
      walletId,
      keyId,
      credential,
      undefined,
      proofs
    )
    await this.assertJws(jws, credential, issuer)
    return { jwt: jws, issuer }
  }

  /**
   * The DDO address proof of `credential` and of each of its `additionalDdos`, signed by the
   * chain signer (EIP-191), which must be the token's `address`.
   */
  private async addressProofs(
    credential: Record<string, unknown>,
    address: string | undefined
  ): Promise<{
    addressProof: DdoAddressProof
    additionalProofs?: DdoAddressProof[]
  }> {
    const publisher = await this.publisherAddress()
    if (address !== undefined) this.assertPublisher(publisher, address)
    const subject = isPlainObject(credential.credentialSubject)
      ? credential.credentialSubject
      : {}
    const chainId = subject.chainId
    const did = credential.id
    if (
      typeof did !== 'string' ||
      !did.startsWith('did:') ||
      typeof chainId !== 'number' ||
      !Number.isSafeInteger(chainId) ||
      chainId <= 0
    )
      throw new WaltIdWalletError(
        'keys/sign',
        'The DDO needs its asset DID (id) and credentialSubject.chainId for the address proof.',
        undefined,
        {
          code: 'not_a_ddo',
          hint: 'Developer: sign through publish() or edit(), which set both.'
        }
      )
    const issuedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    const proof = async (
      payload: unknown,
      of: { did: string; chainId: number }
    ): Promise<DdoAddressProof> => {
      let payloadSha256: string
      try {
        payloadSha256 = ddoProofPayloadSha256(payload)
      } catch (error) {
        throw new WaltIdWalletError(
          'keys/sign',
          `The DDO has no canonical JSON form for the address proof (${error instanceof Error ? sanitize(error.message, 200, null) : 'unknown error'}).`,
          undefined,
          {
            code: 'not_a_ddo',
            hint: 'Developer: the DDO must hold JSON values only (no NaN, Infinity, bigint or lone surrogates).'
          }
        )
      }
      const message = ddoAddressProofMessage({ ...of, payloadSha256, issuedAt })
      let signature: string
      try {
        signature = await (this.#publisher as Signer).signMessage(message)
      } catch (error) {
        throw new WaltIdWalletError(
          'keys/sign',
          `the chain signer could not sign the DDO address proof (${error instanceof Error ? sanitize(error.message, 200, null) : 'unknown error'})`,
          undefined,
          { code: 'signer_failed', hint: defaultHint('signer_failed') }
        )
      }
      return { message, signature }
    }
    const additional = Array.isArray(credential.additionalDdos)
      ? credential.additionalDdos
      : []
    const addressProof = await proof(credential, { did, chainId })
    const additionalProofs: DdoAddressProof[] = []
    for (const entry of additional)
      additionalProofs.push(
        await proof(entry, additionalDdoIdentity(entry, { did, chainId }))
      )
    return {
      addressProof,
      ...(additionalProofs.length ? { additionalProofs } : {})
    }
  }

  /**
   * The answer must be a compact JWS of exactly `credential`: a header of `alg` (a JOSE
   * signature algorithm), `kid` (a verification method of the issuer) and `typ` only, and
   * a payload without duplicate keys that equals the credential.
   */
  private async assertJws(
    jws: string,
    credential: Record<string, unknown>,
    issuer: string
  ): Promise<void> {
    const operator =
      'Report it to the wallet operators: wallet-api2 answered something it does not sign.'
    if (!COMPACT_JWS.test(jws))
      throw signingError(
        'wallet-api2 returned no compact JWS for the DDO.',
        operator
      )
    const [headerPart, payloadPart, signaturePart] = jws.split('.')
    let header: unknown
    let payload: unknown
    let headerText: string
    let payloadText: string
    try {
      headerText = decodeText(headerPart)
      payloadText = decodeText(payloadPart)
      header = JSON.parse(headerText)
      payload = JSON.parse(payloadText)
    } catch {
      throw signingError(
        'wallet-api2 returned a JWS that does not decode.',
        operator
      )
    }
    if (hasDuplicateKeys(headerText) || hasDuplicateKeys(payloadText))
      throw signingError(
        'wallet-api2 returned a JWS with a duplicate key.',
        operator
      )
    if (
      !isPlainObject(header) ||
      Object.keys(header).some((key) => !HEADER_MEMBERS.has(key))
    )
      throw signingError(
        'wallet-api2 returned a JWS whose header has members other than alg, kid and typ.',
        operator
      )
    if (typeof header.alg !== 'string' || !JWS_ALGORITHMS.has(header.alg))
      throw signingError(
        `wallet-api2 returned a JWS with the algorithm ${sanitize(String(header.alg), 20, null)}, not a JOSE signature algorithm.`,
        operator
      )
    if (
      typeof header.kid !== 'string' ||
      !header.kid.startsWith(`${issuer}#`) ||
      header.kid.length === issuer.length + 1
    )
      throw signingError(
        `wallet-api2 signed with ${typeof header.kid === 'string' ? quoteText(header.kid, 200) : 'no key id'}, not with a verification method of ${issuer}.`,
        `Developer: use a keyId whose key is a verification method of ${issuer}; admin: check the issuer DID's document in the wallet.`
      )
    if (!jsonEqual(payload, credential))
      throw signingError(
        'wallet-api2 signed a document other than the DDO credential it was sent.',
        operator
      )
    const overhead = jws.length - payloadPart.length
    if (overhead > JWS_SIGNING_ALLOWANCE)
      throw signingError(
        `wallet-api2's JWS header and signature take ${overhead} characters, more than the ${JWS_SIGNING_ALLOWANCE} nautilus allows for them when it sizes the envelope.`,
        'Developer: sign with a key whose signatures are shorter (an EC or a smaller RSA key), or a shorter key id.'
      )

    const signature = Buffer.from(signaturePart, 'base64url')
    if (signature.toString('base64url') !== signaturePart)
      throw signingError(
        'wallet-api2 returned an invalid base64url signature.',
        operator
      )

    let key: JWK | undefined
    try {
      key = await this.#options.resolveVerificationKey(header.kid)
    } catch {
      throw new WaltIdWalletError(
        'keys/sign',
        "The lookup for the issuer's verification key failed.",
        undefined,
        {
          code: 'verification_key_lookup_failed',
          hint: 'Developer: check the verification key resolver and retry if the failure was temporary.'
        }
      )
    }

    try {
      if (!key) throw new Error()
      if (header.alg === 'ES256K') {
        // WebCrypto (and jose) do not support secp256k1.
        if (
          signature.length !== 64 ||
          key.kty !== 'EC' ||
          key.crv !== 'secp256k1' ||
          key.d !== undefined ||
          (key.alg !== undefined && key.alg !== 'ES256K') ||
          (key.use !== undefined && key.use !== 'sig') ||
          (key.key_ops !== undefined &&
            !(Array.isArray(key.key_ops) && key.key_ops.includes('verify')))
        )
          throw new Error()
        const valid = verify(
          'sha256',
          Buffer.from(`${headerPart}.${payloadPart}`, 'ascii'),
          {
            key: createPublicKey({ key, format: 'jwk' }),
            dsaEncoding: 'ieee-p1363'
          },
          signature
        )
        if (!valid) throw new Error()
      } else {
        await compactVerify(jws, key, { algorithms: [header.alg] })
      }
    } catch {
      throw signingError(
        "The DDO signature could not be verified with the issuer's verification method.",
        'Developer: check that resolveVerificationKey returns the trusted public key for the exact kid. Admin: check the issuer DID and wallet signing key.'
      )
    }
  }
}
