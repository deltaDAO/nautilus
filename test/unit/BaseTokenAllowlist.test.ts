/**
 * `FixedPriceEnterprise` takes any base token when the exchange is created, but every
 * purchase asks its `EnterpriseFeeCollector` whether the token is allowed and reverts if
 * not. On Optimism only native USDC is allowed, so an OCEAN-priced asset there could be
 * published and never bought. Uses ocean.js's real address data for OP Sepolia.
 */
import {
  EnterpriseFeeCollectorContract,
  type FreCreationParams
} from '@oceanprotocol/lib'
import { Interface, makeError, type Signer, Wallet } from 'ethers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PricingConfigWithoutOwner } from '../../src/@types/Publish.js'
import { assertPricingUsable } from '../../src/publish/index.js'
import { expectThrowsAsync } from '../helpers.js'

const addressData = vi.hoisted(() => ({
  override: undefined as
    | ((actual: Record<string, unknown>) => unknown)
    | undefined
}))

vi.mock('@oceanprotocol/lib', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@oceanprotocol/lib')>()

  return {
    ...actual,
    EnterpriseFeeCollectorContract: vi.fn(),
    getOceanArtifactsAddressesByChainId: (chainId: number) => {
      const real = actual.getOceanArtifactsAddressesByChainId(chainId)
      return addressData.override ? addressData.override(real) : real
    }
  }
})

const OP_SEPOLIA = 11155420
const FIXED_PRICE = '0x69B6E54Ad2b3c2801d11d8Ad56ea1d892555b776'
const FIXED_PRICE_ENTERPRISE = '0x6976320eC365202118B4B0B0906E13DDf21633A5'
const ENTERPRISE_FEE_COLLECTOR = '0x43eC0a34E1b70C7f8E579ab866F37642777727E7'
const OCEAN = '0xf26c6C93f9f1d725e149d95f8E7B2334a406aD10'
const WETH = '0x4200000000000000000000000000000000000006'

const signer = Wallet.createRandom()
const chainConfig = { chainId: OP_SEPOLIA } as never

/** Base tokens the mocked collector allows. */
let allowed: string[]
const isTokenAllowed = vi.fn(async (token: string) =>
  allowed.some((entry) => entry.toLowerCase() === token.toLowerCase())
)

function fixed(
  baseTokenAddress: string,
  fixedRateAddress = FIXED_PRICE_ENTERPRISE
) {
  const freCreationParams: Omit<FreCreationParams, 'owner'> = {
    fixedRateAddress,
    baseTokenAddress,
    baseTokenDecimals: 18,
    datatokenDecimals: 18,
    fixedRate: '1',
    marketFee: '0',
    marketFeeCollector: '0x0000000000000000000000000000000000000000'
  }

  return service({ type: 'fixed', freCreationParams })
}

function service(pricing: PricingConfigWithoutOwner) {
  return { name: 'Paid Service', id: 'svc', pricing } as never
}

function check(...services: unknown[]) {
  return assertPricingUsable({
    signer,
    chainConfig,
    services: services as never
  })
}

beforeEach(() => {
  allowed = [OCEAN]
  isTokenAllowed.mockClear()
  vi.mocked(EnterpriseFeeCollectorContract)
    .mockReset()
    .mockImplementation(function (this: void) {
      return { isTokenAllowed } as never
    } as never)
})

afterEach(() => {
  addressData.override = undefined
})

describe('base token allowlist of FixedPriceEnterprise', () => {
  it('passes a base token the collector allows', async () => {
    await check(fixed(OCEAN))

    expect(vi.mocked(EnterpriseFeeCollectorContract).mock.calls[0][0]).to.equal(
      ENTERPRISE_FEE_COLLECTOR
    )
    expect(isTokenAllowed).toHaveBeenCalledWith(OCEAN)
  })

  it('refuses a base token the collector does not allow, naming it and the way out', async () => {
    await expectThrowsAsync(
      () => check(fixed(WETH)),
      new RegExp(
        `base token ${WETH} on FixedPriceEnterprise ${FIXED_PRICE_ENTERPRISE}.*does not allow.*Nothing was sent.*FixedPrice \\(${FIXED_PRICE}\\)`
      )
    )
  })

  it('does not check pricing on the plain FixedPrice', async () => {
    await check(fixed(WETH, FIXED_PRICE))

    expect(vi.mocked(EnterpriseFeeCollectorContract)).not.toHaveBeenCalled()
  })

  it('refuses an exchange contract that is neither the chain’s nor the config’s', async () => {
    await expectThrowsAsync(
      () => check(fixed(OCEAN, WETH)),
      new RegExp(`exchange on ${WETH}, which is not this chain's`)
    )
    expect(vi.mocked(EnterpriseFeeCollectorContract)).not.toHaveBeenCalled()
  })

  it('does not check free pricing', async () => {
    await check(service({ type: 'free' }))

    expect(vi.mocked(EnterpriseFeeCollectorContract)).not.toHaveBeenCalled()
  })

  it('compares the exchange address case-insensitively', async () => {
    await expectThrowsAsync(
      () => check(fixed(WETH, FIXED_PRICE_ENTERPRISE.toLowerCase())),
      /does not allow/
    )
  })

  it('reads each base token once', async () => {
    await check(fixed(OCEAN), fixed(OCEAN.toLowerCase()))

    expect(isTokenAllowed).toHaveBeenCalledOnce()
  })

  it('refuses when the allowlist cannot be read', async () => {
    isTokenAllowed.mockRejectedValueOnce(new Error('rpc down'))

    await expectThrowsAsync(
      () => check(fixed(OCEAN)),
      /Could not read whether EnterpriseFeeCollector .* allows base token .*rpc down\. Nothing was sent\./
    )
  })
})

describe('exchanges outside the address data', () => {
  const CUSTOM_EXCHANGE = '0x00000000000000000000000000000000000000c1'
  const CUSTOM_COLLECTOR = '0x00000000000000000000000000000000000000c2'
  const ENTERPRISE_READS = new Interface([
    'function enterpriseFeeCollector() view returns (address)'
  ])

  /** `collector` answers `enterpriseFeeCollector()`; `undefined` reverts, an Error fails. */
  function signerWith(collector: string | Error | undefined) {
    return {
      call: vi.fn(async (tx: { to: string; data: string }) => {
        if (collector instanceof Error) throw collector
        if (!collector)
          throw makeError('execution reverted', 'CALL_EXCEPTION', {
            action: 'call',
            data: '0x',
            reason: null,
            transaction: tx,
            invocation: null,
            revert: null
          })
        return ENTERPRISE_READS.encodeFunctionResult('enterpriseFeeCollector', [
          collector
        ])
      })
    } as unknown as Signer & { call: ReturnType<typeof vi.fn> }
  }

  function checkWith(
    custom: Signer,
    config: Record<string, unknown>,
    ...services: unknown[]
  ) {
    return assertPricingUsable({
      signer: custom,
      chainConfig: config as never,
      services: services as never
    })
  }

  const opSepolia = {
    chainId: OP_SEPOLIA,
    fixedRateExchangeAddress: CUSTOM_EXCHANGE
  }

  it('checks a FixedPriceEnterprise from the config against its own collector', async () => {
    await expectThrowsAsync(
      () =>
        checkWith(
          signerWith(CUSTOM_COLLECTOR),
          opSepolia,
          fixed(WETH, CUSTOM_EXCHANGE)
        ),
      new RegExp(
        `FixedPriceEnterprise ${CUSTOM_EXCHANGE}, but its EnterpriseFeeCollector \\(${CUSTOM_COLLECTOR}\\) does not allow`,
        'i'
      )
    )

    await checkWith(
      signerWith(CUSTOM_COLLECTOR),
      opSepolia,
      fixed(OCEAN, CUSTOM_EXCHANGE)
    )
    expect(
      vi
        .mocked(EnterpriseFeeCollectorContract)
        .mock.calls.map((call) => String(call[0]).toLowerCase())
    ).to.deep.equal([CUSTOM_COLLECTOR, CUSTOM_COLLECTOR])
  })

  it('does not check an exchange without enterpriseFeeCollector()', async () => {
    await checkWith(
      signerWith(undefined),
      opSepolia,
      fixed(WETH, CUSTOM_EXCHANGE)
    )

    expect(vi.mocked(EnterpriseFeeCollectorContract)).not.toHaveBeenCalled()
  })

  it('does not check an exchange whose answer is not an address', async () => {
    const custom = {
      call: vi.fn(async () => '0x1234')
    } as unknown as Signer

    await checkWith(custom, opSepolia, fixed(WETH, CUSTOM_EXCHANGE))

    expect(vi.mocked(EnterpriseFeeCollectorContract)).not.toHaveBeenCalled()
  })

  describe('the chain’s FixedPriceEnterprise when the address data lists no EnterpriseFeeCollector', () => {
    beforeEach(() => {
      addressData.override = (actual) => ({
        ...actual,
        EnterpriseFeeCollector: undefined
      })
    })

    it('checks the base token against the exchange’s own collector', async () => {
      const custom = signerWith(CUSTOM_COLLECTOR)

      await expectThrowsAsync(
        () => checkWith(custom, { chainId: OP_SEPOLIA }, fixed(WETH)),
        /does not allow/
      )
      expect(custom.call.mock.calls[0][0].to).to.equal(FIXED_PRICE_ENTERPRISE)
      expect(
        String(
          vi.mocked(EnterpriseFeeCollectorContract).mock.calls[0][0]
        ).toLowerCase()
      ).to.equal(CUSTOM_COLLECTOR)
    })

    it('refuses when the exchange names no collector either', async () => {
      await expectThrowsAsync(
        () =>
          checkWith(
            signerWith(undefined),
            { chainId: OP_SEPOLIA },
            fixed(OCEAN)
          ),
        /neither Ocean's address data .* nor the exchange names an EnterpriseFeeCollector.*Nothing was sent/
      )
      expect(vi.mocked(EnterpriseFeeCollectorContract)).not.toHaveBeenCalled()
    })

    it('refuses when the exchange cannot be read', async () => {
      await expectThrowsAsync(
        () =>
          checkWith(
            signerWith(new Error('rpc down')),
            { chainId: OP_SEPOLIA },
            fixed(OCEAN)
          ),
        /Could not read whether exchange .*rpc down\. Nothing was sent\./
      )
    })
  })

  it('asks the chain’s own FixedPrice nothing', async () => {
    const custom = signerWith(new Error('must not be read'))

    await checkWith(custom, { chainId: OP_SEPOLIA }, fixed(WETH, FIXED_PRICE))

    expect(custom.call).not.toHaveBeenCalled()
  })

  it('refuses when the exchange cannot be read', async () => {
    await expectThrowsAsync(
      () =>
        checkWith(
          signerWith(new Error('rpc down')),
          opSepolia,
          fixed(OCEAN, CUSTOM_EXCHANGE)
        ),
      /Could not read whether exchange .* is a FixedPriceEnterprise .*rpc down\. Nothing was sent\./
    )
  })

  it('passes a chain ocean.js does not know, with the contracts in the config', async () => {
    const custom = {
      chainId: 4242424242,
      fixedRateExchangeAddress: CUSTOM_EXCHANGE,
      dispenserAddress: '0x00000000000000000000000000000000000000c3',
      nftFactoryAddress: '0x00000000000000000000000000000000000000c4'
    }

    await checkWith(
      signerWith(undefined),
      custom,
      fixed(WETH, CUSTOM_EXCHANGE),
      service({ type: 'free' })
    )

    expect(vi.mocked(EnterpriseFeeCollectorContract)).not.toHaveBeenCalled()
  })
})
