import { generateKeyPairSync, sign } from 'node:crypto'
import type { JWK } from 'jose'
import { describe, expect, it, vi } from 'vitest'
import { assertValid } from '../../src/ddo/index.js'
import { AccessKeyTokenSource } from '../../src/identity/waltid/accessKey.js'
import { assertSignedDdo } from '../../src/publish/envelope.js'
import { WalletApi2VcSigner } from '../../src/signing/walletApi2.js'
import { getAssetFixture } from '../fixtures/Asset.js'
import {
  ACCESS_KEY,
  ADDRESS,
  b64url,
  type Call,
  signer as chainSigner,
  GATEWAY,
  type GatewayOptions,
  ISSUER,
  mockGateway,
  OTHER_ADDRESS,
  refusal
} from '../mocks/apiGateway.js'

/** A key that may present and sign DDOs. */
const SIGNING: GatewayOptions = {
  scope: { actions: ['present', 'sign_ddo'], ddoSigning: true }
}

function signingGateway(options: GatewayOptions = {}) {
  return mockGateway({
    ...options,
    scope: { ...SIGNING.scope, ...options.scope }
  })
}

describe('WalletApi2VcSigner', () => {
  function ddoFixture(): Record<string, unknown> {
    const asset = getAssetFixture() as unknown as Record<string, unknown>
    return { ...asset, issuer: '' }
  }

  function vcSigner(
    gateway: {
      fetchImpl: typeof fetch
      resolveVerificationKey: (
        kid: string
      ) => JWK | undefined | Promise<JWK | undefined>
    },
    extra: Record<string, unknown> = {}
  ) {
    return WalletApi2VcSigner.withAccessKey({
      gateway: GATEWAY,
      accessKey: ACCESS_KEY,
      resolveVerificationKey: gateway.resolveVerificationKey,
      fetchImpl: gateway.fetchImpl,
      ...extra
    })
  }

  it('posts only the fields wallet-api2 accepts and returns the verified JWS', async () => {
    const gateway = signingGateway()
    const signer = vcSigner(gateway)
    const prepared = signer.prepareDocument(ddoFixture())
    expect(Object.keys(prepared)).to.have.members([
      '@context',
      'id',
      'type',
      'version',
      'issuer',
      'credentialSubject'
    ])
    expect(Object.keys(prepared.credentialSubject as object)).to.have.members([
      'chainId',
      'nftAddress',
      'metadata',
      'services',
      'credentials'
    ])
    // Still a valid DDO, and the document the publish flow validates is the one signed
    await assertValid(prepared)
    prepared.issuer = ISSUER

    const { jwt, issuer } = await signer.sign(prepared)
    expect(issuer).to.equal(ISSUER)

    const sign = gateway.calls.find((call) =>
      call.path.endsWith('/sign')
    ) as Call
    expect(sign.path).to.equal('wallet/w-key/keys/key-1/sign')
    const body = JSON.parse(sign.body)
    expect(
      Object.keys(body).every((key) =>
        [
          '@context',
          'id',
          'type',
          'issuer',
          'version',
          'credentialSubject',
          'additionalDdos'
        ].includes(key)
      )
    ).to.equal(true)
    expect(body).not.to.have.any.keys('iss', 'sub', 'jti')
    expect(body.type).to.deep.equal(['VerifiableCredential'])
    expect(sign.headers.get('authorization')).to.match(/^DPoP pxt_/)
    expect(gateway.problems).to.deep.equal([])
    expect(() => assertSignedDdo(jwt, prepared)).not.to.throw()
    // Its own token, with the scope sign_ddo only
    expect(gateway.tokenRequests[0].get('scope')).to.equal('sign_ddo')
  })

  it('verifies secp256k1 signatures against the exact issuer verification method', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', {
      namedCurve: 'secp256k1'
    })
    const trustedKid = `${ISSUER}#secp256k1`
    let kid = trustedKid
    let corruptSignature = false
    const gateway = signingGateway({
      handle: (call) => {
        if (!call.path.endsWith('/sign')) return undefined
        const input = `${b64url(JSON.stringify({ alg: 'ES256K', kid }))}.${b64url(call.body)}`
        const signature = sign('sha256', Buffer.from(input), {
          key: privateKey,
          dsaEncoding: 'ieee-p1363'
        })
        if (corruptSignature) signature[0] ^= 1
        return new Response(`${input}.${b64url(signature)}`)
      }
    })
    const signer = vcSigner({
      ...gateway,
      resolveVerificationKey: async (id) =>
        id === trustedKid ? publicKey.export({ format: 'jwk' }) : undefined
    })
    const ddo = signer.prepareDocument(ddoFixture())
    await expect(signer.sign(ddo)).resolves.toMatchObject({ issuer: ISSUER })
    corruptSignature = true
    await expect(signer.sign(ddo)).rejects.toMatchObject({
      code: 'signature_invalid'
    })
    corruptSignature = false
    kid = `${ISSUER}#unknown`
    await expect(signer.sign(ddo)).rejects.toMatchObject({
      code: 'signature_invalid'
    })
  })

  it('compares optional fields with their representation in the posted JSON', async () => {
    const gateway = signingGateway()
    const signer = vcSigner(gateway)
    const ddo = signer.prepareDocument(ddoFixture())
    const subject = ddo.credentialSubject as Record<string, unknown>
    subject.license = { name: 'MIT', licenseDocuments: undefined }

    const { jwt } = await signer.sign(ddo)
    const signed = JSON.parse(
      Buffer.from(jwt.split('.')[1], 'base64url').toString()
    )
    expect(signed.credentialSubject.license).to.deep.equal({ name: 'MIT' })
  })

  it('refuses a DDO with fields wallet-api2 would refuse, before sending it', async () => {
    const gateway = signingGateway()
    const thrown = await vcSigner(gateway)
      .sign(ddoFixture())
      .catch((e) => e)
    expect(thrown.message).to.match(
      /indexedMetadata[\s\S]*credentialSubject\.id/
    )
    expect(gateway.calls).to.have.length(0)
  })

  it('takes keyId and issuer from auth/account, and checks the grant before signing', async () => {
    const gateway = signingGateway({
      scope: { signing: { keyId: 'wallet-key-7', did: ISSUER } }
    })
    const signer = vcSigner(gateway)
    expect(await signer.getIssuer()).to.equal(ISSUER)
    const prepared = { ...signer.prepareDocument(ddoFixture()), issuer: ISSUER }
    await signer.sign(prepared).catch(() => undefined)
    expect(gateway.calls.find((c) => c.path.endsWith('/sign'))?.path).to.equal(
      'wallet/w-key/keys/wallet-key-7/sign'
    )

    for (const [options, code] of [
      [{ scope: { ddoSigning: false } }, 'ddo_signing_disabled'],
      [{ scope: { actions: ['present'] } }, 'invalid_scope']
    ] as [GatewayOptions, string][]) {
      const refusing = signingGateway(options)
      await expect(vcSigner(refusing).getIssuer()).rejects.toMatchObject({
        code
      })
      expect(refusing.calls.some((c) => c.path.endsWith('/sign'))).to.equal(
        false
      )
    }

    // An explicit did:web issuer other than the key's needs present-as-org
    const asOrg = signingGateway({
      scope: { signing: { keyId: 'k', did: 'did:jwk:wallet' } }
    })
    await expect(
      vcSigner(asOrg, { issuer: ISSUER }).getIssuer()
    ).rejects.toMatchObject({ code: 'did_web_holder_disabled' })
  })

  it("picks the wallet of the chain signer's address, and codes a failing signer", async () => {
    const gateway = signingGateway({
      scope: {
        wallets: [
          { walletId: 'w-other', address: OTHER_ADDRESS.toLowerCase() },
          { walletId: 'w-key', address: ADDRESS.toLowerCase() }
        ]
      }
    })
    const signer = vcSigner(gateway, { signer: chainSigner() })
    expect(await signer.getIssuer()).to.equal(ISSUER)
    expect(gateway.tokenRequests[0].get('address')).to.equal(ADDRESS)

    const broken = vcSigner(signingGateway(), {
      signer: {
        getAddress: vi.fn(async () => Promise.reject(new Error('KMS down')))
      }
    })
    await expect(broken.getIssuer()).rejects.toMatchObject({
      code: 'signer_failed'
    })
  })

  it('fromEnv() and a token source of its own; nothing secret in its JSON', async () => {
    const gateway = signingGateway()
    const signer = WalletApi2VcSigner.fromEnv({
      env: {
        PONTUSX_ACCESS_KEY: ACCESS_KEY,
        PONTUSX_WALLET_URL: 'https://wallet.test.invalid'
      },
      resolveVerificationKey: gateway.resolveVerificationKey,
      fetchImpl: gateway.fetchImpl
    })
    expect(signer.tokenSource).to.be.instanceOf(AccessKeyTokenSource)
    expect(signer.tokenSource.scopes).to.deep.equal(['sign_ddo'])
    await signer.getIssuer()
    expect(JSON.stringify(signer)).not.to.contain(ACCESS_KEY)
    expect(JSON.stringify(signer)).not.to.match(/pxt_/)
  })

  it('needs keyId and issuer with a token source that is not an access key', () => {
    expect(
      () =>
        new WalletApi2VcSigner({
          tokenSource: {
            getToken: async () => 'hanko',
            invalidate: () => undefined
          },
          walletApi: 'https://wallet-api.test.invalid',
          resolveVerificationKey: () => undefined
        })
    ).to.throw(/needs keyId and issuer/)
  })

  it('passes the server refusals on with their codes', async () => {
    const prepared = {
      ...vcSigner(signingGateway()).prepareDocument(ddoFixture()),
      issuer: ISSUER
    }
    for (const code of [
      'scope_not_enabled',
      'ddo_signing_disabled',
      'ddo_publisher_mismatch',
      'ddo_shape_invalid'
    ]) {
      const refusing = signingGateway({
        handle: (call) =>
          call.path.endsWith('/sign') ? refusal(code) : undefined
      })
      const thrown = await vcSigner(refusing)
        .sign(prepared)
        .catch((e) => e)
      expect(thrown.code, code).to.equal(code)
      expect(thrown.status).to.equal(403)
      expect(thrown.hint).to.be.a('string')
    }
  })

  it('refuses a JWS of another key or another document', async () => {
    const prepared = () => {
      const s = vcSigner(signingGateway())
      return { ...s.prepareDocument(ddoFixture()), issuer: ISSUER }
    }
    const otherKid = signingGateway({
      handle: (call) =>
        call.path.endsWith('/sign')
          ? new Response(
              `${b64url(JSON.stringify({ alg: 'ES256', kid: 'did:web:evil.test#k' }))}.${b64url(call.body)}.c2ln`
            )
          : undefined
    })
    expect(
      (
        await vcSigner(otherKid)
          .sign(prepared())
          .catch((e) => e)
      ).message
    ).to.match(/not with a verification method of did:web:org\.test/)

    const otherDoc = signingGateway({
      handle: (call) =>
        call.path.endsWith('/sign')
          ? new Response(
              `${b64url(JSON.stringify({ alg: 'ES256', kid: `${ISSUER}#k` }))}.${b64url('{"id":"x"}')}.c2ln`
            )
          : undefined
    })
    expect(
      (
        await vcSigner(otherDoc)
          .sign(prepared())
          .catch((e) => e)
      ).message
    ).to.match(/other than the DDO credential/)

    const huge = signingGateway({
      handle: (call) =>
        call.path.endsWith('/sign')
          ? new Response(
              `${b64url(JSON.stringify({ alg: 'ES256', kid: `${ISSUER}#k` }))}.${b64url(call.body)}.${'a'.repeat(2000)}`
            )
          : undefined
    })
    expect(
      (
        await vcSigner(huge)
          .sign(prepared())
          .catch((e) => e)
      ).message
    ).to.match(/more than the 1024/)
  })
})
