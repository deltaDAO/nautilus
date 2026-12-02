import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { WalletApi2CredentialReader } from '../../src/identity/WalletApi2CredentialReader.js'
import {
  ACCESS_KEY_SCOPES,
  AccessKeyTokenSource
} from '../../src/identity/waltid/accessKey.js'
import { WaltIdWalletError } from '../../src/identity/waltid/client.js'
import {
  staticTokenSource,
  WalletApi2HttpClient
} from '../../src/identity/waltid/wallet2.js'
import {
  ACCESS_KEY,
  ADDRESS,
  GATEWAY,
  type GatewayOptions,
  refusal as gatewayRefusal,
  json,
  mockGateway,
  OTHER_ADDRESS,
  paths,
  WALLET_URL
} from '../mocks/apiGateway.js'

/** A key that may read its credential list. */
const READING: GatewayOptions = {
  scope: { actions: ['read_credentials'], credentialIds: ['cred-1', 'cred-2'] }
}

function reader(
  gateway: ReturnType<typeof mockGateway>,
  extra: Record<string, unknown> = {}
) {
  return WalletApi2CredentialReader.withAccessKey({
    gateway: GATEWAY,
    accessKey: ACCESS_KEY,
    fetchImpl: gateway.fetchImpl,
    ...extra
  })
}

async function refusal(promise: Promise<unknown>): Promise<WaltIdWalletError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e
  )
  expect(error).toBeInstanceOf(WaltIdWalletError)
  return error as WaltIdWalletError
}

describe('read_credentials scope', () => {
  it('is a scope a token source can ask for', () => {
    expect(ACCESS_KEY_SCOPES).toContain('read_credentials')
    const source = new AccessKeyTokenSource({
      gateway: GATEWAY,
      accessKey: ACCESS_KEY,
      scopes: ['read_credentials', 'present']
    })
    expect(source.scopes).toEqual(['present', 'read_credentials'])
  })

  it('still defaults to present', () => {
    const source = new AccessKeyTokenSource({
      gateway: GATEWAY,
      accessKey: ACCESS_KEY
    })
    expect(source.scopes).toEqual(['present'])
  })
})

describe('WalletApi2CredentialReader', () => {
  it('lists the token wallet with its own read_credentials token', async () => {
    const gateway = mockGateway(READING)
    const list = await reader(gateway).listCredentials()

    expect(list).toEqual([
      {
        id: 'cred-1',
        format: 'jwt_vc_json',
        issuer: 'did:web:issuer.test',
        addedAt: '2026-11-01T10:00:00Z',
        store: 'org'
      },
      {
        id: 'cred-2',
        format: 'jwt_vc_json',
        issuer: 'did:web:issuer.test',
        addedAt: '2026-11-01T10:00:00Z',
        store: 'org'
      }
    ])
    expect(gateway.tokenRequests).toHaveLength(1)
    expect(gateway.tokenRequests[0].get('scope')).toBe('read_credentials')
    expect(paths(gateway)).toEqual([
      'auth/access-key/token',
      'wallet/w-key/credentials'
    ])
    expect(gateway.problems).toEqual([])
  })

  it('sends a GET with a DPoP token and proof, no query and no body, and never the key', async () => {
    const gateway = mockGateway(READING)
    await reader(gateway).listCredentials()

    const [url, init] = gateway.fetchImpl.mock.calls[1]
    expect(String(url)).toBe(`${GATEWAY}/wallet/w-key/credentials`)
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
    expect(init?.redirect).toBe('error')
    const headers = new Headers(init?.headers)
    expect(headers.get('authorization')).toMatch(/^DPoP pxt_/)
    expect(headers.get('dpop')).toBeTruthy()
    const call = gateway.calls[1]
    const sent: string[] = []
    call.headers.forEach((value, name) => {
      sent.push(`${name}: ${value}`)
    })
    expect(sent.join('\n')).not.toContain(ACCESS_KEY)
    expect(call.body).not.toContain(ACCESS_KEY)
  })

  it('pins the wallet by address', async () => {
    const gateway = mockGateway({
      scope: {
        ...READING.scope,
        wallets: [
          { walletId: 'w-other', address: OTHER_ADDRESS.toLowerCase() },
          { walletId: 'w-key', address: ADDRESS.toLowerCase() }
        ]
      }
    })
    await reader(gateway, { address: ADDRESS }).listCredentials()

    expect(gateway.tokenRequests[0].get('address')).toBe(ADDRESS)
    expect(paths(gateway).at(-1)).toBe('wallet/w-key/credentials')
  })

  it('reads the key and wallet URL from the environment', async () => {
    const gateway = mockGateway(READING)
    const dir = mkdtempSync(join(tmpdir(), 'reader-'))
    const file = join(dir, 'key')
    writeFileSync(file, `${ACCESS_KEY}\n`)
    const fromEnv = WalletApi2CredentialReader.fromEnv({
      env: { PONTUSX_ACCESS_KEY_FILE: file, PONTUSX_WALLET_URL: WALLET_URL },
      fetchImpl: gateway.fetchImpl
    })

    expect(fromEnv.tokenSource.scopes).toEqual(['read_credentials'])
    expect(await fromEnv.listCredentials()).toHaveLength(2)
  })

  it('names the read right when the key does not allow it', async () => {
    const gateway = mockGateway({ scope: { actions: ['present'] } })
    const error = await refusal(reader(gateway).listCredentials())

    expect(error.code).toBe('invalid_scope')
    expect(error.hint).toMatch(/Read credential list/)
    expect(paths(gateway)).toEqual(['auth/access-key/token'])
  })

  it('names the read right when the wallet refuses the scope', async () => {
    const gateway = mockGateway({
      ...READING,
      handle: (call) =>
        call.path === 'wallet/w-key/credentials'
          ? json(403, {
              error: 'scope_not_enabled',
              message: 'refused: scope_not_enabled'
            })
          : undefined
    })
    const error = await refusal(reader(gateway).listCredentials())

    expect(error.code).toBe('scope_not_enabled')
    expect(error.status).toBe(403)
    expect(error.hint).toMatch(/Read credential list/)
  })

  it('names the access key right only for an access key', async () => {
    const error = await refusal(
      new WalletApi2CredentialReader({
        tokenSource: staticTokenSource('session-jwt'),
        walletApi: 'https://wallet-api.test.invalid',
        walletId: 'w-1',
        fetchImpl: async () =>
          json(403, {
            error: 'scope_not_enabled',
            message: 'refused: scope_not_enabled'
          })
      }).listCredentials()
    )

    expect(error.code).toBe('scope_not_enabled')
    expect(error.status).toBe(403)
    expect(error.hint ?? '').not.toMatch(/Read credential list/)
  })

  it('refuses a token source without read_credentials before any request', async () => {
    const gateway = mockGateway(READING)
    const tokenSource = new AccessKeyTokenSource({
      gateway: GATEWAY,
      accessKey: ACCESS_KEY,
      fetchImpl: gateway.fetchImpl
    })
    const error = await refusal(
      new WalletApi2CredentialReader({ tokenSource }).listCredentials()
    )

    expect(error.code).toBe('scope_not_requested')
    expect(error.status).toBeUndefined()
    expect(error.hint).toMatch(/withAccessKey/)
    expect(error.hint).not.toMatch(/Admin/)
    expect(gateway.calls).toEqual([])
  })

  it('keeps wallet refusals as they are', async () => {
    const gateway = mockGateway({
      ...READING,
      handle: (call) =>
        call.path === 'wallet/w-key/credentials'
          ? json(403, {
              error: 'wallet_not_in_scope',
              message: 'refused: wallet_not_in_scope',
              hint: 'Admin: add the wallet to the key.'
            })
          : undefined
    })
    const error = await refusal(reader(gateway).listCredentials())

    expect(error.code).toBe('wallet_not_in_scope')
    expect(error.hint).not.toMatch(/Read credential list/)
  })

  it('never shows the key or a token in a log line', async () => {
    const gateway = mockGateway(READING)
    const r = reader(gateway)
    await r.listCredentials()

    const shown = JSON.stringify(r.toJSON())
    expect(shown).not.toContain(ACCESS_KEY)
    expect(shown).not.toMatch(/pxt_/)
  })

  it('needs a wallet for a token source that names none', async () => {
    const error = await refusal(
      new WalletApi2CredentialReader({
        tokenSource: staticTokenSource('session-jwt'),
        walletApi: 'https://wallet-api.test.invalid'
      }).listCredentials()
    )
    expect(error.code).toBe('invalid_request')
  })
})

describe('WalletApi2CredentialReader: token lifetime', () => {
  const LIST = 'wallet/w-key/credentials'
  const tokenOf = (call: { headers: Headers }) =>
    call.headers.get('authorization')?.replace(/^DPoP /, '')

  it('renews an expired token once and lists with the new one', async () => {
    for (const code of ['token_expired', 'token_invalid']) {
      const gateway = mockGateway({
        ...READING,
        handle: (call, count) =>
          call.path === LIST && count === 1 ? gatewayRefusal(code) : undefined
      })
      expect(await reader(gateway).listCredentials(), code).toHaveLength(2)

      const lists = gateway.calls.filter((call) => call.path === LIST)
      expect(lists, code).toHaveLength(2)
      expect(tokenOf(lists[1])).not.toBe(tokenOf(lists[0]))
      expect(gateway.tokenRequests, code).toHaveLength(2)
      expect(
        gateway.tokenRequests.map((request) => request.get('scope'))
      ).toEqual(['read_credentials', 'read_credentials'])
    }
  })

  it('gives up after one renewal, without the read-scope hint', async () => {
    const gateway = mockGateway({
      ...READING,
      handle: (call) =>
        call.path === LIST ? gatewayRefusal('token_expired') : undefined
    })
    const error = await refusal(reader(gateway).listCredentials())

    expect(error.code).toBe('token_expired')
    expect(error.status).toBe(401)
    expect(error.hint ?? '').not.toMatch(/Read credential list/)
    expect(paths(gateway).filter((path) => path === LIST)).toHaveLength(2)
  })

  it('revokes its token with revoke() and gets a new one for the next list', async () => {
    const gateway = mockGateway(READING)
    const r = reader(gateway)
    await r.listCredentials()
    const first = tokenOf(gateway.calls[1])

    await r.tokenSource.revoke()
    expect(gateway.revoked).toEqual([first])

    await r.listCredentials()
    const lists = gateway.calls.filter((call) => call.path === LIST)
    expect(lists).toHaveLength(2)
    expect(tokenOf(lists[1])).not.toBe(first)
    expect(gateway.tokenRequests).toHaveLength(2)
  })
})

describe('WalletApi2CredentialReader: abort', () => {
  /** A fetch that holds the calls to `path` until the request's signal aborts. */
  function holding(gateway: ReturnType<typeof mockGateway>, path: string) {
    let reached: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      reached = resolve
    })
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      if (!String(input).endsWith(`/${path}`))
        return gateway.fetchImpl(input, init)
      reached()
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal
        if (signal?.aborted) reject(signal.reason)
        signal?.addEventListener('abort', () => reject(signal.reason))
      })
    }) as typeof fetch
    return { fetchImpl, held }
  }

  it('sends nothing for a signal that is already aborted', async () => {
    const gateway = mockGateway(READING)
    const controller = new AbortController()
    const reason = new Error('stop')
    controller.abort(reason)

    await expect(
      reader(gateway).listCredentials(controller.signal)
    ).rejects.toBe(reason)
    expect(gateway.calls).toEqual([])
  })

  it('stops while the token is requested', async () => {
    const gateway = mockGateway(READING)
    const { fetchImpl, held } = holding(gateway, 'auth/access-key/token')
    const controller = new AbortController()
    const reason = new Error('stop')
    const listing = reader(gateway, { fetchImpl }).listCredentials(
      controller.signal
    )
    await held
    controller.abort(reason)

    await expect(listing).rejects.toBe(reason)
    expect(paths(gateway)).not.toContain('wallet/w-key/credentials')
  })

  it('stops while the list is requested', async () => {
    const gateway = mockGateway(READING)
    const { fetchImpl, held } = holding(gateway, 'wallet/w-key/credentials')
    const controller = new AbortController()
    const reason = new Error('stop')
    const listing = reader(gateway, { fetchImpl }).listCredentials(
      controller.signal
    )
    await held
    controller.abort(reason)

    await expect(listing).rejects.toBe(reason)
  })

  it('does not pass the signal to a token source that takes none', async () => {
    const tokenSource = {
      walletId: 'w-1',
      endpoint: 'https://wallet-api.test.invalid',
      invalidate: () => undefined,
      getToken: vi.fn(async () => 'session-jwt')
    }
    const controller = new AbortController()
    await new WalletApi2CredentialReader({
      tokenSource,
      fetchImpl: async () => json(200, [])
    }).listCredentials(controller.signal)

    expect(tokenSource.getToken).not.toHaveBeenCalledWith(controller.signal)
  })
})

describe('WalletApi2HttpClient.listCredentials', () => {
  const client = (answer: unknown) =>
    new WalletApi2HttpClient({
      apiUrl: 'https://wallet-api.test.invalid',
      token: 'session-jwt',
      fetchImpl: async () => json(200, answer)
    })

  it('keeps entries with a string id and format, and drops the rest', async () => {
    const list = await client([
      {
        id: 'cred-1',
        format: 'jwt_vc_json',
        issuer: 'did:web:issuer.test',
        subject: 'did:web:org.test',
        label: 'LegalPerson',
        addedAt: '2026-11-01T10:00:00Z',
        store: 'wallet'
      },
      { id: 'cred-2', format: 'dc+sd-jwt', issuer: null, subject: null },
      { id: 'no-format' },
      { format: 'jwt_vc_json' },
      { id: 7, format: 'jwt_vc_json' },
      'cred-3',
      null
    ]).listCredentials('w-1')

    expect(list).toEqual([
      {
        id: 'cred-1',
        format: 'jwt_vc_json',
        issuer: 'did:web:issuer.test',
        subject: 'did:web:org.test',
        label: 'LegalPerson',
        addedAt: '2026-11-01T10:00:00Z',
        store: 'wallet'
      },
      { id: 'cred-2', format: 'dc+sd-jwt' }
    ])
  })

  it('refuses an answer that is not a list', async () => {
    const error = await refusal(
      client({ credentials: [] }).listCredentials('w-1')
    )
    expect(error.code).toBe('wrong_endpoint')
  })
})
