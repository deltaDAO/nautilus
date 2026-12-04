/**
 * Uses ocean.js's real address data: OP Sepolia lists `FixedPrice` and
 * `FixedPriceEnterprise`, Pontus-X devnet only `FixedPrice`.
 */
import { ConfigHelper } from '@oceanprotocol/lib'
import { Wallet } from 'ethers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Nautilus, type NautilusOptions } from '../../src/index.js'
import {
  enterpriseFixedRateExchangeAddress,
  getOceanConfig
} from '../../src/utils/index.js'

/** Set to replace the address data `getOceanArtifactsAddressesByChainId` answers. */
const addressData = vi.hoisted(() => ({
  override: undefined as
    | ((chainId: number, actual: Record<string, unknown>) => unknown)
    | undefined
}))

vi.mock('@oceanprotocol/lib', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@oceanprotocol/lib')>()

  return {
    ...actual,
    getOceanArtifactsAddressesByChainId: (chainId: number) => {
      const real = actual.getOceanArtifactsAddressesByChainId(chainId)
      return addressData.override ? addressData.override(chainId, real) : real
    }
  }
})

const OP_SEPOLIA = 11155420
const PONTUSX_DEVNET = 32456

const OP_SEPOLIA_FIXED_PRICE = '0x69B6E54Ad2b3c2801d11d8Ad56ea1d892555b776'
const OP_SEPOLIA_FIXED_PRICE_ENTERPRISE =
  '0x6976320eC365202118B4B0B0906E13DDf21633A5'
const PONTUSX_DEVNET_FIXED_PRICE = '0x8372715D834d286c9aECE1AcD51Da5755B32D505'

const CALLERS_EXCHANGE = '0x00000000000000000000000000000000000f1fe0'

function createNautilus(chainId: number, config: NautilusOptions['config']) {
  return Nautilus.create(
    Wallet.createRandom().connect({
      getNetwork: async () => ({ chainId: BigInt(chainId) })
    } as never),
    { config: { oceanNodeUri: 'https://ocean-node.example.com', ...config } }
  )
}

afterEach(() => {
  addressData.override = undefined
})

describe('fixedRateExchangeAddress default', () => {
  it("control: ocean.js's ConfigHelper fills in the plain FixedPrice", () => {
    expect(
      new ConfigHelper().getConfig(OP_SEPOLIA)?.fixedRateExchangeAddress
    ).to.equal(OP_SEPOLIA_FIXED_PRICE)
  })

  it('is the chain’s FixedPriceEnterprise where the address data lists one', async () => {
    expect(enterpriseFixedRateExchangeAddress(OP_SEPOLIA)).to.equal(
      OP_SEPOLIA_FIXED_PRICE_ENTERPRISE
    )
    expect(getOceanConfig(OP_SEPOLIA)?.fixedRateExchangeAddress).to.equal(
      OP_SEPOLIA_FIXED_PRICE_ENTERPRISE
    )

    const nautilus = await createNautilus(OP_SEPOLIA, {})

    expect(nautilus.getOceanConfig().fixedRateExchangeAddress).to.equal(
      OP_SEPOLIA_FIXED_PRICE_ENTERPRISE
    )
  })

  it('keeps the caller’s own config.fixedRateExchangeAddress', async () => {
    const nautilus = await createNautilus(OP_SEPOLIA, {
      fixedRateExchangeAddress: CALLERS_EXCHANGE
    })

    expect(nautilus.getOceanConfig().fixedRateExchangeAddress).to.equal(
      CALLERS_EXCHANGE
    )
  })

  it('keeps the plain FixedPrice when the caller passes it explicitly', async () => {
    const nautilus = await createNautilus(OP_SEPOLIA, {
      fixedRateExchangeAddress: OP_SEPOLIA_FIXED_PRICE
    })

    expect(nautilus.getOceanConfig().fixedRateExchangeAddress).to.equal(
      OP_SEPOLIA_FIXED_PRICE
    )
  })

  it('falls back to FixedPrice on a chain without FixedPriceEnterprise', async () => {
    expect(enterpriseFixedRateExchangeAddress(PONTUSX_DEVNET)).to.equal(
      undefined
    )
    expect(getOceanConfig(PONTUSX_DEVNET)?.fixedRateExchangeAddress).to.equal(
      PONTUSX_DEVNET_FIXED_PRICE
    )

    const nautilus = await createNautilus(PONTUSX_DEVNET, {})

    expect(nautilus.getOceanConfig().fixedRateExchangeAddress).to.equal(
      PONTUSX_DEVNET_FIXED_PRICE
    )
  })

  it('falls back to FixedPrice when the FixedPriceEnterprise entry is missing or not an address', async () => {
    for (const entry of [undefined, '', 'not-an-address']) {
      addressData.override = (_chainId, actual) => ({
        ...actual,
        FixedPriceEnterprise: entry
      })

      expect(enterpriseFixedRateExchangeAddress(OP_SEPOLIA)).to.equal(undefined)

      const nautilus = await createNautilus(OP_SEPOLIA, {})

      expect(nautilus.getOceanConfig().fixedRateExchangeAddress).to.equal(
        OP_SEPOLIA_FIXED_PRICE
      )
    }
  })

  it('has no default when the address data cannot be read', () => {
    addressData.override = () => {
      throw new Error('ADDRESS_FILE unreadable')
    }

    expect(enterpriseFixedRateExchangeAddress(OP_SEPOLIA)).to.equal(undefined)
    expect(getOceanConfig(OP_SEPOLIA)?.fixedRateExchangeAddress).to.equal(
      OP_SEPOLIA_FIXED_PRICE
    )
  })
})
