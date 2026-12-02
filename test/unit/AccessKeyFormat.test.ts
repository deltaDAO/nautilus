import { describe, expect, it } from 'vitest'
import {
  AccessKeyTokenSource,
  accessKeyChecksum,
  crc32,
  parseAccessKey
} from '../../src/identity/waltid/accessKey.js'
import { WaltIdWalletError } from '../../src/identity/waltid/client.js'
import {
  ACCESS_KEY,
  checksum,
  GATEWAY,
  KEY_ID,
  makeAccessKey
} from '../mocks/apiGateway.js'

function refusal(value: unknown): WaltIdWalletError {
  try {
    parseAccessKey(value)
  } catch (error) {
    expect(error).to.be.instanceOf(WaltIdWalletError)
    return error as WaltIdWalletError
  }
  throw new Error('accepted')
}

describe('access key format', () => {
  it('computes CRC-32 as zlib does', () => {
    expect(crc32('123456789')).to.equal(0xcbf43926)
    expect(crc32('')).to.equal(0)
  })

  it('writes the checksum as 6 base62 characters, as the mock gateway does independently', () => {
    for (const body of [
      `pxk_abcdefghijklmnop_${'0'.repeat(43)}`,
      `pxk_zzzzzzzzzzzzzzzz_${'z'.repeat(43)}`,
      `pxk_2222222222222222_${'Az9'.repeat(14)}A`
    ]) {
      const crc = accessKeyChecksum(body)
      expect(crc).to.match(/^[0-9A-Za-z]{6}$/)
      expect(crc).to.equal(checksum(body))
    }
  })

  it('reads the key id and a display form without the secret', () => {
    const parsed = parseAccessKey(ACCESS_KEY)
    expect(parsed.keyId).to.equal(KEY_ID)
    expect(parsed.display).to.equal(
      `pxk_abcdefghijklmnop…${ACCESS_KEY.slice(-4)}`
    )
    expect(parseAccessKey(`  ${ACCESS_KEY}\n`).keyId).to.equal(KEY_ID)
    // "Last 4" is the end of the full key (checksum characters), as wallet-api2's last4 and
    // the wallet UI show it, not the end of the secret
    const secret = ACCESS_KEY.slice(21, 64)
    expect(parsed.display.slice(-4)).to.equal(ACCESS_KEY.slice(-4))
    expect(parsed.display).not.to.contain(secret.slice(-4))
  })

  it('names the problem, never the value', () => {
    const secret = ACCESS_KEY.slice(21, 64)
    const flipped = `${ACCESS_KEY.slice(0, 30)}${ACCESS_KEY[30] === 'a' ? 'b' : 'a'}${ACCESS_KEY.slice(31)}`
    const cases: [unknown, string, RegExp][] = [
      [undefined, 'access_key_missing', /no access key/],
      ['  ', 'access_key_missing', /no access key/],
      [
        `pxt_${'a'.repeat(43)}`,
        'access_key_malformed',
        /access token \(pxt_…\), not an access key/
      ],
      [ACCESS_KEY.replace('pxk_', 'pxa_'), 'access_key_malformed', /pxk_/],
      [ACCESS_KEY.slice(0, -1), 'access_key_malformed', /70 characters/],
      [`${ACCESS_KEY}x`, 'access_key_malformed', /70 characters/],
      [
        ACCESS_KEY.replace('abcdefghijklmnop', 'ABCDEFGHIJKLMNOP'),
        'access_key_malformed',
        /alphabet/
      ],
      [flipped, 'access_key_malformed', /checksum mismatch/]
    ]
    for (const [value, code, message] of cases) {
      const error = refusal(value)
      expect(error.code, String(value)).to.equal(code)
      expect(error.message).to.match(message)
      expect(error.hint).to.match(/admin|PONTUSX_ACCESS_KEY/i)
      expect(error.message).not.to.contain(secret)
      if (typeof value === 'string' && value.trim())
        expect(JSON.stringify(error)).not.to.contain(value.trim())
    }
  })

  it('accepts any key of the documented regex with a matching checksum', () => {
    for (let i = 0; i < 20; i++) {
      const key = makeAccessKey('a2b3c4d5e6f7g2h3')
      expect(parseAccessKey(key).keyId).to.equal('ak_a2b3c4d5e6f7g2h3')
    }
  })

  it('checks the key when the token source is made, before anything is sent', () => {
    expect(
      () =>
        new AccessKeyTokenSource({
          gateway: GATEWAY,
          accessKey: ACCESS_KEY.slice(0, -2)
        })
    ).to.throw(/70 characters/)
  })
})
