import { inspect } from 'node:util'
import { EmbeddedJWK, jwtVerify } from 'jose'
import { afterEach, describe, expect, it } from 'vitest'
import { WaltIdWalletError } from '../../src/identity/waltid/client.js'
import { DpopKey } from '../../src/identity/waltid/dpop.js'
import { quoteText } from '../../src/identity/waltid/gatewayErrors.js'
import { maskAccessSecrets } from '../../src/log/credentials.js'
import type { DebugEvent } from '../../src/log/debug.js'
import { debugRaw, resetDebug, setDebug } from '../../src/log/debug.js'
import { sanitize } from '../../src/node/messages.js'
import {
  ACCESS_KEY,
  challenge,
  GATEWAY,
  mockGateway,
  preparation,
  refusal,
  sha256url,
  withKey
} from '../mocks/apiGateway.js'
import { findSecrets } from '../secretScan.js'

afterEach(() => {
  resetDebug({})
})

describe('redaction of access keys, access tokens, DPoP proofs and the DPoP key', () => {
  it('prints no key, token, proof or private key at any debug tier', async () => {
    for (const level of ['sensitive', 'secrets'] as const) {
      const events: DebugEvent[] = []
      setDebug({ level, sink: (event) => events.push(event) })
      const gateway = mockGateway({
        handle: (call, count) =>
          call.path.endsWith('/submit-handle') && count === 1
            ? refusal('token_expired')
            : undefined
      })
      const credentials = withKey(gateway)
      await credentials.prepare(preparation())
      await credentials.present(challenge())

      const token = await credentials.tokenSource.getToken()
      const proof = gateway.proofs.at(-1) as string
      debugRaw('wallet', `wallet/w${token}/keys/k-${proof} ${ACCESS_KEY}`, {
        [`w${token}`]: 'account',
        [`eyJ-prefix-${proof}`]: 'proof',
        headers: { Authorization: `DPoP ${token}`, DPoP: proof },
        dpop: proof,
        body: `grant_type=client_credentials&client_secret=${ACCESS_KEY}`,
        text: `sent Authorization: DPoP ${token} with DPoP: ${proof}`,
        key: await DpopKey.create(),
        source: credentials.tokenSource
      })

      expect(events.at(-1)).toMatchObject({
        tier: level,
        message: 'wallet/w<redacted>/keys/k-<redacted> <redacted>',
        data: { 'w<redacted>': 'account', '<redacted>': 'proof' }
      })
      const printed = JSON.stringify(events)
      expect(events.length).to.be.greaterThan(0)
      for (const secret of [
        ACCESS_KEY,
        ...gateway.tokens.keys(),
        ...gateway.proofs
      ])
        expect(printed).not.to.contain(secret)
      expect(printed).not.to.match(/px[kt]_[A-Za-z0-9_-]{8}/)
      expect(printed).not.to.match(/"d":/)
      resetDebug({})
    }
  })

  it('the secret scan fails on a key, a token or a DPoP credential', () => {
    const token = `pxt_${'a'.repeat(43)}`
    for (const line of [
      `using ${ACCESS_KEY}`,
      `token ${token}`,
      `Authorization: DPoP ${token}`
    ])
      expect(findSecrets(line), line).not.to.deep.equal([])
    expect(findSecrets('Authorization: DPoP <redacted>')).to.deep.equal([])
  })

  it('masks short alphabetic Bearer and Basic credentials, and keeps DPoP prose', () => {
    for (const scheme of ['Bearer', 'Basic']) {
      expect(
        sanitize(`upstream rejected ${scheme} sesame`, 300, null)
      ).to.equal(`upstream rejected ${scheme} <redacted>`)
    }
    expect(sanitize('The DPoP proof is invalid', 300, null)).to.equal(
      'The DPoP proof is invalid'
    )
  })

  it('redacts keys and tokens from error text', () => {
    const token = `pxt_${'a'.repeat(43)}`
    const text = sanitize(
      `refused Authorization: DPoP ${token}, wallet${token}, key ${ACCESS_KEY}`,
      500,
      null
    )
    expect(text).not.to.contain(token)
    expect(text).not.to.contain(ACCESS_KEY)
    expect(text).not.to.contain(ACCESS_KEY.slice(21, 64))
    expect(text).to.contain('<redacted>')
  })

  it('masks JSON- and percent-escaped keys and tokens', () => {
    const token = `pxt_${'b'.repeat(43)}`
    const body = ACCESS_KEY.slice(4)
    for (const escaped of [
      `{"key":"pxk\\u005f${body}"}`,
      `{"key":"pxk\\u005F${body}"}`,
      `{"t":"p\\u0078t_${token.slice(4)}"}`,
      `{"msg":"see \\"${ACCESS_KEY}\\""}`,
      `key=pxk%5F${body}`
    ]) {
      const masked = maskAccessSecrets(escaped)
      expect(masked, escaped).to.contain('<redacted>')
      expect(masked).not.to.contain(ACCESS_KEY.slice(21, 64))
      expect(masked).not.to.contain(token.slice(4))
      // The secrets tier masks it too
      const error = new WaltIdWalletError('x', escaped)
      expect(error.message).not.to.contain(ACCESS_KEY.slice(21, 64))
    }
    // Text without a secret is not changed by the escape pass
    for (const plain of ['100% done', 'C:\\path\\to', 'DPoP proof missing'])
      expect(maskAccessSecrets(plain)).to.equal(plain)
  })

  it('masks identifiers before quoting and in error messages, codes and hints', async () => {
    const token = 'pxt_abcdefghijklmnopqrstuvwxyz'
    const proof = await (await DpopKey.create()).proof('GET', GATEWAY, token)
    for (const secret of [token, proof, ACCESS_KEY]) {
      expect(quoteText(`key-${secret}`, 15)).to.equal('"key-<redacted>"')
      const error = new WaltIdWalletError(`wallet/${secret}`, 'refused', 401, {
        hint: `not ${secret}`
      })
      expect(error.message).to.contain('wallet/<redacted>')
      expect(JSON.stringify(error)).not.to.contain(secret)
      expect(inspect(error)).not.to.contain(secret)
    }
  })

  it('a DPoP key shows only its thumbprint', async () => {
    const key = await DpopKey.create()
    expect(JSON.parse(JSON.stringify(key))).to.deep.equal({
      thumbprint: key.thumbprint
    })
    expect(inspect(key)).to.equal(
      `DpopKey ${JSON.stringify({ thumbprint: key.thumbprint })}`
    )
    expect(Object.keys(key)).not.to.include('privateKey')
    const proof = await key.proof('POST', `${GATEWAY}/x?y=1#z`, 'pxt_t')
    const { payload } = await jwtVerify(proof, EmbeddedJWK)
    expect(payload.htu).to.equal(`${GATEWAY}/x`)
    expect(payload.ath).to.equal(sha256url('pxt_t'))
  })
})
