import { describe, expect, it, vi } from 'vitest'
import { WalletApi2CredentialProvider } from '../../src/identity/WalletApi2Provider.js'
import { CredentialPresentationError } from '../../src/identity/WaltIdProvider.js'
import { AccessKeyTokenSource } from '../../src/identity/waltid/accessKey.js'
import {
  ACCESS_KEY_CODES,
  accessKeyCodeReason,
  defaultHint,
  OUT_OF_SCOPE_CODES
} from '../../src/identity/waltid/gatewayErrors.js'
import { WalletApi2HttpClient } from '../../src/identity/waltid/wallet2.js'
import {
  ACCESS_KEY,
  ADDRESS,
  challenge,
  json,
  KEY_ID,
  mockGateway,
  OTHER_ADDRESS,
  oauthRefusal,
  paths,
  preparation,
  refusal,
  VERIFIER_HOST,
  WALLET_URL,
  withKey
} from '../mocks/apiGateway.js'

const account = (extra: Record<string, unknown>) =>
  json(200, {
    kind: 'access-key',
    keyId: KEY_ID,
    keyName: 'CI key',
    organization: 'org-1',
    walletId: 'w-key',
    address: ADDRESS.toLowerCase(),
    scopes: ['present'],
    credentialIds: ['cred-1'],
    ...extra
  })

describe('WalletApi2CredentialProvider.withAccessKey', () => {
  it('presents from the key wallet with an access token, without listing wallets', async () => {
    const gateway = mockGateway()
    const credentials = withKey(gateway)
    expect(credentials.tokenSource).to.be.instanceOf(AccessKeyTokenSource)

    await credentials.prepare(preparation())
    await credentials.present(challenge())

    expect(paths(gateway)).to.deep.equal([
      'auth/access-key/token',
      'auth/account',
      'wallet/w-key/credentials/present/preview-handle',
      'wallet/w-key/credentials/present/submit-handle'
    ])
    // The token is asked for the consumer, with the scope present only
    expect(Object.fromEntries(gateway.tokenRequests[0])).to.include({
      address: ADDRESS,
      scope: 'present'
    })
    for (const call of gateway.calls.slice(1)) {
      expect(call.headers.get('authorization')).to.match(/^DPoP pxt_/)
      expect(call.path).not.to.contain('?')
    }
    expect(gateway.problems).to.deep.equal([])
  })

  it('fromEnv() takes the key and the wallet URL from the environment', async () => {
    const gateway = mockGateway()
    const credentials = WalletApi2CredentialProvider.fromEnv({
      env: { PONTUSX_ACCESS_KEY: ACCESS_KEY, PONTUSX_WALLET_URL: WALLET_URL },
      fetchImpl: gateway.fetchImpl
    })
    await credentials.prepare(preparation())
    expect(credentials.tokenSource.keyId).to.equal(KEY_ID)
    expect(() => WalletApi2CredentialProvider.fromEnv({ env: {} })).to.throw(
      /PONTUSX_ACCESS_KEY/
    )
  })

  it('gives each consumer its own token, so concurrent orders do not mix wallets', async () => {
    const gateway = mockGateway({
      scope: {
        wallets: [
          { walletId: 'w-key', address: ADDRESS.toLowerCase() },
          { walletId: 'w-other', address: OTHER_ADDRESS.toLowerCase() }
        ]
      }
    })
    const credentials = withKey(gateway)
    await Promise.all([
      credentials.prepare(preparation(ADDRESS)),
      credentials.prepare(preparation(OTHER_ADDRESS))
    ])
    // B prepared while A's token request was under way, and both still present from
    // their own wallets
    await Promise.all([
      credentials.prepare(preparation(OTHER_ADDRESS)),
      credentials.present(challenge()),
      credentials.present(challenge({ consumerAddress: OTHER_ADDRESS }))
    ])
    const previews = paths(gateway).filter((p) => p.endsWith('/preview-handle'))
    expect(previews).to.have.members([
      'wallet/w-key/credentials/present/preview-handle',
      'wallet/w-other/credentials/present/preview-handle'
    ])
    expect(
      gateway.tokenRequests.map((body) => body.get('address'))
    ).to.have.members([ADDRESS, OTHER_ADDRESS])
    await credentials.tokenSource.revoke()
    expect(gateway.revoked).to.have.length(2)
  })

  it('refuses a blank expectedVerifierHost instead of skipping the host checks', () => {
    for (const blank of ['', '   '])
      expect(() =>
        withKey(mockGateway(), { expectedVerifierHost: blank })
      ).to.throw(/expectedVerifierHost/)
  })

  it('reads unboundRequests from auth/account', async () => {
    const gateway = mockGateway({ scope: { unboundRequests: true } })
    const account = await withKey(gateway).tokenSource.check()
    expect(account.unboundRequests).to.equal(true)
    const off = await withKey(mockGateway()).tokenSource.check()
    expect(off.unboundRequests).to.equal(false)
  })

  it('runs the pre-flight once per token', async () => {
    const gateway = mockGateway()
    const credentials = withKey(gateway)
    await credentials.prepare(preparation())
    await credentials.prepare(preparation())
    expect(paths(gateway).filter((p) => p === 'auth/account')).to.have.length(1)
  })

  describe('prepare() fails before a session is opened', () => {
    it('when the key has no wallet for the consumer (consumer_mismatch)', async () => {
      const gateway = mockGateway()
      const thrown = await withKey(gateway)
        .prepare(preparation(OTHER_ADDRESS))
        .catch((e) => e)
      expect(thrown).to.be.instanceOf(CredentialPresentationError)
      expect(thrown.reason).to.equal('out-of-scope')
      expect(thrown.details.code).to.equal('consumer_mismatch')
      expect(thrown.details.hint).to.match(/^Developer: order with the key/)
      expect(thrown.message).to.contain(`has no wallet for ${OTHER_ADDRESS}`)
      expect(paths(gateway)).to.deep.equal(['auth/access-key/token'])
    })

    it('when a pinned address is not the consumer', async () => {
      const gateway = mockGateway()
      const thrown = await withKey(gateway, { address: ADDRESS })
        .prepare(preparation(OTHER_ADDRESS))
        .catch((e) => e)
      expect(thrown.reason).to.equal('out-of-scope')
      expect(thrown.details.code).to.equal('consumer_mismatch')
      expect(thrown.message).to.contain(
        `acts from ${ADDRESS.toLowerCase()}, but the order is for ${OTHER_ADDRESS}`
      )
    })

    it('when a pinned walletId is not in the key', async () => {
      const gateway = mockGateway()
      const thrown = await withKey(gateway, { walletId: 'w-other' })
        .prepare(preparation())
        .catch((e) => e)
      expect(thrown.reason).to.equal('out-of-scope')
      expect(thrown.details.code).to.equal('wallet_not_in_scope')
    })

    it('when the key holds no credentials, but not for any verifier', async () => {
      const gateway = mockGateway()
      await withKey(gateway).prepare(
        preparation(ADDRESS, 'any-verifier.test.invalid')
      )

      const empty = mockGateway({
        handle: (call) =>
          call.path === 'auth/account'
            ? account({ credentialIds: [] })
            : undefined
      })
      const second = await withKey(empty)
        .prepare(preparation())
        .catch((e) => e)
      expect(second.reason).to.equal('no-matching-credential')
      expect(second.details.code).to.equal('no_presentable_credentials')
      expect(second.message).to.match(/Wallet UI → Access keys/)
    })

    it('when the token cannot present (scope)', async () => {
      const gateway = mockGateway({
        handle: (call) =>
          call.path === 'auth/account'
            ? account({ scopes: ['sign_ddo'] })
            : undefined
      })
      const thrown = await withKey(gateway)
        .prepare(preparation())
        .catch((e) => e)
      expect(thrown.reason).to.equal('out-of-scope')
      expect(thrown.details.code).to.equal('scope_not_enabled')
    })

    it('when holderDid is the did:web and the key may not present as the organisation', async () => {
      const gateway = mockGateway()
      const thrown = await withKey(gateway, { holderDid: 'did:web:org.test' })
        .prepare(preparation())
        .catch((e) => e)
      expect(thrown).to.be.instanceOf(CredentialPresentationError)
      expect(thrown.reason).to.equal('out-of-scope')
      expect(thrown.details.code).to.equal('did_web_holder_disabled')
      expect(thrown.details.hint).to.match(/present as the organisation/)

      // With the grant, or another holder, it goes on
      const asOrg = mockGateway({ scope: { presentAsOrg: true } })
      await withKey(asOrg, { holderDid: 'did:web:org.test' }).prepare(
        preparation()
      )
      await withKey(mockGateway(), { holderDid: 'did:key:z6Mk' }).prepare(
        preparation()
      )
    })

    it('runs the pre-flight again after a failure, so an admin fix takes effect', async () => {
      let credentialIds: string[] = []
      const gateway = mockGateway({
        handle: (call) =>
          call.path === 'auth/account' ? account({ credentialIds }) : undefined
      })
      const credentials = withKey(gateway)
      await expect(credentials.prepare(preparation())).rejects.toThrow()
      credentialIds = ['cred-1']
      await credentials.prepare(preparation())
      expect(paths(gateway).filter((p) => p === 'auth/account')).to.have.length(
        2
      )
    })
  })

  it('reports a credential taken out of the scope before submit', async () => {
    const gateway = mockGateway({
      handle: (call) =>
        call.path.endsWith('/submit-handle')
          ? refusal('credential_not_in_scope')
          : undefined
    })
    const thrown = await withKey(gateway)
      .present(challenge())
      .catch((e) => e)
    expect(thrown.reason).to.equal('out-of-scope')
    expect(thrown.message).to.contain('Wallet UI → Access keys')
    expect(thrown.details.code).to.equal('credential_not_in_scope')
    expect(thrown.details.hint).to.equal(
      'Admin or developer: fix credential_not_in_scope.'
    )
  })

  it('previews again once after handle_evicted', async () => {
    const gateway = mockGateway({
      handle: (call, count) =>
        call.path.endsWith('/submit-handle') && count === 1
          ? refusal('handle_evicted')
          : undefined
    })
    await withKey(gateway).present(challenge())
    expect(paths(gateway).filter((p) => p.includes('/present/'))).to.deep.equal(
      [
        'wallet/w-key/credentials/present/preview-handle',
        'wallet/w-key/credentials/present/submit-handle',
        'wallet/w-key/credentials/present/preview-handle',
        'wallet/w-key/credentials/present/submit-handle'
      ]
    )
  })

  it('adds the scope hint when wallet-api2 finds no credential combination (access_denied)', async () => {
    const gateway = mockGateway({
      handle: (call) =>
        call.path.endsWith('/preview-handle')
          ? json(200, {
              handle: 'handle-0123456789',
              preview: {
                valid: false,
                error: { code: 'access_denied', message: 'none' },
                responseUri: `https://${VERIFIER_HOST}/r`,
                transactionData: [],
                credentialOptions: []
              }
            })
          : undefined
    })
    const thrown = await withKey(gateway)
      .present(challenge())
      .catch((e) => e)
    expect(thrown.reason).to.equal('no-matching-credential')
    expect(thrown.message).to.contain(
      'presents only the credentials in its scope'
    )
  })

  describe('error mapping', () => {
    const AT_TOKEN: [string, number][] = [
      ['invalid_request', 400],
      ['unsupported_grant_type', 400],
      ['invalid_target', 400],
      ['dpop_invalid', 400],
      ['wallet_required', 400],
      ['invalid_client', 401],
      ['key_expired', 403],
      ['key_revoked', 403],
      ['key_suspended', 403],
      ['key_disabled', 403],
      ['access_keys_not_allowed_for_organization', 403],
      ['ip_not_allowed', 403]
    ]
    for (const [code, status] of AT_TOKEN)
      it(`maps ${code} at the token endpoint to reason access-key`, async () => {
        const gateway = mockGateway({
          handle: (call) =>
            call.path === 'auth/access-key/token'
              ? oauthRefusal(code, status)
              : undefined
        })
        const thrown = await withKey(gateway)
          .prepare(preparation())
          .catch((e) => e)
        expect(thrown).to.be.instanceOf(CredentialPresentationError)
        expect(thrown.reason).to.equal('access-key')
        expect(thrown.details.code).to.equal(code)
        expect(thrown.details.status).to.equal(status)
        expect(thrown.details.hint).to.equal(`Admin or developer: fix ${code}.`)
      })

    it('maps invalid_scope and wallet_not_in_scope at the token endpoint to out-of-scope', async () => {
      for (const code of ['invalid_scope', 'wallet_not_in_scope']) {
        const gateway = mockGateway({
          handle: (call) =>
            call.path === 'auth/access-key/token'
              ? oauthRefusal(code)
              : undefined
        })
        const thrown = await withKey(gateway, { walletId: 'w-key' })
          .prepare(preparation())
          .catch((e) => e)
        expect(thrown.reason, code).to.equal('out-of-scope')
      }
    })

    const ON_PREVIEW: [string, string][] = [
      ['token_invalid', 'access-key'],
      ['token_expired', 'access-key'],
      ['dpop_required', 'access-key'],
      ['access_key_not_accepted_here', 'access-key'],
      ['gateway_header_required', 'access-key'],
      ['ip_not_allowed', 'access-key'],
      ['key_revoked', 'access-key'],
      ['not_found', 'access-key'],
      ['route_not_allowed', 'out-of-scope'],
      ['scope_not_enabled', 'out-of-scope'],
      ['wallet_not_in_scope', 'out-of-scope'],
      ['verifier_unsigned_request', 'out-of-scope'],
      ['verifier_url_not_allowed', 'out-of-scope'],
      ['response_mode_not_allowed', 'out-of-scope'],
      ['credential_not_in_scope', 'out-of-scope'],
      ['consumer_required', 'out-of-scope'],
      ['consumer_mismatch', 'out-of-scope'],
      ['consumer_binding_required', 'out-of-scope'],
      ['did_web_holder_disabled', 'out-of-scope'],
      ['holder_key_mismatch', 'out-of-scope'],
      ['presentation_budget_exhausted', 'out-of-scope'],
      ['rate_limited', 'wallet-failed'],
      ['handle_expired', 'wallet-failed']
    ]
    for (const [code, reason] of ON_PREVIEW)
      it(`maps ${code} on preview-handle to reason ${reason}`, async () => {
        const gateway = mockGateway({
          handle: (call) =>
            call.path.endsWith('/preview-handle')
              ? code === 'rate_limited'
                ? json(
                    429,
                    { error: code, message: 'Too many.', hint: 'Wait.' },
                    { 'retry-after': '3' }
                  )
                : refusal(code)
              : undefined
        })
        const thrown = await withKey(gateway)
          .present(challenge())
          .catch((e) => e)
        expect(thrown).to.be.instanceOf(CredentialPresentationError)
        expect(thrown.reason).to.equal(reason)
        expect(thrown.details.code).to.equal(code)
        expect(thrown.details.hint).to.be.a('string')
        if (code === 'verifier_unsigned_request')
          expect(defaultHint(code)).to.match(
            /^Node operator: the node's verifier must sign/
          )
        if (code === 'consumer_binding_required')
          expect(defaultHint(code)).to.equal(
            'Admin: allow unbound requests on the key, or the node operator adds transaction_data.'
          )
        if (code === 'verifier_url_not_allowed')
          expect(defaultHint(code)).to.match(/public https host name/)
        if (code === 'rate_limited')
          expect(thrown.details.retryAfter).to.equal(3)
      })

    it('codes a gateway it cannot reach and names who fixes it', async () => {
      const unreachable = Object.assign(new TypeError('fetch failed'), {
        cause: { code: 'ECONNREFUSED' }
      })
      const thrown = await WalletApi2CredentialProvider.withAccessKey({
        gateway: `${WALLET_URL}/api/gateway`,
        accessKey: ACCESS_KEY,
        fetchImpl: vi.fn(async () => Promise.reject(unreachable))
      })
        .prepare(preparation())
        .catch((e) => e)
      expect(thrown.reason).to.equal('wallet-failed')
      expect(thrown.details.code).to.equal('gateway_unreachable')
      expect(thrown.details.hint).to.match(/PONTUSX_WALLET_URL/)
    })

    it('every wallet-api2 code has a reason, and every nautilus code a hint', () => {
      for (const code of ACCESS_KEY_CODES)
        expect(accessKeyCodeReason(code), code).to.equal('access-key')
      for (const code of OUT_OF_SCOPE_CODES)
        expect(accessKeyCodeReason(code), code).to.equal('out-of-scope')
      expect(accessKeyCodeReason('no_presentable_credentials')).to.equal(
        'no-matching-credential'
      )
      for (const code of [
        'access_key_missing',
        'access_key_malformed',
        'wrong_endpoint',
        'organization_mismatch',
        'consumer_mismatch',
        'wallet_mismatch',
        'gateway_unreachable',
        'network_error',
        'timeout',
        'signer_failed',
        'rate_limited',
        'invalid_client',
        'key_revoked'
      ])
        expect(defaultHint(code), code).to.match(
          /^(Developer|Admin|Operator|Platform operator|nautilus)/
        )
    })

    it('keeps wallet-setup for a Hanko token refused with 401', async () => {
      const fetchImpl = vi.fn(async () =>
        json(401, { error: 'Please log in.' })
      )
      const thrown = await new WalletApi2CredentialProvider({
        walletApi: 'https://wallet-api.test.invalid',
        token: 'hanko-jwt',
        walletId: 'w',
        wallet: new WalletApi2HttpClient({
          apiUrl: 'https://wallet-api.test.invalid',
          token: 'hanko-jwt',
          fetchImpl: fetchImpl as unknown as typeof fetch
        })
      })
        .present(challenge())
        .catch((e) => e)
      expect(thrown.reason).to.equal('wallet-setup')
    })
  })
})
