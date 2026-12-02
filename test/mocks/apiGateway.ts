/**
 * A mock of the wallet UI's API gateway in front of wallet-api2, implementing the access-key
 * API of wallet-api2 (deltaDAO/pontusx-identity): the token endpoint (form or JSON body,
 * the key's form and checksum, its state, `resource`, scope, wallet selection and the DPoP
 * proof), revocation of a token or of the key, and the routes an access token may call,
 * checking every DPoP proof with jose as wallet-api2's `DpopVerifier` does. Refusals use
 * wallet-api2's shapes and statuses. Written without the code under test (its own CRC-32
 * and base62), so a format mistake in nautilus shows up as `invalid_client`.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { crc32 } from 'node:zlib'
import { verifyMessage, Wallet } from 'ethers'
import {
  CompactSign,
  calculateJwkThumbprint,
  decodeProtectedHeader,
  EmbeddedJWK,
  exportJWK,
  generateKeyPair,
  type JWK,
  jwtVerify
} from 'jose'
import { expect, vi } from 'vitest'
import type { CredentialChallenge } from '../../src/identity/CredentialProvider.js'
import { WalletApi2CredentialProvider } from '../../src/identity/WalletApi2Provider.js'
import type { OceanNodeClient } from '../../src/node/OceanNodeClient.js'
import { getAssetFixture } from '../fixtures/Asset.js'

export const WALLET_URL = 'https://wallet.test.invalid'
export const GATEWAY = `${WALLET_URL}/api/gateway`
/** anvil account 1: a well-known test key, holds nothing. */
export const KEY =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
export const ADDRESS = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
/** anvil account 2. */
export const OTHER_ADDRESS = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'
export const NODE = 'https://node.test.invalid'
export const VERIFIER_HOST = 'verifier.test.invalid'
export const SESSION = 'a1b2c3d4e5f6a7b8c9d0'
export const REQUEST_URI = `openid4vp://authorize?client_id=x509_san_dns%3A${VERIFIER_HOST}&request_uri=${encodeURIComponent(`https://${VERIFIER_HOST}/verification-session/${SESSION}/request`)}`
export const ISSUER = 'did:web:org.test'
export const ORG = 'org-1'
export const KEY_ID_PART = 'abcdefghijklmnop'
export const KEY_ID = `ak_${KEY_ID_PART}`

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

function base62(bytes: number): string {
  return Array.from(randomBytes(bytes), (b) => BASE62[b % 62]).join('')
}

/** CRC-32 of the text as 6 base62 characters, most significant first. */
export function checksum(text: string): string {
  let value = crc32(Buffer.from(text, 'utf8'))
  let out = ''
  for (let i = 0; i < 6; i++) {
    out = BASE62[value % 62] + out
    value = Math.floor(value / 62)
  }
  return out
}

/** A well-formed access key for `id` (16 base32 characters). */
export function makeAccessKey(id = KEY_ID_PART, secret = base62(43)): string {
  const body = `pxk_${id}_${secret}`
  return `${body}${checksum(body)}`
}

/** The access key the mock knows by default. */
export const ACCESS_KEY = makeAccessKey()

export function signer() {
  return new Wallet(KEY)
}

export const b64url = (data: string | Buffer) =>
  Buffer.from(data).toString('base64url')
export const sha256url = (text: string) =>
  createHash('sha256').update(text).digest('base64url')

export const json = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  })

const TOKEN_STATUS: Record<string, number> = {
  invalid_request: 400,
  unsupported_grant_type: 400,
  invalid_scope: 400,
  invalid_target: 400,
  dpop_invalid: 400,
  wallet_not_in_scope: 400,
  wallet_required: 400,
  invalid_client: 401,
  rate_limited: 429,
  access_keys_unavailable: 503
}

/** The token endpoint's RFC 6749 refusal `{ error, error_description, hint }`. */
export function oauthRefusal(
  code: string,
  status = TOKEN_STATUS[code] ?? 403,
  headers: Record<string, string> = {}
) {
  return json(
    status,
    {
      error: code,
      error_description: `refused: ${code}`,
      hint: `Admin or developer: fix ${code}.`
    },
    { 'cache-control': 'no-store', ...headers }
  )
}

/** A wallet route's refusal `{ error, message, hint }`, with wallet-api2's status. */
export function refusal(
  code: string,
  status = codeStatus(code),
  headers: Record<string, string> = {}
) {
  return json(
    status,
    {
      error: code,
      message: `refused: ${code}`,
      hint: `Admin or developer: fix ${code}.`
    },
    status === 401
      ? {
          'www-authenticate': `DPoP error="${code === 'dpop_invalid' ? 'invalid_dpop_proof' : 'invalid_token'}"`,
          ...headers
        }
      : headers
  )
}

export function codeStatus(code: string): number {
  if (
    [
      'token_invalid',
      'token_expired',
      'dpop_invalid',
      'dpop_required',
      'access_key_not_accepted_here'
    ].includes(code)
  )
    return 401
  if (code === 'rate_limited') return 429
  if (code === 'handle_evicted') return 410
  if (code === 'not_found') return 404
  return 403
}

/**
 * The DDO a sign request asks to sign, as wallet-api2 reads it: the posted JSON without the
 * address proofs (`addressProof`, `additionalProofs`), as JSON text. This is the payload the
 * JWS signs and `payloadSha256` names.
 */
export function ddoPayload(body: string): string {
  const { addressProof, additionalProofs, ...ddo } = JSON.parse(body)
  return JSON.stringify(ddo)
}

/**
 * RFC 8785 (JCS) from the `canonicalize` package (the reference implementation), not from
 * the code under test. It is CommonJS whose typings claim a default export, so it is loaded
 * with require.
 */
const canonicalize = createRequire(import.meta.url)('canonicalize') as (
  value: unknown
) => string

/** The lowercase hex SHA-256 of the JCS of `value`, as wallet-api2 computes payloadSha256. */
export const jcsSha256 = (value: unknown) =>
  createHash('sha256').update(canonicalize(value), 'utf8').digest('hex')

/**
 * Why a sign request's address proofs fail wallet-api2's checks,
 * written without the code under test; `undefined` when they pass. `address` is the
 * token's address.
 */
export function addressProofProblem(
  body: string,
  address: string,
  now = Date.now()
): string | undefined {
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(body)
  } catch {
    return 'not JSON'
  }
  const { addressProof, additionalProofs, ...ddo } = parsed
  const subject = ddo.credentialSubject as Record<string, unknown> | undefined
  const check = (
    proof: unknown,
    payload: unknown,
    of: { did: unknown; chainId: unknown }
  ): string | undefined => {
    const { message, signature } = (proof ?? {}) as Record<string, unknown>
    if (typeof message !== 'string' || typeof signature !== 'string')
      return 'no proof'
    const match =
      /^Pontus-X DDO signing v1\nchainId: (\d+)\ndid: (\S+)\npayloadSha256: ([0-9a-f]{64})\nissuedAt: (\S+)$/.exec(
        message
      )
    if (!match) return 'message shape'
    const [, chainId, did, digest, issuedAt] = match
    if (Number(chainId) !== of.chainId) return 'chainId'
    if (did !== of.did) return 'did'
    if (digest !== jcsSha256(payload)) return 'payloadSha256'
    const at = Date.parse(issuedAt)
    if (!/Z$/.test(issuedAt) || !Number.isFinite(at)) return 'issuedAt'
    if (Math.abs(at - now) > 5 * 60_000) return 'issuedAt window'
    let signer: string
    try {
      signer = verifyMessage(message, signature)
    } catch {
      return 'signature'
    }
    if (signer.toLowerCase() !== address.toLowerCase()) return 'signer'
    return undefined
  }
  const asset = { did: ddo.id, chainId: subject?.chainId }
  const main = check(addressProof, ddo, asset)
  if (main) return main
  const additional = Array.isArray(ddo.additionalDdos) ? ddo.additionalDdos : []
  const proofs = additionalProofs === undefined ? [] : additionalProofs
  if (!Array.isArray(proofs) || proofs.length !== additional.length)
    return 'additionalProofs count'
  for (let i = 0; i < additional.length; i++) {
    // An entry's own id and chain id when it has them, otherwise the asset's
    const entry = additional[i] as Record<string, unknown>
    const entrySubject = entry?.credentialSubject as
      | Record<string, unknown>
      | undefined
    const problem = check(proofs[i], entry, {
      did: typeof entry?.id === 'string' ? entry.id : asset.did,
      chainId: entrySubject?.chainId ?? entry?.chainId ?? asset.chainId
    })
    if (problem) return `additionalProofs[${i}] ${problem}`
  }
  return undefined
}

export interface Call {
  path: string
  method: string
  headers: Headers
  body: string
}

export interface KeyScope {
  wallets: { walletId: string; address: string }[]
  actions: string[]
  credentialIds: string[]
  presentAsOrg: boolean
  ddoSigning: boolean
  unboundRequests: boolean
  signing?: { keyId: string; did: string }
}

export interface GatewayOptions {
  /** Answers a call before the default handling (after the token checks of wallet calls). */
  handle?: (
    call: Call,
    count: number
  ) => Response | undefined | Promise<Response | undefined>
  /** Default 600. */
  expiresIn?: number
  /** Overrides of the default key scope. */
  scope?: Partial<KeyScope>
  /** `key_revoked`, `key_expired`, … at the token endpoint. */
  keyState?: string
  organization?: string
  /** The `resource` wallet-api2 expects. Default `GATEWAY`. */
  resource?: string
  /**
   * The answer of `GET wallet/{walletId}/credentials` (scope `read_credentials`). Default:
   * one metadata entry per credential in the key's scope, without subject and label.
   */
  credentials?: unknown
}

/** The mock gateway: `fetchImpl` and what it saw. */
export function mockGateway(options: GatewayOptions = {}) {
  const calls: Call[] = []
  const signingMethod = `${ISSUER}#key-1`
  let signingKeys: ReturnType<typeof generateKeyPair> | undefined
  const getSigningKeys = () => (signingKeys ??= generateKeyPair('ES256'))
  async function resolveVerificationKey(kid: string) {
    return kid === signingMethod
      ? exportJWK((await getSigningKeys()).publicKey)
      : undefined
  }
  const scope: KeyScope = {
    wallets: [{ walletId: 'w-key', address: ADDRESS.toLowerCase() }],
    actions: ['present'],
    credentialIds: ['cred-1'],
    presentAsOrg: false,
    ddoSigning: false,
    unboundRequests: false,
    ...options.scope
  }
  const keys = new Map<string, { id: string; state?: string }>([
    [ACCESS_KEY, { id: KEY_ID, state: options.keyState }]
  ])
  /** Live tokens: their DPoP key thumbprint, wallet and scopes. */
  const tokens = new Map<
    string,
    { jkt: string; wallet: KeyScope['wallets'][number]; scopes: string[] }
  >()
  const proofs: string[] = []
  const jtis = new Set<string>()
  const problems: string[] = []
  /** Token request bodies, as the gateway read them (never logged by nautilus). */
  const tokenRequests: URLSearchParams[] = []
  /** Tokens revoked with auth/access-key/revoke or auth/logout. */
  const revoked: string[] = []
  const revokedKeys: string[] = []
  const counts = new Map<string, number>()

  async function checkProof(
    proof: string | null,
    method: string,
    htu: string,
    token: string | undefined,
    jkt?: string
  ): Promise<{ problem?: string; jkt?: string }> {
    if (!proof) return { problem: 'no proof' }
    proofs.push(proof)
    const header = decodeProtectedHeader(proof)
    if (header.typ !== 'dpop+jwt' || header.alg !== 'ES256')
      return { problem: 'header' }
    const jwk = header.jwk as JWK
    if (jwk?.kty !== 'EC' || jwk.crv !== 'P-256' || 'd' in jwk)
      return { problem: 'jwk' }
    const { payload } = await jwtVerify(proof, EmbeddedJWK, {
      typ: 'dpop+jwt',
      algorithms: ['ES256']
    })
    if (payload.htm !== method) return { problem: 'htm' }
    if (payload.htu !== htu) return { problem: `htu ${String(payload.htu)}` }
    const iat = payload.iat ?? 0
    if (Math.abs(iat - Date.now() / 1000) > 60) return { problem: 'iat' }
    const jti = payload.jti
    if (typeof jti !== 'string' || !jti || jti.length > 64)
      return { problem: 'jti' }
    if (jtis.has(jti)) return { problem: 'jti replayed' }
    jtis.add(jti)
    if (token !== undefined && payload.ath !== sha256url(token))
      return { problem: 'ath' }
    if (token === undefined && payload.ath !== undefined)
      return { problem: 'ath at the token endpoint' }
    const thumbprint = await calculateJwkThumbprint(jwk, 'sha256')
    if (jkt !== undefined && thumbprint !== jkt) return { problem: 'jkt' }
    return { jkt: thumbprint }
  }

  function readBody(call: Call): URLSearchParams | undefined {
    const type = call.headers.get('content-type') ?? ''
    if (type.startsWith('application/x-www-form-urlencoded'))
      return new URLSearchParams(call.body)
    if (type.startsWith('application/json')) {
      try {
        const parsed = JSON.parse(call.body) as Record<string, string>
        return new URLSearchParams(parsed)
      } catch {
        return undefined
      }
    }
    return undefined
  }

  /** wallet-api2's key check: shape and checksum, then lookup. */
  function knownKey(secret: string | null) {
    if (!secret) return undefined
    const match = /^(pxk_[a-z2-7]{16}_[0-9A-Za-z]{43})([0-9A-Za-z]{6})$/.exec(
      secret
    )
    if (!match || checksum(match[1]) !== match[2]) return undefined
    return keys.get(secret)
  }

  async function tokenEndpoint(call: Call, count: number) {
    if (call.headers.get('authorization')?.startsWith('Basic'))
      return oauthRefusal('invalid_request')
    if (call.body.length > 8 * 1024) return oauthRefusal('invalid_request')
    const body = readBody(call)
    if (!body) return oauthRefusal('invalid_request')
    tokenRequests.push(body)
    if (body.get('grant_type') !== 'client_credentials')
      return oauthRefusal('unsupported_grant_type')
    const key = knownKey(body.get('client_secret'))
    if (!key) return oauthRefusal('invalid_client')
    const checked = await checkProof(
      call.headers.get('dpop'),
      'POST',
      `${GATEWAY}/auth/access-key/token`,
      undefined
    ).catch(() => ({ problem: 'invalid proof', jkt: undefined }))
    if (checked.problem) {
      problems.push(checked.problem)
      return oauthRefusal('dpop_invalid')
    }
    if (key.state) return oauthRefusal(key.state)
    if (body.get('resource') !== (options.resource ?? GATEWAY))
      return oauthRefusal('invalid_target')
    const scopes = (body.get('scope') ?? 'present').split(' ').filter(Boolean)
    if (scopes.some((s) => !scope.actions.includes(s)))
      return oauthRefusal('invalid_scope')
    const walletId = body.get('wallet_id')
    const address = body.get('address')
    let wallet = scope.wallets[0]
    if (walletId || address) {
      const found = scope.wallets.find((w) =>
        walletId
          ? w.walletId === walletId
          : w.address.toLowerCase() === address?.toLowerCase()
      )
      if (!found) return oauthRefusal('wallet_not_in_scope')
      wallet = found
    } else if (scope.wallets.length > 1) return oauthRefusal('wallet_required')
    const early = await options.handle?.(call, count)
    if (early) return early
    const token = `pxt_${base62(43)}`
    tokens.set(token, { jkt: checked.jkt as string, wallet, scopes })
    return json(
      200,
      {
        access_token: token,
        token_type: 'DPoP',
        expires_in: options.expiresIn ?? 600,
        scope: scopes.join(' '),
        token_id: `tk_${String(count).padStart(24, '0')}`,
        wallet_id: wallet.walletId,
        address: wallet.address,
        organization: options.organization ?? ORG,
        key: {
          id: key.id,
          name: 'CI key',
          expires_at: '2027-03-01T00:00:00Z'
        }
      },
      { 'cache-control': 'no-store', pragma: 'no-cache' }
    )
  }

  async function revokeEndpoint(call: Call) {
    const body = readBody(call)
    const token = body?.get('token')
    if (!token) return oauthRefusal('invalid_request')
    if (token.startsWith('pxk_')) {
      const key = knownKey(token)
      if (key) {
        key.state = 'key_revoked'
        revokedKeys.push(token)
        for (const live of tokens.keys()) revoked.push(live)
        tokens.clear()
      }
      return json(200, {})
    }
    const authorization = call.headers.get('authorization') ?? ''
    const live = tokens.get(token)
    if (!live) return json(200, {})
    if (authorization !== `DPoP ${token}`)
      return oauthRefusal('invalid_request')
    const checked = await checkProof(
      call.headers.get('dpop'),
      'POST',
      `${GATEWAY}/auth/access-key/revoke`,
      token,
      live.jkt
    ).catch(() => ({ problem: 'invalid proof' }))
    if (checked.problem) {
      problems.push(checked.problem)
      return oauthRefusal('dpop_invalid')
    }
    tokens.delete(token)
    revoked.push(token)
    return json(200, {})
  }

  const fetchImpl = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      expect(url.startsWith(`${GATEWAY}/`)).to.equal(true)
      expect(init?.redirect).to.be.oneOf(['error', 'manual'])
      // As the gateway (Next.js) reads it: segments decoded, then joined; a segment outside
      // its character set is not served.
      const segments = url
        .slice(GATEWAY.length + 1)
        .split('/')
        .map((segment) => decodeURIComponent(segment))
      const path = segments.join('/')
      if (segments.some((segment) => !/^[A-Za-z0-9._~:@+-]+$/.test(segment)))
        return refusal('not_found')
      const call: Call = {
        path,
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? init.body : ''
      }
      calls.push(call)
      const count = (counts.get(path) ?? 0) + 1
      counts.set(path, count)

      if (path === 'auth/access-key/token') return tokenEndpoint(call, count)
      if (path === 'auth/access-key/revoke') return revokeEndpoint(call)

      // Access-token routes
      const authorization = call.headers.get('authorization') ?? ''
      if (/pxk_/.test(authorization))
        return refusal('access_key_not_accepted_here')
      if (/^Bearer\s+pxt_/i.test(authorization)) return refusal('dpop_required')
      const token = authorization.replace(/^DPoP /, '')
      const live = tokens.get(token)
      if (!authorization.startsWith('DPoP ') || !live)
        return refusal('token_invalid')
      const checked = await checkProof(
        call.headers.get('dpop'),
        call.method,
        `${GATEWAY}/${path}`,
        token,
        live.jkt
      ).catch(() => ({ problem: 'invalid proof' }))
      if (checked.problem) {
        problems.push(checked.problem)
        return refusal('dpop_invalid')
      }
      if (path === 'auth/logout') {
        if (tokens.delete(token)) revoked.push(token)
        return new Response(null, { status: 200 })
      }
      const wallet = /^wallet\/([^/]+)\//.exec(path)?.[1]
      if (wallet !== undefined && wallet !== live.wallet.walletId)
        return refusal('wallet_not_in_scope')
      // The DDO address proof, checked as wallet-api2 does before anything else of the DDO
      if (
        /^wallet\/[^/]+\/keys\/[^/]+\/sign$/.test(path) &&
        live.scopes.includes('sign_ddo')
      ) {
        const problem = addressProofProblem(call.body, live.wallet.address)
        if (problem) {
          problems.push(`address proof: ${problem}`)
          return refusal('ddo_address_proof_invalid')
        }
      }
      const early = await options.handle?.(call, count)
      if (early) return early

      if (path === 'auth/account' && call.method === 'GET')
        return json(200, {
          kind: 'access-key',
          keyId: KEY_ID,
          keyName: 'CI key',
          organization: options.organization ?? ORG,
          walletId: live.wallet.walletId,
          address: live.wallet.address,
          scopes: live.scopes,
          expiresAt: '2027-03-01T00:00:00Z',
          tokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
          credentialIds: scope.credentialIds,
          presentAsOrg: scope.presentAsOrg,
          ddoSigning: scope.ddoSigning,
          unboundRequests: scope.unboundRequests,
          ...(scope.ddoSigning
            ? { signing: scope.signing ?? { keyId: 'key-1', did: ISSUER } }
            : {})
        })
      if (path === 'org/wallets')
        return json(200, [
          {
            walletId: live.wallet.walletId,
            address: live.wallet.address
          }
        ])
      if (/^wallet\/[^/]+\/credentials$/.test(path) && call.method === 'GET') {
        if (!live.scopes.includes('read_credentials'))
          return refusal('scope_not_enabled')
        return json(
          200,
          options.credentials ??
            scope.credentialIds.map((id) => ({
              id,
              format: 'jwt_vc_json',
              issuer: 'did:web:issuer.test',
              subject: null,
              label: null,
              addedAt: '2026-11-01T10:00:00Z',
              store: 'org'
            }))
        )
      }
      if (/-handle$/.test(path) && !live.scopes.includes('present'))
        return refusal('scope_not_enabled')
      if (path.endsWith('/preview-handle'))
        return json(200, {
          handle: `handle-${count}-0123456789`,
          preview: {
            valid: true,
            clientId: `x509_san_dns:${VERIFIER_HOST}`,
            responseUri: `https://${VERIFIER_HOST}/verification-session/${SESSION}/response`,
            transactionData: [],
            credentialOptions: [
              {
                queryId: 'legal_person',
                credentialId: 'cred-1',
                format: 'jwt_vc_json'
              }
            ],
            credentialRequirements: [{ options: [['legal_person']] }],
            holder: { did: 'did:key:z6Mk', keyId: 'k-1' }
          }
        })
      if (path.endsWith('/submit-handle'))
        return json(200, { transmission_success: true })
      if (path.endsWith('/reject-handle'))
        return new Response(null, { status: 200 })
      if (/^wallet\/[^/]+\/keys\/[^/]+\/sign$/.test(path)) {
        if (!live.scopes.includes('sign_ddo'))
          return refusal('scope_not_enabled')
        if (!scope.ddoSigning) return refusal('ddo_signing_disabled')
        const signed = await new CompactSign(
          new TextEncoder().encode(ddoPayload(call.body))
        )
          .setProtectedHeader({ typ: 'JWT', kid: signingMethod, alg: 'ES256' })
          .sign((await getSigningKeys()).privateKey)
        return new Response(signed, {
          status: 200,
          headers: { 'content-type': 'text/plain' }
        })
      }
      return refusal('route_not_allowed')
    }
  )

  return {
    fetchImpl: fetchImpl as unknown as typeof fetch & typeof fetchImpl,
    calls,
    proofs,
    problems,
    tokens,
    tokenRequests,
    revoked,
    revokedKeys,
    scope,
    keys,
    resolveVerificationKey
  }
}

export type MockGateway = ReturnType<typeof mockGateway>

export function challenge(
  overrides: Partial<CredentialChallenge> = {}
): CredentialChallenge {
  return {
    protocol: 'oid4vp',
    asset: getAssetFixture(),
    serviceId: 'service-1',
    consumerAddress: ADDRESS,
    node: { nodeUri: NODE } as OceanNodeClient,
    sessionId: SESSION,
    redirectUri: REQUEST_URI,
    dcql: { credentials: [{ id: 'legal_person', format: 'jwt_vc_json' }] },
    verifierHost: VERIFIER_HOST,
    ...overrides
  } as CredentialChallenge
}

export function node(verifierHost = VERIFIER_HOST): OceanNodeClient {
  return {
    nodeUri: NODE,
    getSsiCapabilities: async () => ({
      enabled: true,
      verifierPublicHost: verifierHost
    })
  } as unknown as OceanNodeClient
}

export function preparation(
  consumerAddress = ADDRESS,
  verifierHost = VERIFIER_HOST
) {
  return {
    asset: getAssetFixture(),
    serviceId: 'service-1',
    consumerAddress,
    node: node(verifierHost)
  }
}

export function withKey(
  gateway: MockGateway,
  extra: Record<string, unknown> = {}
) {
  return WalletApi2CredentialProvider.withAccessKey({
    gateway: GATEWAY,
    accessKey: ACCESS_KEY,
    fetchImpl: gateway.fetchImpl,
    ...extra
  })
}

export const paths = (gateway: MockGateway) =>
  gateway.calls.map((call) => call.path)
