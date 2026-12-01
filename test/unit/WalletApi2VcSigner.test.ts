import { generateKeyPairSync, sign } from 'node:crypto'
import { verifyMessage } from 'ethers'
import type { JWK } from 'jose'
import { describe, expect, it, vi } from 'vitest'
import { assertValid } from '../../src/ddo/index.js'
import { AccessKeyTokenSource } from '../../src/identity/waltid/accessKey.js'
import { defaultHint } from '../../src/identity/waltid/gatewayErrors.js'
import { assertSignedDdo } from '../../src/publish/envelope.js'
import { decodeCredential } from '../../src/signing/vc.js'
import {
  ddoAddressProofMessage,
  WalletApi2VcSigner
} from '../../src/signing/walletApi2.js'
import { getAssetFixture } from '../fixtures/Asset.js'
import {
  ACCESS_KEY,
  ADDRESS,
  addressProofProblem,
  b64url,
  type Call,
  signer as chainSigner,
  ddoPayload,
  GATEWAY,
  type GatewayOptions,
  ISSUER,
  mockGateway,
  OTHER_ADDRESS,
  paths,
  refusal
} from '../mocks/apiGateway.js'

/** A key that may present and sign DDOs. */
const SIGNING: GatewayOptions = {
  scope: {
    actions: ['present', 'sign_ddo'],
    ddoSigning: true,
    presentAsOrg: true
  }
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
      signer: chainSigner(),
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
    const posted = JSON.parse(sign.body)
    // The address proof travels next to the DDO, which wallet-api2 signs without it
    expect(posted.addressProof).to.have.keys('message', 'signature')
    expect(posted).not.to.have.property('additionalProofs')
    expect(addressProofProblem(sign.body, ADDRESS)).to.equal(undefined)
    const body = JSON.parse(ddoPayload(sign.body))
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
        const input = `${b64url(JSON.stringify({ alg: 'ES256K', kid }))}.${b64url(ddoPayload(call.body))}`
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

    // Any did:web issuer needs present-as-org, an explicit one and the key's own default
    // alike (wallet-api2 refuses both), before anything is minted
    const asOrg = signingGateway({
      scope: {
        presentAsOrg: false,
        signing: { keyId: 'k', did: 'did:jwk:wallet' }
      }
    })
    await expect(
      vcSigner(asOrg, { issuer: ISSUER }).getIssuer()
    ).rejects.toMatchObject({ code: 'did_web_holder_disabled' })
    const defaultDidWeb = signingGateway({ scope: { presentAsOrg: false } })
    const refused = await vcSigner(defaultDidWeb)
      .getIssuer()
      .catch((e) => e)
    expect(refused.code).to.equal('did_web_holder_disabled')
    expect(refused.hint).to.match(/present as the organisation/)
    expect(defaultDidWeb.calls.some((c) => c.path.endsWith('/sign'))).to.equal(
      false
    )
    // The wallet's own did:jwk needs no grant
    expect(await vcSigner(asOrg).getIssuer()).to.equal('did:jwk:wallet')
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
      fetchImpl: gateway.fetchImpl,
      signer: chainSigner()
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
              `${b64url(JSON.stringify({ alg: 'ES256', kid: 'did:web:evil.test#k' }))}.${b64url(ddoPayload(call.body))}.c2ln`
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
              `${b64url(JSON.stringify({ alg: 'ES256', kid: `${ISSUER}#k` }))}.${b64url(ddoPayload(call.body))}.${'a'.repeat(2000)}`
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

  describe('DDO address proof', () => {
    it('signs the proof with the chain signer, also when the wallet is pinned', async () => {
      const gateway = signingGateway()
      const signer = vcSigner(gateway, { walletId: 'w-key' })
      const prepared = {
        ...signer.prepareDocument(ddoFixture()),
        issuer: ISSUER
      } as Record<string, unknown>
      await signer.sign(prepared)
      const sign = gateway.calls.find((c) => c.path.endsWith('/sign')) as Call
      const { addressProof } = JSON.parse(sign.body)
      const lines = addressProof.message.split('\n')
      expect(lines[0]).to.equal('Pontus-X DDO signing v1')
      expect(lines[1]).to.equal(
        `chainId: ${(prepared.credentialSubject as { chainId: number }).chainId}`
      )
      expect(lines[2]).to.equal(`did: ${prepared.id}`)
      expect(lines[3]).to.match(/^payloadSha256: [0-9a-f]{64}$/)
      expect(lines[4]).to.match(/^issuedAt: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
      expect(
        verifyMessage(addressProof.message, addressProof.signature)
      ).to.equal(ADDRESS)
      expect(gateway.problems).to.deep.equal([])
      expect(
        ddoAddressProofMessage({
          chainId: 1,
          did: 'did:ope:x',
          payloadSha256: 'ab',
          issuedAt: '2026-12-01T00:00:00Z'
        })
      ).to.equal(
        'Pontus-X DDO signing v1\nchainId: 1\ndid: did:ope:x\npayloadSha256: ab\nissuedAt: 2026-12-01T00:00:00Z'
      )
    })

    it('adds one proof per additional DDO, in order', async () => {
      const gateway = signingGateway()
      const signer = vcSigner(gateway)
      const prepared = {
        ...signer.prepareDocument(ddoFixture()),
        issuer: ISSUER,
        additionalDdos: [
          { type: 'a', data: 'first' },
          { id: 'did:ope:other', credentialSubject: { chainId: 100, x: 1.5 } }
        ]
      }
      const { jwt } = await signer.sign(prepared)
      const sign = gateway.calls.find((c) => c.path.endsWith('/sign')) as Call
      const posted = JSON.parse(sign.body)
      expect(posted.additionalProofs).to.have.length(2)
      // An entry without its own DID and chain names the asset's; one with them names its own
      expect(posted.additionalProofs[0].message).to.contain(
        `did: ${(prepared as Record<string, unknown>).id}`
      )
      expect(posted.additionalProofs[1].message).to.contain('chainId: 100')
      expect(posted.additionalProofs[1].message).to.contain(
        'did: did:ope:other'
      )
      expect(gateway.problems).to.deep.equal([])
      expect(() => assertSignedDdo(jwt, prepared)).not.to.throw()
      // Proofs in the wrong order are refused by the gateway
      const swapped = JSON.stringify({
        ...posted,
        additionalProofs: [...posted.additionalProofs].reverse()
      })
      expect(addressProofProblem(swapped, ADDRESS)).to.match(
        /additionalProofs\[0\]/
      )
    })

    it('fails locally with signer_failed before minting: no signer, or not the token address', async () => {
      const gateway = signingGateway()
      const none = vcSigner(gateway, { signer: undefined })
      await expect(none.getIssuer()).rejects.toMatchObject({
        code: 'signer_failed',
        hint: expect.stringMatching(/pass signer/)
      })
      expect(paths(gateway)).to.deep.equal([])

      // A pinned address whose wallet is not the chain signer's
      const other = signingGateway({
        scope: {
          wallets: [{ walletId: 'w-key', address: OTHER_ADDRESS.toLowerCase() }]
        }
      })
      const thrown = await vcSigner(other, { walletId: 'w-key' })
        .getIssuer()
        .catch((e) => e)
      expect(thrown.code).to.equal('signer_failed')
      expect(thrown.message).to.contain(
        'is not the address of the access token'
      )
      expect(other.calls.some((c) => c.path.endsWith('/sign'))).to.equal(false)
    })

    it('the gateway refuses a missing or forged proof with ddo_address_proof_invalid', async () => {
      for (const tamper of [
        (body: Record<string, unknown>) => {
          delete body.addressProof
        },
        (body: Record<string, unknown>) => {
          body.addressProof = {
            ...(body.addressProof as object),
            signature: `0x${'11'.repeat(65)}`
          }
        },
        (body: Record<string, unknown>) => {
          ;(body.credentialSubject as Record<string, unknown>).chainId = 1
        }
      ]) {
        const gateway = signingGateway()
        const fetchImpl = (async (
          input: string | URL | Request,
          init?: RequestInit
        ) => {
          if (
            String(input).endsWith('/sign') &&
            typeof init?.body === 'string'
          ) {
            const body = JSON.parse(init.body)
            tamper(body)
            return gateway.fetchImpl(input, {
              ...init,
              body: JSON.stringify(body)
            })
          }
          return gateway.fetchImpl(input, init)
        }) as typeof fetch
        const signer = vcSigner(gateway, { fetchImpl })
        const prepared = {
          ...signer.prepareDocument(ddoFixture()),
          issuer: ISSUER
        }
        const thrown = await signer.sign(prepared).catch((e) => e)
        expect(thrown.code).to.equal('ddo_address_proof_invalid')
        expect(thrown.status).to.equal(403)
        expect(defaultHint('ddo_address_proof_invalid')).to.equal(
          "Developer: sign with the wallet's address, the same account that publishes."
        )
      }
    })
  })

  it('takes the wallet from auth/account when a custom source does not name it', async () => {
    const gateway = signingGateway()
    const inner = new AccessKeyTokenSource({
      gateway: GATEWAY,
      accessKey: ACCESS_KEY,
      scopes: ['sign_ddo'],
      fetchImpl: gateway.fetchImpl
    })
    const custom = {
      getToken: () => inner.getToken(),
      invalidate: (token?: string) => inner.invalidate(token),
      authorize: (request: { method: string; url: string }) =>
        inner.authorize(request),
      endpoint: GATEWAY,
      scopes: ['sign_ddo'],
      check: () => inner.check()
    }
    const signer = new WalletApi2VcSigner({
      tokenSource: custom,
      resolveVerificationKey: gateway.resolveVerificationKey,
      signer: chainSigner(),
      fetchImpl: gateway.fetchImpl
    })
    expect(await signer.getIssuer()).to.equal(ISSUER)
    const prepared = { ...signer.prepareDocument(ddoFixture()), issuer: ISSUER }
    await signer.sign(prepared)
    expect(gateway.calls.at(-1)?.path).to.equal('wallet/w-key/keys/key-1/sign')
  })

  it('prepareDocument() writes the type sign() sends, so the returned DDO is the signed one', async () => {
    const gateway = signingGateway()
    const signer = vcSigner(gateway)
    const prepared = signer.prepareDocument({
      ...ddoFixture(),
      type: 'VerifiableCredential'
    })
    expect(prepared.type).to.deep.equal(['VerifiableCredential'])
    prepared.issuer = ISSUER
    const { jwt } = await signer.sign(prepared)
    expect(decodeCredential(jwt).type).to.deep.equal(prepared.type)
  })
})
