import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { verifyMessage, Wallet } from 'ethers'
import { describe, expect, it } from 'vitest'
import {
  ddoAddressProofMessage,
  ddoProofPayloadSha256
} from '../../src/signing/walletApi2.js'
import { canonicalJson } from '../../src/utils/jcs.js'
import { addressProofProblem, jcsSha256 } from '../mocks/apiGateway.js'

/** The reference implementation, to compare against. */
const canonicalize = createRequire(import.meta.url)('canonicalize') as (
  value: unknown
) => string

describe('canonicalJson (RFC 8785)', () => {
  it('writes the RFC 8785 examples', () => {
    // RFC 8785 §3.2.2: numbers as ECMAScript writes them, the string escapes of JSON
    const input = JSON.parse(
      '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}'
    )
    expect(canonicalJson(input)).to.equal(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}'
    )
    // RFC 8785 §3.2.3: member names sorted by UTF-16 code units
    const sorted = JSON.parse(
      '{"\\u20ac":"Euro Sign","\\r":"Carriage Return","\\ufb33":"Hebrew Letter Dalet With Dagesh","1":"One","\\ud83d\\ude00":"Emoji: Grinning Face","\\u0080":"Control","\\u00f6":"Latin Small Letter O With Diaeresis"}'
    )
    expect(canonicalJson(sorted)).to.equal(
      '{"\\r":"Carriage Return","1":"One","\u0080":"Control","\u00f6":"Latin Small Letter O With Diaeresis","\u20ac":"Euro Sign","\ud83d\ude00":"Emoji: Grinning Face","\ufb33":"Hebrew Letter Dalet With Dagesh"}'
    )
  })

  it('agrees with the reference implementation, and refuses what JCS cannot write', () => {
    for (const value of [
      { b: [1, -0, 1e21, 1e-7, 0.1 + 0.2], a: { z: null, y: 'x' } },
      [undefined, { k: undefined, n: 5 }],
      'plain',
      0
    ])
      expect(canonicalJson(value)).to.equal(canonicalize(value))
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      { n: 1n },
      '\ud800',
      { '\udc00': 1 }
    ])
      expect(() => canonicalJson(bad)).to.throw(TypeError)
  })
})

describe('DDO address proof test vector', () => {
  // The shared vector of PR B (pontus-x-stack docs/access-keys/ddo-proof-vector.json), copied
  // as it is. wallet-api2 checks the same file.
  const vector = JSON.parse(
    readFileSync(
      new URL('../fixtures/ddoProofVector.json', import.meta.url),
      'utf8'
    )
  )
  const hardhat0 = new Wallet(vector.signer.privateKey)

  it('JCS, hash, message and signature of the credential match the vector', async () => {
    expect(hardhat0.address).to.equal(vector.signer.address)
    const credential = JSON.parse(vector.credentialJson)
    expect(canonicalJson(credential)).to.equal(vector.jcs)
    expect(canonicalize(credential)).to.equal(vector.jcs)
    expect(ddoProofPayloadSha256(credential)).to.equal(vector.payloadSha256)
    expect(jcsSha256(credential)).to.equal(vector.payloadSha256)
    const message = ddoAddressProofMessage({
      chainId: vector.chainId,
      did: vector.did,
      payloadSha256: vector.payloadSha256,
      issuedAt: vector.issuedAt
    })
    expect(message).to.equal(vector.message)
    expect(verifyMessage(message, vector.signature)).to.equal(
      vector.signer.address
    )
    expect(await hardhat0.signMessage(message)).to.equal(vector.signature)
  })

  it('each additional DDO proof matches the vector, naming the DDO when the entry has no DID', async () => {
    for (const entry of vector.additionalDdos) {
      const parsed = JSON.parse(entry.entryJson)
      expect(canonicalJson(parsed)).to.equal(entry.jcs)
      expect(ddoProofPayloadSha256(parsed)).to.equal(entry.payloadSha256)
      expect(entry.did).to.equal(vector.did)
      expect(entry.chainId).to.equal(vector.chainId)
      const message = ddoAddressProofMessage({
        chainId: entry.chainId,
        did: entry.did,
        payloadSha256: entry.payloadSha256,
        issuedAt: vector.issuedAt
      })
      expect(message).to.equal(entry.message)
      expect(await hardhat0.signMessage(message)).to.equal(entry.signature)
    }
  })

  it('the mock gateway accepts the request body of the vector', () => {
    expect(
      addressProofProblem(
        vector.requestBody,
        vector.signer.address,
        Date.parse(vector.issuedAt)
      )
    ).to.equal(undefined)
  })
})
