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
  getChainContracts,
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
const OP_SEPOLIA_ENTERPRISE_FEE_COLLECTOR =
  '0x43eC0a34E1b70C7f8E579ab866F37642777727E7'
const OP_SEPOLIA_DISPENSER = '0x30E4CC2C7A9c6aA2b2Ce93586E3Df24a3A00bcDD'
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

  it('ignores FixedPriceEnterprise from an address-data entry whose FixedPrice is not ConfigHelper’s', async () => {
    // An ADDRESS_FILE keyed under another network name: ConfigHelper keeps its own
    // addresses, while the lookup by chain id finds the file's entry.
    addressData.override = (_chainId, actual) => ({
      ...actual,
      FixedPrice: CALLERS_EXCHANGE
    })

    expect(enterpriseFixedRateExchangeAddress(OP_SEPOLIA)).to.equal(undefined)
    expect(getOceanConfig(OP_SEPOLIA)?.fixedRateExchangeAddress).to.equal(
      OP_SEPOLIA_FIXED_PRICE
    )
    expect(getChainContracts(OP_SEPOLIA)).to.deep.equal({
      fixedPrice: OP_SEPOLIA_FIXED_PRICE,
      dispenser: OP_SEPOLIA_DISPENSER
    })

    const nautilus = await createNautilus(OP_SEPOLIA, {})

    expect(nautilus.getOceanConfig().fixedRateExchangeAddress).to.equal(
      OP_SEPOLIA_FIXED_PRICE
    )
  })

  it('takes FixedPriceEnterprise and its fee collector from the entry with ConfigHelper’s FixedPrice', () => {
    addressData.override = (_chainId, actual) => ({
      ...actual,
      FixedPrice: OP_SEPOLIA_FIXED_PRICE.toLowerCase()
    })

    expect(getChainContracts(OP_SEPOLIA)).to.deep.equal({
      fixedPrice: OP_SEPOLIA_FIXED_PRICE,
      dispenser: OP_SEPOLIA_DISPENSER,
      fixedPriceEnterprise: OP_SEPOLIA_FIXED_PRICE_ENTERPRISE,
      enterpriseFeeCollector: OP_SEPOLIA_ENTERPRISE_FEE_COLLECTOR
    })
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
