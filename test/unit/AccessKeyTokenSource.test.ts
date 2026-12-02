import { inspect } from 'node:util'
import {
  calculateJwkThumbprint,
  decodeJwt,
  decodeProtectedHeader,
  EmbeddedJWK,
  exportJWK,
  generateKeyPair,
  jwtVerify
} from 'jose'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  AccessKeyTokenSource,
  actorProblem
} from '../../src/identity/waltid/accessKey.js'
import { WaltIdWalletError } from '../../src/identity/waltid/client.js'
import { WalletApi2HttpClient } from '../../src/identity/waltid/wallet2.js'
import {
  ACCESS_KEY,
  ADDRESS,
  GATEWAY,
  json,
  KEY_ID,
  type MockGateway,
  mockGateway,
  OTHER_ADDRESS,
  oauthRefusal,
  paths,
  refusal,
  sha256url,
  WALLET_URL
} from '../mocks/apiGateway.js'

afterEach(() => {
  vi.useRealTimers()
})

function source(
  gateway: MockGateway,
  extra: Partial<ConstructorParameters<typeof AccessKeyTokenSource>[0]> = {}
) {
  return new AccessKeyTokenSource({
    gateway: GATEWAY,
    accessKey: ACCESS_KEY,
    fetchImpl: gateway.fetchImpl,
    ...extra
  })
}

function client(gateway: MockGateway, tokens: AccessKeyTokenSource) {
  return new WalletApi2HttpClient({
    apiUrl: GATEWAY,
    token: tokens,
    fetchImpl: gateway.fetchImpl
  })
}

const tokenCalls = (gateway: MockGateway) =>
  paths(gateway).filter((path) => path === 'auth/access-key/token').length

describe('AccessKeyTokenSource: the token request', () => {
  it('posts the key in a form body with resource, the default scope and a DPoP proof', async () => {
    const gateway = mockGateway()
    const tokens = source(gateway)
    const token = await tokens.getToken()
    expect(token).to.match(/^pxt_[0-9A-Za-z]{43}$/)

    const call = gateway.calls[0]
    expect(call.method).to.equal('POST')
    expect(call.headers.get('content-type')).to.equal(
      'application/x-www-form-urlencoded'
    )
    expect(call.headers.get('authorization')).to.equal(null)
    expect(gateway.calls[0].path).to.equal('auth/access-key/token')
    const body = gateway.tokenRequests[0]
    expect(Object.fromEntries(body)).to.deep.equal({
      grant_type: 'client_credentials',
      client_secret: ACCESS_KEY,
      resource: GATEWAY,
      scope: 'present'
    })

    const proof = call.headers.get('dpop') as string
    const header = decodeProtectedHeader(proof)
    expect(header).to.include({ typ: 'dpop+jwt', alg: 'ES256' })
    expect(header.jwk).not.to.have.property('d')
    const { payload } = await jwtVerify(proof, EmbeddedJWK)
    expect(payload.htm).to.equal('POST')
    expect(payload.htu).to.equal(`${GATEWAY}/auth/access-key/token`)
    expect(payload.jti).to.be.a('string')
    expect(payload).not.to.have.property('ath')
    expect(Math.abs((payload.iat as number) - Date.now() / 1000)).to.be.below(5)
    expect(gateway.problems).to.deep.equal([])

    expect(tokens.walletId).to.equal('w-key')
    expect(tokens.address).to.equal(ADDRESS.toLowerCase())
    expect(tokens.organization).to.equal('org-1')
  })

  it('names the wallet or address, a custom resource and the scopes asked for', async () => {
    const gateway = mockGateway({
      resource: 'https://wallet-api.internal.test',
      scope: {
        actions: ['present', 'sign_ddo'],
        wallets: [
          { walletId: 'w-1', address: OTHER_ADDRESS.toLowerCase() },
          { walletId: 'w-key', address: ADDRESS.toLowerCase() }
        ]
      }
    })
    await source(gateway, {
      address: ADDRESS,
      resource: 'https://wallet-api.internal.test',
      scopes: ['sign_ddo', 'present']
    }).getToken()
    await source(gateway, {
      walletId: 'w-1',
      resource: 'https://wallet-api.internal.test'
    }).getToken()
    expect(
      gateway.tokenRequests.map((b) => Object.fromEntries(b))
    ).to.deep.equal([
      {
        grant_type: 'client_credentials',
        client_secret: ACCESS_KEY,
        resource: 'https://wallet-api.internal.test',
        scope: 'present sign_ddo',
        address: ADDRESS
      },
      {
        grant_type: 'client_credentials',
        client_secret: ACCESS_KEY,
        resource: 'https://wallet-api.internal.test',
        scope: 'present',
        wallet_id: 'w-1'
      }
    ])
  })

  it('checks the answer against the organisation, address and wallet asked for', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ organization: 'org-2' }, 'organization_mismatch'],
      [{ address: OTHER_ADDRESS }, 'wallet_not_in_scope'],
      [{ walletId: 'w-other' }, 'wallet_not_in_scope']
    ]
    for (const [extra, code] of cases) {
      const gateway = mockGateway()
      const error = await source(gateway, extra)
        .getToken()
        .catch((e) => e)
      expect(error, code).to.be.instanceOf(WaltIdWalletError)
      expect(error.code).to.equal(code)
      expect(error.hint).to.be.a('string')
    }

    // A gateway that answers for another address than the one asked for
    const lying = mockGateway({
      handle: (call) =>
        call.path === 'auth/access-key/token'
          ? json(200, {
              access_token: `pxt_${'a'.repeat(43)}`,
              token_type: 'DPoP',
              expires_in: 600,
              scope: 'present',
              wallet_id: 'w-key',
              address: OTHER_ADDRESS,
              organization: 'org-1'
            })
          : undefined
    })
    const error = await source(lying, { address: ADDRESS })
      .getToken()
      .catch((e) => e)
    expect(error.code).to.equal('wallet_mismatch')
  })

  it('refuses token answers that do not have the documented shape', async () => {
    const good = {
      access_token: `pxt_${'a'.repeat(43)}`,
      token_type: 'DPoP',
      expires_in: 600,
      scope: 'present',
      wallet_id: 'w-key',
      address: ADDRESS,
      organization: 'org-1',
      key: { id: KEY_ID }
    }
    const cases: [string, unknown, string][] = [
      ['a Bearer token', { ...good, token_type: 'Bearer' }, 'wrong_endpoint'],
      [
        'an address token',
        { ...good, access_token: `pxa_${'a'.repeat(43)}` },
        'wrong_endpoint'
      ],
      ['no lifetime', { ...good, expires_in: undefined }, 'wrong_endpoint'],
      ['a lifetime of 0', { ...good, expires_in: 0 }, 'wrong_endpoint'],
      [
        'a wallet id the gateway cannot carry',
        { ...good, wallet_id: 'w/../x' },
        'wrong_endpoint'
      ],
      ['another key', { ...good, key: { id: 'ak_other' } }, 'wrong_endpoint'],
      ['a narrower scope', { ...good, scope: '' }, 'invalid_scope'],
      ['HTML', '<html>login</html>', 'wrong_endpoint']
    ]
    for (const [name, body, code] of cases) {
      const gateway = mockGateway({
        handle: (call) =>
          call.path === 'auth/access-key/token' ? json(200, body) : undefined
      })
      const error = await source(gateway)
        .getToken()
        .catch((e) => e)
      expect(error.code, name).to.equal(code)
    }
  })
})

describe('AccessKeyTokenSource: caching and single flight', () => {
  it('shares one request between concurrent callers and caches the token', async () => {
    const gateway = mockGateway()
    const tokens = source(gateway)
    const all = await Promise.all([
      tokens.getToken(),
      tokens.getToken(),
      tokens.getToken()
    ])
    expect(new Set(all).size).to.equal(1)
    await tokens.getToken()
    expect(tokenCalls(gateway)).to.equal(1)
  })

  it('renews 30 s before expires_in, and revokes the token it replaced', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const gateway = mockGateway({ expiresIn: 600 })
    const tokens = source(gateway)
    const first = await tokens.getToken()
    vi.setSystemTime(Date.now() + 569_000)
    expect(await tokens.getToken()).to.equal(first)
    vi.setSystemTime(Date.now() + 2_000)
    const second = await tokens.getToken()
    expect(second).not.to.equal(first)
    expect(tokenCalls(gateway)).to.equal(2)
    await vi.waitFor(() => expect(gateway.revoked).to.include(first))
  })

  it('renews at half the lifetime when the token lives less than a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const gateway = mockGateway({ expiresIn: 40 })
    const tokens = source(gateway)
    const first = await tokens.getToken()
    vi.setSystemTime(Date.now() + 19_000)
    expect(await tokens.getToken()).to.equal(first)
    vi.setSystemTime(Date.now() + 2_000)
    expect(await tokens.getToken()).not.to.equal(first)
  })

  it('keeps a still valid token while a renewal fails for a passing reason, then tries again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    let fail = false
    const gateway = mockGateway({
      handle: (call) =>
        fail && call.path === 'auth/access-key/token'
          ? oauthRefusal('access_keys_unavailable')
          : undefined
    })
    const tokens = source(gateway)
    const first = await tokens.getToken()
    fail = true
    vi.setSystemTime(Date.now() + 575_000)
    expect(await tokens.getToken()).to.equal(first)
    expect(await tokens.getToken()).to.equal(first)
    expect(tokenCalls(gateway)).to.equal(2)
    vi.setSystemTime(Date.now() + 6_000)
    fail = false
    expect(await tokens.getToken()).not.to.equal(first)
  })

  it('keeps a still valid token while the gateway answers 503 unavailable (wallet-api2 unreachable)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    let fail = false
    const gateway = mockGateway({
      handle: (call) =>
        fail && call.path === 'auth/access-key/token'
          ? oauthRefusal('unavailable', 503)
          : undefined
    })
    const tokens = source(gateway)
    const first = await tokens.getToken()
    fail = true
    vi.setSystemTime(Date.now() + 575_000)
    expect(await tokens.getToken()).to.equal(first)
    expect(tokenCalls(gateway)).to.equal(2)
  })

  it('invalidate() forgets only the current token', async () => {
    const gateway = mockGateway()
    const tokens = source(gateway)
    const first = await tokens.getToken()
    tokens.invalidate('pxt_other')
    expect(await tokens.getToken()).to.equal(first)
    tokens.invalidate(first)
    expect(await tokens.getToken()).not.to.equal(first)
  })
})

describe('AccessKeyTokenSource: retry rules', () => {
  it('token_invalid or token_expired on a call: one new token, the call sent at most twice', async () => {
    for (const code of ['token_invalid', 'token_expired']) {
      const gateway = mockGateway({
        handle: (call) =>
          call.path === 'auth/account' ? refusal(code) : undefined
      })
      const tokens = source(gateway)
      const error = await client(gateway, tokens)
        .account()
        .catch((e) => e)
      expect(error.code).to.equal(code)
      expect(tokenCalls(gateway)).to.equal(2)
      expect(paths(gateway).filter((p) => p === 'auth/account')).to.have.length(
        2
      )
    }
  })

  it('a refused token is replaced once and the call succeeds', async () => {
    const gateway = mockGateway({
      handle: (call, count) =>
        call.path === 'auth/account' && count === 1
          ? refusal('token_expired')
          : undefined
    })
    const tokens = source(gateway)
    const account = await client(gateway, tokens).account()
    expect(account.keyId).to.equal(KEY_ID)
    expect(tokenCalls(gateway)).to.equal(2)
  })

  it('dpop_invalid: the same token with a fresh proof, once', async () => {
    const gateway = mockGateway({
      handle: (call, count) =>
        call.path === 'auth/account' && count === 1
          ? refusal('dpop_invalid')
          : undefined
    })
    const tokens = source(gateway)
    await client(gateway, tokens).account()
    const accountCalls = gateway.calls.filter((c) => c.path === 'auth/account')
    expect(accountCalls).to.have.length(2)
    expect(accountCalls[0].headers.get('authorization')).to.equal(
      accountCalls[1].headers.get('authorization')
    )
    expect(accountCalls[0].headers.get('dpop')).not.to.equal(
      accountCalls[1].headers.get('dpop')
    )
    expect(tokenCalls(gateway)).to.equal(1)
  })

  it('a coded 401 wins over WWW-Authenticate: dpop_required gets no new token', async () => {
    for (const code of ['dpop_required', 'access_key_not_accepted_here']) {
      const gateway = mockGateway({
        handle: (call) =>
          call.path === 'auth/account'
            ? refusal(code, 401, {
                'www-authenticate': 'DPoP error="invalid_token"'
              })
            : undefined
      })
      const tokens = source(gateway)
      await expect(client(gateway, tokens).account()).rejects.toMatchObject({
        code
      })
      expect(tokenCalls(gateway), code).to.equal(1)
      expect(paths(gateway).filter((p) => p === 'auth/account')).to.have.length(
        1
      )
    }
  })

  it('reads Retry-After of a wallet call as seconds or as an HTTP date', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    for (const [header, expected] of [
      ['12', 12],
      [new Date(Date.now() + 30_000).toUTCString(), 30],
      ['soon', undefined]
    ] as const) {
      const gateway = mockGateway({
        handle: (call) =>
          call.path === 'auth/account'
            ? refusal('rate_limited', 429, { 'retry-after': header })
            : undefined
      })
      const error = await client(gateway, source(gateway))
        .account()
        .catch((e) => e)
      expect(error.code).to.equal('rate_limited')
      expect(error.retryAfter, header).to.equal(expected)
    }
  })

  it('reads the authorization of a custom source in any letter case', async () => {
    const gateway = mockGateway({
      handle: (call, count) =>
        call.path === 'auth/account' && count === 1
          ? refusal('dpop_invalid')
          : undefined
    })
    const inner = source(gateway)
    const custom = {
      getToken: () => inner.getToken(),
      invalidate: (token?: string) => inner.invalidate(token),
      endpoint: GATEWAY,
      authorize: async (request: { method: string; url: string }) => {
        const { token, headers } = await inner.authorize(request)
        return {
          token,
          headers: Object.fromEntries(
            Object.entries(headers).map(([name, value]) => [
              name.toLowerCase(),
              value
            ])
          )
        }
      }
    }
    const wallet = new WalletApi2HttpClient({
      apiUrl: GATEWAY,
      token: custom,
      fetchImpl: gateway.fetchImpl
    })
    // dpop_invalid on a DPoP request: one retry with a fresh proof
    const account = await wallet.account()
    expect(account.keyId).to.equal(KEY_ID)
    expect(paths(gateway).filter((p) => p === 'auth/account')).to.have.length(2)
  })

  it('a Bearer retry asks the source once and sends the token it got', async () => {
    let issued = 0
    const getToken = vi.fn(async () => `hanko-${++issued}`)
    const seen: string[] = []
    const fetchImpl = (async (
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      const authorization =
        new Headers(init?.headers).get('authorization') ?? ''
      seen.push(authorization)
      return authorization === 'Bearer hanko-1'
        ? json(401, { error: 'token_expired', message: 'expired' })
        : json(200, {
            kind: 'access-key',
            keyId: KEY_ID,
            walletId: 'w',
            address: ADDRESS
          })
    }) as typeof fetch
    const wallet = new WalletApi2HttpClient({
      apiUrl: 'https://wallet-api.test.invalid',
      token: { getToken, invalidate: () => undefined },
      fetchImpl
    })
    await wallet.account()
    expect(seen).to.deep.equal(['Bearer hanko-1', 'Bearer hanko-2'])
    expect(getToken).toHaveBeenCalledTimes(2)
  })

  it('token endpoint dpop_invalid (a wallet-api2 restart): one retry with a fresh proof', async () => {
    const gateway = mockGateway({
      handle: (call, count) =>
        call.path === 'auth/access-key/token' && count === 1
          ? oauthRefusal('dpop_invalid')
          : undefined
    })
    const tokens = source(gateway)
    const all = await Promise.all([tokens.getToken(), tokens.getToken()])
    expect(all[0]).to.match(/^pxt_/)
    expect(all[1]).to.equal(all[0])
    const requests = gateway.calls.filter(
      (c) => c.path === 'auth/access-key/token'
    )
    expect(requests).to.have.length(2)
    const [first, second] = requests.map((c) =>
      decodeJwt(c.headers.get('dpop') as string)
    )
    expect(second.jti).not.to.equal(first.jti)
    expect(second.iat).to.be.at.least(first.iat as number)
  })

  it('token endpoint dpop_invalid twice: gives up, no third request, not remembered', async () => {
    let refuse = true
    const gateway = mockGateway({
      handle: (call) =>
        refuse && call.path === 'auth/access-key/token'
          ? oauthRefusal('dpop_invalid')
          : undefined
    })
    const tokens = source(gateway)
    const error = await tokens.getToken().catch((e) => e)
    expect(error.code).to.equal('dpop_invalid')
    expect(error.status).to.equal(400)
    expect(tokenCalls(gateway)).to.equal(2)
    // Not a refusal of the key: the next call asks again at once
    refuse = false
    expect(await tokens.getToken()).to.match(/^pxt_/)
    expect(tokenCalls(gateway)).to.equal(3)
  })

  it('revoke dpop_invalid: one retry with a fresh proof, never a third', async () => {
    for (const refusals of [1, 5]) {
      const gateway = mockGateway()
      let left = refusals
      let revokes = 0
      const fetchImpl = (async (
        input: string | URL | Request,
        init?: RequestInit
      ) => {
        if (String(input).endsWith('/auth/access-key/revoke')) {
          revokes++
          if (left-- > 0) return oauthRefusal('dpop_invalid')
        }
        return gateway.fetchImpl(input, init)
      }) as typeof fetch
      const tokens = source(gateway, { fetchImpl })
      const token = await tokens.getToken()
      if (refusals === 1) {
        await tokens.revoke()
        expect(gateway.revoked).to.deep.equal([token])
      } else
        await expect(tokens.revoke()).rejects.toMatchObject({
          code: 'dpop_invalid'
        })
      expect(revokes, String(refusals)).to.equal(2)
    }
  })

  it('never retries invalid_client or key_*, and does not send the key again', async () => {
    for (const code of [
      'invalid_client',
      'key_revoked',
      'key_expired',
      'key_suspended',
      'key_disabled'
    ]) {
      const gateway = mockGateway(
        code === 'invalid_client' ? {} : { keyState: code }
      )
      const tokens =
        code === 'invalid_client'
          ? new AccessKeyTokenSource({
              gateway: GATEWAY,
              accessKey: (await import('../mocks/apiGateway.js')).makeAccessKey(
                'zzzzzzzzzzzzzzzz'
              ),
              fetchImpl: gateway.fetchImpl
            })
          : source(gateway)
      const first = await tokens.getToken().catch((e) => e)
      const second = await tokens.getToken().catch((e) => e)
      expect(first.code, code).to.equal(code)
      expect(first.status).to.equal(code === 'invalid_client' ? 401 : 403)
      expect(first.hint).to.be.a('string')
      expect(second).to.equal(first)
      expect(tokenCalls(gateway)).to.equal(1)
    }
  })

  it('reports rate_limited with Retry-After, also from a proxy without a coded body', async () => {
    for (const answer of [
      () => oauthRefusal('rate_limited', 429, { 'retry-after': '7' }),
      () =>
        new Response('<html>429</html>', {
          status: 429,
          headers: { 'retry-after': '7' }
        })
    ]) {
      const gateway = mockGateway({
        handle: (call) =>
          call.path === 'auth/access-key/token' ? answer() : undefined
      })
      const error = await source(gateway)
        .getToken()
        .catch((e) => e)
      expect(error.code).to.equal('rate_limited')
      expect(error.retryAfter).to.equal(7)
    }
  })

  it('a non-JSON 404 or 401 is wrong_endpoint', async () => {
    const gateway = mockGateway({
      handle: (call) =>
        call.path === 'auth/access-key/token'
          ? new Response('Not Found', { status: 404 })
          : undefined
    })
    const error = await source(gateway)
      .getToken()
      .catch((e) => e)
    expect(error.code).to.equal('wrong_endpoint')
    expect(error.hint).to.match(/API_GATEWAY_ENABLED/)
  })
})

describe('AccessKeyTokenSource: refusals answered from memory, Retry-After', () => {
  it('does not send the key again after a refusal only an admin can lift, for a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    for (const code of [
      'ip_not_allowed',
      'access_keys_not_allowed_for_organization',
      'invalid_target',
      'invalid_scope',
      'key_suspended',
      'key_disabled'
    ]) {
      let refuse = true
      const gateway = mockGateway({
        handle: (call) =>
          refuse && call.path === 'auth/access-key/token'
            ? oauthRefusal(code)
            : undefined
      })
      const tokens = source(gateway)
      const first = await tokens.getToken().catch((e) => e)
      expect(first.code, code).to.equal(code)
      for (let i = 0; i < 5; i++)
        expect(await tokens.getToken().catch((e) => e)).to.equal(first)
      expect(tokenCalls(gateway), code).to.equal(1)
      // The admin fixed it: after the cool-down the key is sent again
      refuse = false
      vi.setSystemTime(Date.now() + 61_000)
      expect(await tokens.getToken()).to.match(/^pxt_/)
      expect(tokenCalls(gateway), code).to.equal(2)
    }
  })

  it('check() asks again at once after key_suspended or key_disabled (L11)', async () => {
    for (const code of ['key_suspended', 'key_disabled']) {
      let refuse = true
      const gateway = mockGateway({
        handle: (call) =>
          refuse && call.path === 'auth/access-key/token'
            ? oauthRefusal(code)
            : undefined
      })
      const tokens = source(gateway)
      await expect(tokens.getToken()).rejects.toMatchObject({ code })
      await expect(tokens.getToken()).rejects.toMatchObject({ code })
      expect(tokenCalls(gateway)).to.equal(1)
      refuse = false
      const account = await tokens.check()
      expect(account.keyId).to.equal(KEY_ID)
      expect(tokenCalls(gateway)).to.equal(2)
    }
  })

  it('keeps invalid_client, key_revoked and key_expired for good, also after check()', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const gateway = mockGateway({ keyState: 'key_revoked' })
    const tokens = source(gateway)
    await expect(tokens.getToken()).rejects.toMatchObject({
      code: 'key_revoked'
    })
    vi.setSystemTime(Date.now() + 3_600_000)
    await expect(tokens.check()).rejects.toMatchObject({
      code: 'key_revoked'
    })
    expect(tokenCalls(gateway)).to.equal(1)
  })

  it('remembers a wallet refusal for the address asked for only', async () => {
    const gateway = mockGateway()
    const tokens = source(gateway)
    tokens.preferAddress(OTHER_ADDRESS)
    await expect(tokens.getToken()).rejects.toMatchObject({
      code: 'wallet_not_in_scope'
    })
    await expect(tokens.getToken()).rejects.toMatchObject({
      code: 'wallet_not_in_scope'
    })
    expect(tokenCalls(gateway)).to.equal(1)
    // Another address is asked for at once
    tokens.preferAddress(ADDRESS)
    expect(await tokens.getToken()).to.match(/^pxt_/)
    expect(tokenCalls(gateway)).to.equal(2)
  })

  it('a refusal shared by the sources of one key reaches the per-address sources', async () => {
    const gateway = mockGateway({
      handle: (call) =>
        call.path === 'auth/access-key/token'
          ? oauthRefusal('ip_not_allowed')
          : undefined
    })
    const tokens = source(gateway)
    await expect(tokens.forAddress(ADDRESS).getToken()).rejects.toMatchObject({
      code: 'ip_not_allowed'
    })
    await expect(
      tokens.forAddress(OTHER_ADDRESS).getToken()
    ).rejects.toMatchObject({ code: 'ip_not_allowed' })
    await expect(tokens.getToken()).rejects.toMatchObject({
      code: 'ip_not_allowed'
    })
    expect(tokenCalls(gateway)).to.equal(1)
  })

  it('honours Retry-After (seconds or an HTTP date) before the next token request', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    for (const header of [
      '60',
      () => new Date(Date.now() + 60_000).toUTCString()
    ]) {
      let limited = true
      const gateway = mockGateway({
        handle: (call) =>
          limited && call.path === 'auth/access-key/token'
            ? oauthRefusal('rate_limited', 429, {
                'retry-after': typeof header === 'string' ? header : header()
              })
            : undefined
      })
      const tokens = source(gateway)
      const first = await tokens.getToken().catch((e) => e)
      expect(first.code).to.equal('rate_limited')
      expect(first.retryAfter).to.be.within(59, 60)
      limited = false
      vi.setSystemTime(Date.now() + 30_000)
      await expect(tokens.getToken()).rejects.toMatchObject({
        code: 'rate_limited'
      })
      expect(tokenCalls(gateway)).to.equal(1)
      vi.setSystemTime(Date.now() + 31_000)
      expect(await tokens.getToken()).to.match(/^pxt_/)
      expect(tokenCalls(gateway)).to.equal(2)
    }
  })

  it('a renewal that gets 429 keeps the working token until Retry-After, then renews', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    let limited = false
    const gateway = mockGateway({
      handle: (call) =>
        limited && call.path === 'auth/access-key/token'
          ? oauthRefusal('rate_limited', 429, { 'retry-after': '20' })
          : undefined
    })
    const tokens = source(gateway)
    const first = await tokens.getToken()
    limited = true
    vi.setSystemTime(Date.now() + 571_000)
    expect(await tokens.getToken()).to.equal(first)
    vi.setSystemTime(Date.now() + 10_000)
    expect(await tokens.getToken()).to.equal(first)
    expect(tokenCalls(gateway)).to.equal(2)
    limited = false
    vi.setSystemTime(Date.now() + 11_000)
    expect(await tokens.getToken()).not.to.equal(first)
    expect(tokenCalls(gateway)).to.equal(3)
  })

  it('backs off after a 429 without Retry-After, doubling per 429 in a row', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const gateway = mockGateway({
      handle: (call) =>
        call.path === 'auth/access-key/token'
          ? new Response('<html>429</html>', { status: 429 })
          : undefined
    })
    const tokens = source(gateway)
    await expect(tokens.getToken()).rejects.toMatchObject({
      code: 'rate_limited'
    })
    await expect(tokens.getToken()).rejects.toMatchObject({
      code: 'rate_limited'
    })
    expect(tokenCalls(gateway)).to.equal(1)
    vi.setSystemTime(Date.now() + 1_001)
    await tokens.getToken().catch(() => undefined)
    expect(tokenCalls(gateway)).to.equal(2)
    vi.setSystemTime(Date.now() + 1_001)
    await tokens.getToken().catch(() => undefined)
    expect(tokenCalls(gateway)).to.equal(2)
    vi.setSystemTime(Date.now() + 1_000)
    await tokens.getToken().catch(() => undefined)
    expect(tokenCalls(gateway)).to.equal(3)
  })

  it('revokes a token it refuses (wrong organisation, wallet or scope) and does not ask again at once', async () => {
    const gateway = mockGateway()
    const tokens = source(gateway, { organization: 'org-2' })
    await expect(tokens.getToken()).rejects.toMatchObject({
      code: 'organization_mismatch'
    })
    await vi.waitFor(() => expect(gateway.revoked).to.have.length(1))
    expect(gateway.tokens.size).to.equal(0)
    await expect(tokens.getToken()).rejects.toMatchObject({
      code: 'organization_mismatch'
    })
    expect(tokenCalls(gateway)).to.equal(1)
  })

  it('keeps a token whose revocation failed and revokes it on the next revoke()', async () => {
    let down = true
    const gateway = mockGateway()
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) =>
      down && String(input).endsWith('/auth/access-key/revoke')
        ? json(503, { error: 'unavailable', message: 'wallet-api2 down' })
        : gateway.fetchImpl(input, init)) as typeof fetch
    const tokens = source(gateway, { fetchImpl })
    const token = await tokens.getToken()
    await expect(tokens.revoke()).rejects.toMatchObject({
      code: 'unavailable'
    })
    expect(gateway.revoked).to.deep.equal([])
    down = false
    await tokens.revoke()
    expect(gateway.revoked).to.deep.equal([token])
    // Nothing left (the failed attempt never reached the mock)
    await tokens.revoke()
    expect(
      gateway.calls.filter((c) => c.path === 'auth/access-key/revoke')
    ).to.have.length(1)

    // A cancelled revocation is kept too
    const other = mockGateway()
    const second = source(other)
    const live = await second.getToken()
    const controller = new AbortController()
    controller.abort()
    await expect(second.revoke(controller.signal)).rejects.toBeDefined()
    await second.revoke()
    expect(other.revoked).to.deep.equal([live])
  })

  it('a refused presentation keeps the token: the key is not sent again', async () => {
    const gateway = mockGateway({
      handle: (call) =>
        call.path.endsWith('/preview-handle')
          ? refusal('consumer_binding_required')
          : undefined
    })
    const tokens = source(gateway)
    const wallet = client(gateway, tokens)
    for (let i = 0; i < 3; i++)
      await expect(
        wallet.previewPresentation('w-key', { requestUrl: 'openid4vp://x' })
      ).rejects.toMatchObject({ code: 'consumer_binding_required' })
    expect(tokenCalls(gateway)).to.equal(1)
  })
})

describe('AccessKeyTokenSource: one token per address', () => {
  it('forAddress() gives each address its own token, so concurrent callers do not mix them', async () => {
    const gateway = mockGateway({
      scope: {
        wallets: [
          { walletId: 'w-key', address: ADDRESS.toLowerCase() },
          { walletId: 'w-other', address: OTHER_ADDRESS.toLowerCase() }
        ]
      }
    })
    const tokens = source(gateway)
    const a = tokens.forAddress(ADDRESS)
    const b = tokens.forAddress(OTHER_ADDRESS)
    expect(tokens.forAddress(ADDRESS.toLowerCase())).to.equal(a)
    const [ta, tb] = await Promise.all([a.getToken(), b.getToken()])
    expect(ta).not.to.equal(tb)
    expect(a.walletId).to.equal('w-key')
    expect(b.walletId).to.equal('w-other')
    expect(
      gateway.tokenRequests.map((body) => body.get('address'))
    ).to.have.members([ADDRESS, OTHER_ADDRESS])
    // One DPoP key for the key's sources
    const thumbprints = new Set(
      await Promise.all(
        gateway.proofs.map((proof) =>
          calculateJwkThumbprint(
            decodeProtectedHeader(proof).jwk as never,
            'sha256'
          )
        )
      )
    )
    expect(thumbprints.size).to.equal(1)
    // revoke() on the source ends theirs too
    await tokens.revoke()
    expect(gateway.revoked).to.have.members([ta, tb])
    // A pinned source answers itself
    const pinned = source(gateway, { address: ADDRESS })
    expect(pinned.forAddress(OTHER_ADDRESS)).to.equal(pinned)
  })

  it('a request under way for another address is not joined', async () => {
    const gateway = mockGateway({
      scope: {
        wallets: [
          { walletId: 'w-key', address: ADDRESS.toLowerCase() },
          { walletId: 'w-other', address: OTHER_ADDRESS.toLowerCase() }
        ]
      }
    })
    const tokens = source(gateway)
    tokens.preferAddress(ADDRESS)
    const first = tokens.getToken()
    tokens.preferAddress(OTHER_ADDRESS)
    await tokens.getToken()
    expect(tokens.address?.toLowerCase()).to.equal(OTHER_ADDRESS.toLowerCase())
    await first
  })
})

describe('AccessKeyTokenSource: transport', () => {
  it('needs https, and accepts http only on localhost with allowInsecureTransport', () => {
    const make = (gateway: string, allowInsecureTransport?: boolean) =>
      new AccessKeyTokenSource({
        gateway,
        accessKey: ACCESS_KEY,
        allowInsecureTransport
      })
    expect(() => make('http://wallet.test.invalid/api/gateway')).to.throw(
      /https/
    )
    expect(() => make('http://wallet.test.invalid/api/gateway', true)).to.throw(
      /https/
    )
    expect(() => make('http://localhost:3000/api/gateway')).to.throw(/https/)
    expect(make('http://localhost:3000/api/gateway', true).gateway).to.equal(
      'http://localhost:3000/api/gateway'
    )
    expect(make(`${GATEWAY}/`).gateway).to.equal(GATEWAY)
    for (const bad of [
      'https://user:pw@wallet.test.invalid/api/gateway',
      'https://wallet.test.invalid/api/gateway?x=1',
      'https://Wallet.test.invalid/api/gateway',
      'https://wallet.test.invalid/a/../api/gateway',
      'https://wallet.test.invalid:/api/gateway',
      'ftp://wallet.test.invalid/api/gateway',
      ''
    ])
      expect(() => make(bad), bad).to.throw(WaltIdWalletError)
  })

  it('sends with redirect: error, and a redirect answer is wrong_endpoint', async () => {
    const gateway = mockGateway({
      handle: (call) =>
        call.path === 'auth/access-key/token'
          ? new Response(null, {
              status: 307,
              headers: { location: 'https://evil.test/token' }
            })
          : undefined
    })
    const error = await source(gateway)
      .getToken()
      .catch((e) => e)
    expect(gateway.fetchImpl.mock.calls[0][1]?.redirect).to.equal('error')
    expect(error.code).to.equal('wrong_endpoint')
  })

  it('codes connection failures and timeouts', async () => {
    const unreachable = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), {
        code: 'ENOTFOUND'
      })
    })
    const cases: [typeof fetch, string][] = [
      [vi.fn(async () => Promise.reject(unreachable)), 'gateway_unreachable'],
      [
        vi.fn(async () => Promise.reject(new TypeError('socket hang up'))),
        'network_error'
      ],
      [
        vi.fn(
          (_: unknown, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) =>
              init?.signal?.addEventListener('abort', () =>
                reject(new Error('aborted'))
              )
            )
        ),
        'timeout'
      ]
    ]
    for (const [fetchImpl, code] of cases) {
      const error = await new AccessKeyTokenSource({
        gateway: GATEWAY,
        accessKey: ACCESS_KEY,
        timeoutMs: 20,
        fetchImpl
      })
        .getToken()
        .catch((e) => e)
      expect(error.code, code).to.equal(code)
      expect(error.hint).to.be.a('string')
      expect(error.message).not.to.contain(ACCESS_KEY)
    }
  })

  it('validates timeoutMs', () => {
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, 2 ** 31])
      expect(
        () =>
          new AccessKeyTokenSource({
            gateway: GATEWAY,
            accessKey: ACCESS_KEY,
            timeoutMs
          }),
        String(timeoutMs)
      ).to.throw(/timeoutMs must be an integer/)
  })

  it('honours the caller AbortSignal', async () => {
    const gateway = mockGateway()
    const tokens = source(gateway)
    const controller = new AbortController()
    controller.abort(new Error('stop'))
    await expect(tokens.getToken(controller.signal)).rejects.toThrow('stop')
    expect(gateway.calls).to.have.length(0)

    const slow = new AccessKeyTokenSource({
      gateway: GATEWAY,
      accessKey: ACCESS_KEY,
      fetchImpl: vi.fn(
        (_: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener('abort', () =>
              reject(new Error('aborted'))
            )
          )
      )
    })
    const later = new AbortController()
    const pending = slow.getToken(later.signal)
    later.abort(new Error('cancelled by the caller'))
    await expect(pending).rejects.toThrow('cancelled by the caller')
  })

  it('authorizes only requests to its gateway', async () => {
    const gateway = mockGateway()
    const tokens = source(gateway)
    for (const url of [
      'https://evil.test/api/gateway/auth/account',
      'https://wallet.test.invalid/api/other/auth/account',
      `${GATEWAY}/wallet/a%2Fb/x`,
      'not a url'
    ])
      await expect(
        tokens.authorize({ method: 'GET', url }),
        url
      ).rejects.toMatchObject({ code: 'wrong_endpoint' })
    expect(gateway.calls).to.have.length(0)
    expect(
      () =>
        new WalletApi2HttpClient({
          apiUrl: 'https://wallet-api.test.invalid',
          token: tokens
        })
    ).to.throw(/only sent there/)
  })
})

describe('AccessKeyTokenSource: DPoP proofs on wallet calls', () => {
  it('sends htm, htu (the gateway URL, no query), ath and a fresh jti on every call', async () => {
    const gateway = mockGateway()
    const tokens = source(gateway)
    const wallet = client(gateway, tokens)
    await wallet.account()
    await wallet.account()
    const calls = gateway.calls.filter((c) => c.path === 'auth/account')
    const token = await tokens.getToken()
    const jtis = new Set<string>()
    for (const call of calls) {
      expect(call.headers.get('authorization')).to.equal(`DPoP ${token}`)
      const claims = decodeJwt(call.headers.get('dpop') as string)
      expect(claims.htm).to.equal('GET')
      expect(claims.htu).to.equal(`${GATEWAY}/auth/account`)
      expect(claims.ath).to.equal(sha256url(token))
      jtis.add(claims.jti as string)
    }
    expect(jtis.size).to.equal(2)
    expect(gateway.problems).to.deep.equal([])
  })

  it('uses one non-extractable key per source, or the DPoP signer given', async () => {
    const gateway = mockGateway()
    const tokens = source(gateway)
    await client(gateway, tokens).account()
    const thumbprints = new Set(
      await Promise.all(
        gateway.proofs.map(async (proof) =>
          calculateJwkThumbprint(
            decodeProtectedHeader(proof).jwk as never,
            'sha256'
          )
        )
      )
    )
    expect(thumbprints.size).to.equal(1)

    const { privateKey, publicKey } = await generateKeyPair('ES256')
    const jwk = (await exportJWK(publicKey)) as {
      kty: 'EC'
      crv: 'P-256'
      x: string
      y: string
    }
    const sign = vi.fn(
      async (input: Uint8Array) =>
        new Uint8Array(
          await crypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            privateKey as CryptoKey,
            input as Uint8Array<ArrayBuffer>
          )
        )
    )
    const pinned = mockGateway()
    const withSigner = source(pinned, { dpopSigner: { jwk, sign } })
    await client(pinned, withSigner).account()
    expect(sign).toHaveBeenCalled()
    expect(pinned.problems).to.deep.equal([])
    expect(
      await calculateJwkThumbprint(
        decodeProtectedHeader(pinned.proofs[0]).jwk as never,
        'sha256'
      )
    ).to.equal(await calculateJwkThumbprint(jwk, 'sha256'))

    await expect(
      source(mockGateway(), {
        dpopSigner: { jwk: { ...jwk, d: 'x' } as never, sign }
      }).getToken()
    ).rejects.toMatchObject({ code: 'dpop_signer_failed' })

    // A signer that fails or answers a wrong signature: a coded, sanitized error
    for (const failing of [
      async () => {
        throw new Error(`HSM offline, token pxt_${'c'.repeat(43)}`)
      },
      async () => new Uint8Array(10)
    ]) {
      const gateway = mockGateway()
      const error = await source(gateway, {
        dpopSigner: { jwk, sign: failing }
      })
        .getToken()
        .catch((e) => e)
      expect(error).to.be.instanceOf(WaltIdWalletError)
      expect(error.code).to.equal('dpop_signer_failed')
      expect(error.hint).to.match(/^Operator: the DPoP signer/)
      expect(error.message).not.to.contain('c'.repeat(43))
      expect(tokenCalls(gateway)).to.equal(0)
    }
  })
})

describe('AccessKeyTokenSource: check, revoke, revokeKey', () => {
  it('check() answers what the key may do', async () => {
    const gateway = mockGateway({
      scope: {
        actions: ['present', 'sign_ddo'],
        ddoSigning: true
      }
    })
    const account = await source(gateway).check()
    expect(account).to.include({
      kind: 'access-key',
      keyId: KEY_ID,
      walletId: 'w-key',
      organization: 'org-1',
      ddoSigning: true
    })
    expect(account.signing).to.deep.equal({
      keyId: 'key-1',
      did: 'did:web:org.test'
    })
    expect(account).not.to.have.property('verifiers')
    expect(account.credentialIds).to.deep.equal(['cred-1'])
  })

  it('check() refuses an account of another organisation', async () => {
    const gateway = mockGateway({
      handle: (call) =>
        call.path === 'auth/account'
          ? json(200, {
              kind: 'access-key',
              keyId: KEY_ID,
              organization: 'org-2',
              walletId: 'w-key',
              address: ADDRESS
            })
          : undefined
    })
    await expect(
      source(gateway, { organization: 'org-1' }).check()
    ).rejects.toMatchObject({ code: 'organization_mismatch' })
  })

  it('revoke() ends the token with its proof; the key keeps working', async () => {
    const gateway = mockGateway()
    const tokens = source(gateway)
    const token = await tokens.getToken()
    await tokens.revoke()
    expect(gateway.revoked).to.deep.equal([token])
    const revoke = gateway.calls.find(
      (c) => c.path === 'auth/access-key/revoke'
    )
    expect(revoke?.body).to.equal(`token=${token}`)
    expect(revoke?.headers.get('authorization')).to.equal(`DPoP ${token}`)
    const claims = decodeJwt(revoke?.headers.get('dpop') as string)
    expect(claims.htu).to.equal(`${GATEWAY}/auth/access-key/revoke`)
    expect(claims.ath).to.equal(sha256url(token))
    expect(gateway.problems).to.deep.equal([])
    expect(await tokens.getToken()).not.to.equal(token)
    // Nothing to revoke: no request
    const fresh = source(mockGateway())
    await fresh.revoke()
  })

  it('revoke() waits for a token request under way and revokes that token', async () => {
    const gateway = mockGateway()
    const tokens = source(gateway)
    const pending = tokens.getToken()
    await tokens.revoke()
    expect(gateway.revoked).to.deep.equal([await pending])
  })

  it('revokeKey() revokes the key with its secret in the body, and the source stops', async () => {
    const gateway = mockGateway()
    const tokens = source(gateway)
    await tokens.getToken()
    await tokens.revokeKey()
    expect(gateway.revokedKeys).to.deep.equal([ACCESS_KEY])
    const call = gateway.calls.at(-1)
    expect(call?.headers.get('authorization')).to.equal(null)
    await expect(tokens.getToken()).rejects.toMatchObject({
      code: 'key_revoked'
    })
    expect(tokenCalls(gateway)).to.equal(1)
  })
})

describe('AccessKeyTokenSource: environment and printing', () => {
  it('fromEnv() reads PONTUSX_ACCESS_KEY and PONTUSX_WALLET_URL', () => {
    const tokens = AccessKeyTokenSource.fromEnv({
      env: {
        PONTUSX_ACCESS_KEY: ` ${ACCESS_KEY} `,
        PONTUSX_WALLET_URL: `${WALLET_URL}/`
      }
    })
    expect(tokens.gateway).to.equal(GATEWAY)
    expect(tokens.keyId).to.equal(KEY_ID)
    expect(AccessKeyTokenSource.gatewayUrl(GATEWAY)).to.equal(GATEWAY)
    expect(() =>
      AccessKeyTokenSource.fromEnv({ env: { PONTUSX_WALLET_URL: WALLET_URL } })
    ).to.throw(/PONTUSX_ACCESS_KEY \(or PONTUSX_ACCESS_KEY_FILE\) is not set/)
    expect(() =>
      AccessKeyTokenSource.fromEnv({ env: { PONTUSX_ACCESS_KEY: ACCESS_KEY } })
    ).to.throw(/PONTUSX_WALLET_URL is not set/)
  })

  it('never shows the key or a token in JSON, inspect, toString or keys', async () => {
    const gateway = mockGateway()
    const tokens = source(gateway)
    const token = await tokens.getToken()
    const printed = [
      JSON.stringify(tokens),
      inspect(tokens, { showHidden: true, depth: 5 }),
      String(tokens),
      `${tokens}`,
      JSON.stringify(Object.entries(tokens))
    ].join('\n')
    expect(printed).to.contain(KEY_ID)
    expect(printed).not.to.contain(ACCESS_KEY)
    expect(printed).not.to.contain(ACCESS_KEY.slice(21, 64))
    expect(printed).not.to.contain(token)
    expect(JSON.parse(JSON.stringify(tokens))).to.include({
      keyId: KEY_ID,
      hasToken: true
    })
  })
})

describe('AccessKeyTokenSource: deployed MCP servers', () => {
  it('reads PONTUSX_ACCESS_KEY_FILE, refuses both variables, and never prints the path or key', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = mkdtempSync(join(tmpdir(), 'pxk-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'access-key')
    writeFileSync(file, `${ACCESS_KEY}\n`)
    const tokens = AccessKeyTokenSource.fromEnv({
      env: { PONTUSX_ACCESS_KEY_FILE: file, PONTUSX_WALLET_URL: WALLET_URL }
    })
    expect(tokens.keyId).to.equal(KEY_ID)
    expect(JSON.stringify(tokens)).not.to.contain(file)
    expect(() =>
      AccessKeyTokenSource.fromEnv({
        env: {
          PONTUSX_ACCESS_KEY_FILE: file,
          PONTUSX_ACCESS_KEY: ACCESS_KEY,
          PONTUSX_WALLET_URL: WALLET_URL
        }
      })
    ).to.throw(/both set/)
    const missing = (() => {
      try {
        AccessKeyTokenSource.fromEnv({
          env: {
            PONTUSX_ACCESS_KEY_FILE: join(dir, 'nope'),
            PONTUSX_WALLET_URL: WALLET_URL
          }
        })
      } catch (error) {
        return error as WaltIdWalletError
      }
    })()
    expect(missing?.code).to.equal('access_key_missing')
    expect(missing?.message).to.contain('ENOENT')
    expect(missing?.message).not.to.contain(dir)
  })

  it('picks up a rotated key from the file once the old one is refused', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const { makeAccessKey } = await import('../mocks/apiGateway.js')
    const dir = mkdtempSync(join(tmpdir(), 'pxk-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'key')
    writeFileSync(file, ACCESS_KEY)
    const gateway = mockGateway()
    const tokens = new AccessKeyTokenSource({
      gateway: GATEWAY,
      accessKeyFile: file,
      fetchImpl: gateway.fetchImpl
    })
    const first = await tokens.getToken()
    // Rotation: the old key is revoked, the new one is mounted
    const rotated = makeAccessKey()
    gateway.keys.set(rotated, { id: KEY_ID })
    ;(gateway.keys.get(ACCESS_KEY) as { state?: string }).state = 'key_revoked'
    writeFileSync(file, `${rotated}\n`)
    tokens.invalidate(first)
    const second = await tokens.getToken()
    expect(second).not.to.equal(first)
    expect(gateway.tokenRequests.at(-1)?.get('client_secret')).to.equal(rotated)
    expect(tokenCalls(gateway)).to.equal(3)

    // Same key in the file: refused once, not sent again
    ;(gateway.keys.get(rotated) as { state?: string }).state = 'key_revoked'
    tokens.invalidate(second)
    await expect(tokens.getToken()).rejects.toMatchObject({
      code: 'key_revoked'
    })
    await expect(tokens.getToken()).rejects.toMatchObject({
      code: 'key_revoked'
    })
    expect(tokenCalls(gateway)).to.equal(4)
  })

  it('sends the actor on wallet calls only, and validates it', async () => {
    let user = 'user-42'
    const gateway = mockGateway()
    const tokens = source(gateway, { actor: () => user })
    const wallet = client(gateway, tokens)
    await wallet.account()
    expect(gateway.calls[0].headers.get('x-access-key-actor')).to.equal(null)
    expect(gateway.calls[1].headers.get('x-access-key-actor')).to.equal(
      'user-42'
    )
    user = 'bad\nvalue'
    await expect(wallet.account()).rejects.toMatchObject({
      code: 'invalid_request'
    })
    expect(() => source(gateway, { actor: 'x'.repeat(129) })).to.throw(
      /actor must be printable ASCII/
    )
    expect(() => source(gateway, { actor: 'ü' })).to.throw(/printable ASCII/)
  })

  it('applies the shared actor rule: spaces yes, blanks, keys, tokens and JWTs no', async () => {
    const gateway = mockGateway()
    for (const ok of ['Jane Doe', 'user-42', '~', 'x'.repeat(128), 'eyJ only'])
      expect(actorProblem(ok), ok).to.equal(undefined)
    for (const bad of [
      '',
      ' ',
      '   ',
      'x'.repeat(129),
      'tab\there',
      'ü',
      'pxk_abc',
      'PXT_abc',
      'user pXk_1',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln',
      'Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.'
    ])
      expect(actorProblem(bad), bad).to.be.a('string')
    // A JWT is recognised by its case-sensitive `eyJ` start only
    expect(actorProblem('EYJa.b.c')).to.equal(undefined)

    for (const bad of [' ', 'pxt_x', 'a.eyJx.y.z'])
      expect(() => source(gateway, { actor: bad }), bad).to.throw(
        WaltIdWalletError
      )

    let user: string | undefined = 'Jane Doe'
    const tokens = source(gateway, { actor: () => user })
    const wallet = client(gateway, tokens)
    await wallet.account()
    expect(gateway.calls.at(-1)?.headers.get('x-access-key-actor')).to.equal(
      'Jane Doe'
    )
    user = undefined
    await wallet.account()
    expect(gateway.calls.at(-1)?.headers.get('x-access-key-actor')).to.equal(
      null
    )
    const before = gateway.calls.length
    for (const bad of ['', '  ', `pxk_${'a'.repeat(10)}`]) {
      user = bad
      await expect(wallet.account(), bad).rejects.toMatchObject({
        code: 'invalid_request'
      })
    }
    // Refused before anything was sent
    expect(gateway.calls.length).to.equal(before)
  })

  it('refreshes for days with one request per renewal, shared by concurrent callers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const gateway = mockGateway({ expiresIn: 600 })
    const tokens = source(gateway)
    const seen = new Set<string>()
    for (let step = 0; step < 3 * 24 * 6; step++) {
      const batch = await Promise.all(
        Array.from({ length: 5 }, () => tokens.getToken())
      )
      expect(new Set(batch).size).to.equal(1)
      seen.add(batch[0])
      vi.setSystemTime(Date.now() + 600_000)
    }
    expect(seen.size).to.equal(3 * 24 * 6)
    expect(tokenCalls(gateway)).to.equal(3 * 24 * 6)
  })
})
