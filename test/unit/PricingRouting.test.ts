/**
 * Which exchange a price comes from, and where the fees on it end up.
 *
 * Four findings live here, none of them visible to the type checker — and all four were
 * inherited from ocean.js's own `orderAsset`, which still does the same:
 *
 *   - `getFixedRates()` is a history, so entry zero is regularly a *deactivated* exchange.
 *     Pricing off it pointed orders at an exchange that reverts, and hid a live dispenser.
 *   - the consume-market fee was quoted as an absolute amount, added to a total that
 *     already contained it, and then paid to the *publish* market's collector.
 *   - the publish-market fee was added into a base-token total although the contract
 *     reports it in base units, in a token of its own — and nothing ever approved it, so
 *     any non-zero fee reverted the order.
 *   - `|| 18` turned a legitimate 0-decimal base token back into 18 decimals.
 */
import {
  allowanceWei,
  approve,
  approveWei,
  type Config,
  Datatoken,
  FixedRateExchange,
  unitsToAmount,
  ZERO_ADDRESS
} from '@oceanprotocol/lib'
import { formatUnits, getAddress, Interface, type Signer } from 'ethers'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { order } from '../../src/utils/order.js'
import {
  getOrderPrice,
  getPricingInfo,
  type OrderPrice,
  type PricingInfo
} from '../../src/utils/pricing.js'
import {
  poisonedProviderFee,
  signedProviderFee
} from '../fixtures/ProviderFee.js'
import { expectThrowsAsync } from '../helpers.js'

vi.mock('@oceanprotocol/lib', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@oceanprotocol/lib')>()

  return {
    ...actual,
    approve: vi.fn(async () => 1),
    approveWei: vi.fn(async () => ({ hash: '0xapproval' })),
    allowanceWei: vi.fn(async () => '0'),
    // Every fee token in these tests has 18 decimals, so the conversion the real one does
    // with a contract read is done here arithmetically.
    unitsToAmount: vi.fn(async (_signer, _token, amount: string) =>
      formatUnits(amount, 18)
    ),
    Datatoken: vi.fn(),
    FixedRateExchange: vi.fn()
  }
})

const DATATOKEN = '0x3333333333333333333333333333333333333333'
const BASE_TOKEN = '0x4444444444444444444444444444444444444444'
const PUBLISH_MARKET = '0x5555555555555555555555555555555555555555'
const CONSUME_MARKET = '0x6666666666666666666666666666666666666666'
const CONSUMER = '0x7777777777777777777777777777777777777777'
const FEE_TOKEN = '0x8888888888888888888888888888888888888888'
/** From ocean.js's address data, for `chainConfig.chainId`. */
const PONTUSX_DEVNET_FIXED_PRICE = '0x8372715D834d286c9aECE1AcD51Da5755B32D505'
const PONTUSX_DEVNET_DISPENSER = '0x5461b629E01f72E0A468931A36e039Eea394f9eA'
/** Neither the chain's nor the config's. */
const FOREIGN = '0x9999999999999999999999999999999999999999'

const signer = {
  getAddress: async () => CONSUMER
} as unknown as Signer

const chainConfig = {
  chainId: 32456,
  fixedRateExchangeAddress: '0x1111111111111111111111111111111111111111',
  dispenserAddress: '0x2222222222222222222222222222222222222222'
} as Config

const publishMarketFee = {
  publishMarketFeeAddress: PUBLISH_MARKET,
  publishMarketFeeToken: BASE_TOKEN,
  publishMarketFeeAmount: '0'
}

/** Makes a mocked ocean.js class construct the given instance on every `new`. */
function constructs<T>(mocked: { mockImplementation: unknown }, instance: T) {
  ;(mocked.mockImplementation as (fn: () => T) => void)(function (this: void) {
    return instance
  })
}

function exchange(overrides: Record<string, unknown> = {}) {
  return {
    active: true,
    baseToken: BASE_TOKEN,
    btDecimals: '18',
    datatoken: DATATOKEN,
    ...overrides
  }
}

beforeEach(() => {
  vi.mocked(approve)
    .mockReset()
    .mockResolvedValue(1 as never)
  vi.mocked(approveWei)
    .mockReset()
    .mockResolvedValue({ hash: '0xapproval' } as never)
  vi.mocked(allowanceWei).mockReset().mockResolvedValue('0')
  vi.mocked(unitsToAmount)
    .mockReset()
    .mockImplementation(async (_signer, _token, amount: string) =>
      formatUnits(amount, 18)
    )
  vi.mocked(Datatoken).mockReset()
  vi.mocked(FixedRateExchange).mockReset()
})

describe('getPricingInfo exchange selection', () => {
  function mockChain(params: {
    fixedRates: unknown[]
    dispensers?: unknown[]
    exchanges: Record<string, Record<string, unknown>>
  }) {
    constructs(vi.mocked(Datatoken), {
      getId: async () => 2,
      getFixedRates: async () => params.fixedRates,
      getDispensers: async () => params.dispensers || [],
      getPublishingMarketFee: async () => publishMarketFee
    })

    const getExchange = vi.fn(async (id: string) => {
      const found = params.exchanges[id]
      if (!found) throw new Error(`unknown exchange ${id}`)
      return found
    })

    constructs(vi.mocked(FixedRateExchange), { getExchange })

    return getExchange
  }

  it('skips a deactivated exchange for the active one behind it', async () => {
    mockChain({
      fixedRates: ['0xdead', '0xlive'],
      exchanges: {
        '0xdead': exchange({ active: false, baseToken: ZERO_ADDRESS }),
        '0xlive': exchange()
      }
    })

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)

    expect(pricing.schema).to.equal('fixed')
    expect(pricing.exchangeId).to.equal('0xlive')
    expect(pricing.baseTokenAddress).to.equal(BASE_TOKEN)
  })

  it('falls through to the dispenser when no exchange is active', async () => {
    // The dead exchange used to win outright, so a free asset with an old fixed-rate
    // exchange on it could not be ordered at all.
    mockChain({
      fixedRates: ['0xdead'],
      dispensers: ['0xdispenser'],
      exchanges: { '0xdead': exchange({ active: false }) }
    })

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)

    expect(pricing.schema).to.equal('free')
  })

  it('reports no pricing when every exchange is dead and there is no dispenser', async () => {
    mockChain({
      fixedRates: ['0xdead'],
      exchanges: { '0xdead': exchange({ active: false }) }
    })

    expect(
      (await getPricingInfo(signer, DATATOKEN, chainConfig)).schema
    ).to.equal('none')
  })

  it('does not let one unreadable entry hide the rest', async () => {
    mockChain({
      fixedRates: ['0xgone', '0xlive'],
      exchanges: { '0xlive': exchange() }
    })

    expect(
      (await getPricingInfo(signer, DATATOKEN, chainConfig)).exchangeId
    ).to.equal('0xlive')
  })

  it('keeps a 0-decimal base token', async () => {
    mockChain({
      fixedRates: ['0xlive'],
      exchanges: { '0xlive': exchange({ btDecimals: '0' }) }
    })

    expect(
      (await getPricingInfo(signer, DATATOKEN, chainConfig)).baseTokenDecimals
    ).to.equal(0)
  })
})

describe('getOrderPrice consume-market fee', () => {
  const fixed: PricingInfo = {
    schema: 'fixed',
    templateId: 2,
    datatokenAddress: DATATOKEN,
    exchangeId: '0xlive',
    baseTokenAddress: BASE_TOKEN,
    baseTokenDecimals: 18,
    publishMarketFee
  }

  function mockExchangeQuote() {
    const calcBaseInGivenDatatokensOut = vi.fn(async () => ({
      // What the exchange wants in, every swap-side fee already inside it.
      baseTokenAmount: '10.5',
      oceanFeeAmount: '0.1',
      marketFeeAmount: '0.2',
      consumeMarketFeeAmount: '0.2'
    }))

    constructs(vi.mocked(FixedRateExchange), { calcBaseInGivenDatatokensOut })

    return calcBaseInGivenDatatokensOut
  }

  it('passes the fee to the exchange as a fraction and does not add it again', async () => {
    // `baseTokenAmount` already contains the consume-market fee, so adding the number back
    // on top double-counted it — and the number added was a *fraction*, not an amount.
    const calc = mockExchangeQuote()

    const price = await getOrderPrice(signer, fixed, chainConfig, {
      address: CONSUME_MARKET,
      fee: '0.02'
    })

    expect(calc).toHaveBeenCalledWith('0xlive', '1', '0.02')
    expect(price.total).to.equal('10.5')
    expect(price.consumeMarketFee).to.equal('0.2')
    expect(price.consumeMarket).to.deep.equal({
      address: CONSUME_MARKET,
      fee: '0.02'
    })
  })

  it('refuses a fee with no collector', async () => {
    mockExchangeQuote()

    await expectThrowsAsync(
      () =>
        getOrderPrice(signer, fixed, chainConfig, {
          address: ZERO_ADDRESS,
          fee: '0.02'
        }),
      /needs the address that collects it/i
    )
  })

  it('refuses a fee on pricing that cannot carry one', async () => {
    // A dispenser order has no swap for the fee to ride on, so quoting one told the caller
    // their market was being paid when nothing would pay it.
    await expectThrowsAsync(
      () =>
        getOrderPrice(signer, { ...fixed, schema: 'free' }, chainConfig, {
          address: CONSUME_MARKET,
          fee: '0.02'
        }),
      /there is no swap to take it from/i
    )
  })

  it('refuses an absolute amount passed as a fraction', async () => {
    mockExchangeQuote()

    await expectThrowsAsync(
      () =>
        getOrderPrice(signer, fixed, chainConfig, {
          address: CONSUME_MARKET,
          fee: '2.5'
        }),
      /fraction of the swap, not an amount/i
    )
  })

  it('treats a zero fee as no fee at all', async () => {
    mockExchangeQuote()

    const price = await getOrderPrice(signer, fixed, chainConfig, {
      address: ZERO_ADDRESS,
      fee: '0'
    })

    expect(price.consumeMarket).to.equal(undefined)
  })

  it('reports the publish-market fee in its own units, outside the total', async () => {
    // `getPublishingMarketFee()` answers in base units while every other amount here is
    // human-readable, and the fee is charged in a token of its own — so adding it into a
    // base-token total mixed both currencies and units into one number. The one place that
    // then spent `total` scales by the token's decimals again, inflating it by 1e18.
    mockExchangeQuote()

    const price = await getOrderPrice(
      signer,
      {
        ...fixed,
        publishMarketFee: {
          publishMarketFeeAddress: PUBLISH_MARKET,
          publishMarketFeeToken: FEE_TOKEN,
          publishMarketFeeAmount: '1000000000000000000'
        }
      },
      chainConfig
    )

    expect(vi.mocked(unitsToAmount)).toHaveBeenCalledWith(
      signer,
      FEE_TOKEN,
      '1000000000000000000'
    )
    expect(price.publishMarketFee).to.equal('1.0')
    expect(price.total).to.equal('10.5')
  })

  it('reports no publish-market fee as zero, without reading a token', async () => {
    mockExchangeQuote()

    const price = await getOrderPrice(signer, fixed, chainConfig)

    expect(vi.mocked(unitsToAmount)).not.toHaveBeenCalled()
    expect(price.publishMarketFee).to.equal('0')
  })
})

describe('order fee routing', () => {
  const price: OrderPrice = {
    total: '10.5',
    baseTokenAmount: '10.5',
    opcFee: '0.1',
    publishMarketFee: '0',
    consumeMarketFee: '0.2',
    consumeMarket: { address: CONSUME_MARKET, fee: '0.02' }
  }

  function placeOrder(pricing: PricingInfo, orderPrice: OrderPrice = price) {
    return order({
      signer,
      config: chainConfig,
      pricing,
      price: orderPrice,
      serviceIndex: 0,
      // No provider fee to approve: OrderAllowances.test.ts covers it.
      providerFees: signedProviderFee({ providerFeeAmount: '0' }),
      consumer: CONSUMER
    })
  }

  it('refuses a provider fee the datatoken would reject before any approval', async () => {
    vi.mocked(Datatoken).mockClear()

    await expectThrowsAsync(
      () =>
        order({
          signer,
          config: chainConfig,
          pricing: {
            schema: 'fixed',
            templateId: 2,
            datatokenAddress: DATATOKEN,
            exchangeId: '0xlive',
            baseTokenAddress: BASE_TOKEN,
            baseTokenDecimals: 18,
            publishMarketFee
          },
          price,
          serviceIndex: 0,
          providerFees: poisonedProviderFee(),
          consumer: CONSUMER
        }),
      /ProviderFeeSignatureError|would fail the datatoken's signature check/
    )

    expect(vi.mocked(approve)).not.toHaveBeenCalled()
    expect(vi.mocked(Datatoken)).not.toHaveBeenCalled()
  })

  it('pays the swap fee to the consume market, not the publish market', async () => {
    // The publish market's collector used to be handed the caller's own cut.
    const buyFromFreAndOrder = vi
      .fn()
      .mockResolvedValue({ wait: async () => ({ hash: '0xreceipt' }) })

    constructs(vi.mocked(Datatoken), { buyFromFreAndOrder })

    await placeOrder({
      schema: 'fixed',
      templateId: 2,
      datatokenAddress: DATATOKEN,
      exchangeId: '0xlive',
      baseTokenAddress: BASE_TOKEN,
      baseTokenDecimals: 18,
      publishMarketFee
    })

    const [, , freParams] = buyFromFreAndOrder.mock.calls[0]

    expect(freParams.marketFeeAddress).to.equal(CONSUME_MARKET)
    expect(freParams.swapMarketFee).to.equal('0.02')
  })

  it('keeps a 0-decimal base token out of the 18-decimal fallback', async () => {
    const buyFromFreAndOrder = vi
      .fn()
      .mockResolvedValue({ wait: async () => ({ hash: '0xreceipt' }) })

    constructs(vi.mocked(Datatoken), { buyFromFreAndOrder })

    await placeOrder({
      schema: 'fixed',
      templateId: 2,
      datatokenAddress: DATATOKEN,
      exchangeId: '0xlive',
      baseTokenAddress: BASE_TOKEN,
      baseTokenDecimals: 0,
      publishMarketFee
    })

    const [, , freParams] = buyFromFreAndOrder.mock.calls[0]

    expect(freParams.baseTokenDecimals).to.equal(0)
  })

  it('routes the fee on the non-atomic path too', async () => {
    const startOrder = vi
      .fn()
      .mockResolvedValue({ wait: async () => ({ hash: '0xreceipt' }) })
    const buyDatatokens = vi
      .fn()
      .mockResolvedValue({ wait: async () => ({ hash: '0xbuy' }) })

    constructs(vi.mocked(Datatoken), { startOrder })
    constructs(vi.mocked(FixedRateExchange), { buyDatatokens })

    await placeOrder({
      schema: 'fixed',
      templateId: 1,
      datatokenAddress: DATATOKEN,
      exchangeId: '0xlive',
      baseTokenAddress: BASE_TOKEN,
      baseTokenDecimals: 18,
      publishMarketFee
    })

    expect(buyDatatokens).toHaveBeenCalledWith(
      '0xlive',
      '1',
      '10.5',
      CONSUME_MARKET,
      '0.02'
    )
  })

  it('refuses to order a hand-built quote whose fee has no collector', async () => {
    constructs(vi.mocked(Datatoken), {})

    await expectThrowsAsync(
      () =>
        placeOrder(
          {
            schema: 'fixed',
            templateId: 2,
            datatokenAddress: DATATOKEN,
            exchangeId: '0xlive',
            baseTokenAddress: BASE_TOKEN,
            baseTokenDecimals: 18,
            publishMarketFee
          },
          { ...price, consumeMarket: { address: '', fee: '0.02' } }
        ),
      /no collector address/i
    )
  })
})

/**
 * The publish-market fee the datatoken charges on every order.
 *
 * It is stored on the datatoken and pulled by it from the payer during the order, exactly
 * like the provider fee — so it needs an allowance to the datatoken, in its own token and
 * its own units. Neither nautilus nor ocean.js's `orderAsset` ever approved it: upstream
 * folds the raw amount into the base-token approval instead, which only works when the fee
 * happens to be charged in the base token by a contract that is also the swap's spender.
 */
describe('publish-market fee approval', () => {
  const feeInBaseToken = {
    publishMarketFeeAddress: PUBLISH_MARKET,
    publishMarketFeeToken: BASE_TOKEN,
    publishMarketFeeAmount: '1000000000000000001'
  }

  const feeInOwnToken = {
    ...feeInBaseToken,
    publishMarketFeeToken: FEE_TOKEN
  }

  /** A quote whose amounts are exact at 18 decimals, so a double would round them. */
  const price: OrderPrice = {
    total: '10.123456789012345678',
    baseTokenAmount: '10.123456789012345678',
    opcFee: '0',
    publishMarketFee: '1.000000000000000001',
    consumeMarketFee: '0'
  }

  function placeOrder(pricing: PricingInfo) {
    return order({
      signer,
      config: chainConfig,
      pricing,
      price,
      serviceIndex: 0,
      // No provider fee to approve: OrderAllowances.test.ts covers it.
      providerFees: signedProviderFee({ providerFeeAmount: '0' }),
      consumer: CONSUMER
    })
  }

  function atomic(publishMarketFee: PricingInfo['publishMarketFee']) {
    return {
      schema: 'fixed' as const,
      templateId: 2,
      datatokenAddress: DATATOKEN,
      exchangeId: '0xlive',
      baseTokenAddress: BASE_TOKEN,
      baseTokenDecimals: 18,
      publishMarketFee
    }
  }

  function mockAtomicDatatoken() {
    constructs(vi.mocked(Datatoken), {
      buyFromFreAndOrder: vi
        .fn()
        .mockResolvedValue({ wait: async () => ({ hash: '0xreceipt' }) })
    })
  }

  it('covers swap and fee with one allowance when both are the same token', async () => {
    // An ERC20 approval replaces the previous one rather than adding to it, and on the
    // atomic templates the datatoken is the spender for both — so two approvals would
    // leave only the second, and the order would revert on the shortfall.
    mockAtomicDatatoken()

    await placeOrder(atomic(feeInBaseToken))

    expect(vi.mocked(approve)).toHaveBeenCalledTimes(1)

    const [, , , token, spender, amount] = vi.mocked(approve).mock.calls[0]

    expect(token).to.equal(BASE_TOKEN)
    expect(spender).to.equal(DATATOKEN)
    // Summed exactly, in base units: a double rounds this to 11.123456789012346.
    expect(amount).to.equal('11.123456789012345679')
    expect(vi.mocked(approveWei)).not.toHaveBeenCalled()
  })

  it('approves a fee charged in another token separately, to the datatoken', async () => {
    mockAtomicDatatoken()

    await placeOrder(atomic(feeInOwnToken))

    const [, , , token, , amount] = vi.mocked(approve).mock.calls[0]

    expect(token).to.equal(BASE_TOKEN)
    // The swap approval is untouched: a fee in another token cannot ride on it.
    expect(amount).to.equal('10.123456789012345678')

    expect(vi.mocked(approveWei)).toHaveBeenCalledOnce()

    const [, , , feeToken, feeSpender, feeAmount] =
      vi.mocked(approveWei).mock.calls[0]

    expect(feeToken).to.equal(FEE_TOKEN)
    // The datatoken, not the exchange: the datatoken is what pulls the fee.
    expect(feeSpender).to.equal(DATATOKEN)
    // In base units, as the contract reported it — `approveWei`, not `approve`.
    expect(feeAmount).to.equal('1000000000000000001')
  })

  it('approves the fee to the datatoken while the swap is approved to the exchange', async () => {
    // Template 1 buys through the exchange and orders separately, so the base-token
    // allowance goes to the exchange and cannot cover a fee the datatoken pulls.
    constructs(vi.mocked(Datatoken), {
      startOrder: vi
        .fn()
        .mockResolvedValue({ wait: async () => ({ hash: '0xreceipt' }) })
    })
    constructs(vi.mocked(FixedRateExchange), {
      buyDatatokens: vi
        .fn()
        .mockResolvedValue({ wait: async () => ({ hash: '0xbuy' }) })
    })

    await placeOrder({ ...atomic(feeInBaseToken), templateId: 1 })

    const [, , , , spender] = vi.mocked(approve).mock.calls[0]

    expect(spender).to.equal(chainConfig.fixedRateExchangeAddress)
    expect(vi.mocked(approveWei)).toHaveBeenCalledOnce()
    expect(vi.mocked(approveWei).mock.calls[0][4]).to.equal(DATATOKEN)
  })

  it('approves the fee on a dispenser order, which has no swap to carry it', async () => {
    // Free is not free of fees: the datatoken charges its publish-market fee on a
    // dispenser order exactly as on a paid one.
    constructs(vi.mocked(Datatoken), {
      buyFromDispenserAndOrder: vi
        .fn()
        .mockResolvedValue({ wait: async () => ({ hash: '0xreceipt' }) })
    })

    await placeOrder({
      schema: 'free',
      templateId: 2,
      datatokenAddress: DATATOKEN,
      publishMarketFee: feeInOwnToken
    })

    expect(vi.mocked(approveWei)).toHaveBeenCalledOnce()
    expect(vi.mocked(approveWei).mock.calls[0][3]).to.equal(FEE_TOKEN)
    expect(vi.mocked(approveWei).mock.calls[0][4]).to.equal(DATATOKEN)
  })

  it('skips the approval when a standing allowance already covers the fee', async () => {
    vi.mocked(allowanceWei).mockResolvedValue('1000000000000000001')
    mockAtomicDatatoken()

    await placeOrder(atomic(feeInOwnToken))

    expect(vi.mocked(approveWei)).not.toHaveBeenCalled()
  })

  it('does not approve anything extra when no fee is charged', async () => {
    mockAtomicDatatoken()

    await placeOrder(atomic(publishMarketFee))

    expect(vi.mocked(approveWei)).not.toHaveBeenCalled()
    expect(vi.mocked(approve).mock.calls[0][5]).to.equal(
      '10.123456789012345678'
    )
  })

  it('surfaces a failed fee approval instead of letting the order revert', async () => {
    // ocean.js catches a failed send and returns null.
    vi.mocked(approveWei).mockResolvedValue(null as never)
    mockAtomicDatatoken()

    await expectThrowsAsync(
      () => placeOrder(atomic(feeInOwnToken)),
      /could not approve the publish-market fee/i
    )
  })
})

describe('an exchange on another contract than the config names', () => {
  // The chain's own `FixedPrice` beside a custom `fixedRateExchangeAddress` in the config; the
  // id is unknown on the other.
  const OWN_CONTRACT = PONTUSX_DEVNET_FIXED_PRICE
  const ZERO_EXCHANGE = {
    active: false,
    baseToken: ZERO_ADDRESS,
    btDecimals: '0',
    datatoken: ZERO_ADDRESS
  }

  /** Each exchange answers only on its own contract; returns every address a contract was built for. */
  function mockContracts(
    fixedRates: unknown[],
    exchangesByContract: Record<string, Record<string, unknown>>,
    calls: Record<string, unknown> = {}
  ) {
    constructs(vi.mocked(Datatoken), {
      getId: async () => 1,
      getFixedRates: async () => fixedRates,
      getDispensers: async () => [],
      getPublishingMarketFee: async () => publishMarketFee,
      ...calls
    })

    const builtFor: string[] = []
    vi.mocked(FixedRateExchange).mockImplementation(function (
      this: void,
      address: string
    ) {
      builtFor.push(address)
      const own = exchangesByContract[address.toLowerCase()] ?? {}

      return {
        getExchange: async (id: string) => own[id] ?? ZERO_EXCHANGE,
        calcBaseInGivenDatatokensOut: vi.fn(async () => ({
          baseTokenAmount: '3',
          oceanFeeAmount: '0',
          marketFeeAmount: '0',
          consumeMarketFeeAmount: '0'
        })),
        buyDatatokens: vi.fn(async () => ({
          wait: async () => ({ hash: '0xbuy' })
        }))
      } as never
    } as never)

    return builtFor
  }

  it('reads each getFixedRates() entry on its own contract', async () => {
    const builtFor = mockContracts(
      [{ contractAddress: OWN_CONTRACT, id: '0xlive' }],
      { [OWN_CONTRACT.toLowerCase()]: { '0xlive': exchange() } }
    )

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)

    expect(pricing.schema).to.equal('fixed')
    expect(pricing.exchangeId).to.equal('0xlive')
    expect(pricing.exchangeAddress).to.equal(OWN_CONTRACT)
    expect(pricing.baseTokenAddress).to.equal(BASE_TOKEN)
    expect(builtFor).to.deep.equal([OWN_CONTRACT])
  })

  it('reports a lowercase contractAddress checksummed', async () => {
    mockContracts(
      [{ contractAddress: OWN_CONTRACT.toLowerCase(), id: '0xlive' }],
      { [OWN_CONTRACT.toLowerCase()]: { '0xlive': exchange() } }
    )

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)

    expect(pricing.exchangeAddress).to.equal(OWN_CONTRACT)
  })

  it('reads tuple-shaped entries (contractAddress first, id second)', async () => {
    mockContracts([[OWN_CONTRACT, '0xlive']], {
      [OWN_CONTRACT.toLowerCase()]: { '0xlive': exchange() }
    })

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)

    expect(pricing.exchangeAddress).to.equal(OWN_CONTRACT)
    expect(pricing.exchangeId).to.equal('0xlive')
  })

  it('finds the active exchange among entries on different contracts', async () => {
    // A dead exchange on the config's contract, the live one on the other.
    const builtFor = mockContracts(
      [
        { contractAddress: chainConfig.fixedRateExchangeAddress, id: '0xdead' },
        { contractAddress: OWN_CONTRACT, id: '0xlive' }
      ],
      {
        [(chainConfig.fixedRateExchangeAddress as string).toLowerCase()]: {
          '0xdead': exchange({ active: false })
        },
        [OWN_CONTRACT.toLowerCase()]: { '0xlive': exchange() }
      }
    )

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)

    expect(pricing.exchangeId).to.equal('0xlive')
    expect(pricing.exchangeAddress).to.equal(OWN_CONTRACT)
    expect(builtFor).to.deep.equal([
      chainConfig.fixedRateExchangeAddress,
      OWN_CONTRACT
    ])
  })

  it("falls back to the config's contract for an entry that names none", async () => {
    const builtFor = mockContracts(['0xlive'], {
      [(chainConfig.fixedRateExchangeAddress as string).toLowerCase()]: {
        '0xlive': exchange()
      }
    })

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)

    expect(pricing.exchangeAddress).to.equal(
      chainConfig.fixedRateExchangeAddress
    )
    expect(builtFor).to.deep.equal([chainConfig.fixedRateExchangeAddress])
  })

  it('prices, approves and orders on the contract the exchange lives on (template 1)', async () => {
    const startOrder = vi.fn(async () => ({
      wait: async () => ({ hash: '0xorder' })
    }))
    const builtFor = mockContracts(
      [{ contractAddress: OWN_CONTRACT, id: '0xlive' }],
      { [OWN_CONTRACT.toLowerCase()]: { '0xlive': exchange() } },
      { startOrder }
    )

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)
    const price = await getOrderPrice(signer, pricing, chainConfig)

    expect(price.total).to.equal('3')

    await order({
      signer,
      config: chainConfig,
      pricing,
      price,
      serviceIndex: 0,
      providerFees: signedProviderFee({ providerFeeAmount: '0' }),
      consumer: CONSUMER
    })

    // Read, quoted and bought on the exchange's own contract only.
    expect(builtFor).to.not.include(chainConfig.fixedRateExchangeAddress)
    expect(new Set(builtFor)).to.deep.equal(new Set([OWN_CONTRACT]))

    const [, , , token, spender] = vi.mocked(approve).mock.calls[0]
    expect(token).to.equal(BASE_TOKEN)
    expect(spender).to.equal(OWN_CONTRACT)
    expect(startOrder).toHaveBeenCalledOnce()
  })

  it('names the exchange contract in buyFromFreAndOrder (template 2)', async () => {
    const buyFromFreAndOrder = vi
      .fn()
      .mockResolvedValue({ wait: async () => ({ hash: '0xreceipt' }) })
    mockContracts(
      [{ contractAddress: OWN_CONTRACT, id: '0xlive' }],
      { [OWN_CONTRACT.toLowerCase()]: { '0xlive': exchange() } },
      { getId: async () => 2, buyFromFreAndOrder }
    )

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)

    await order({
      signer,
      config: chainConfig,
      pricing,
      price: await getOrderPrice(signer, pricing, chainConfig),
      serviceIndex: 0,
      providerFees: signedProviderFee({ providerFeeAmount: '0' }),
      consumer: CONSUMER
    })

    const [, , freParams] = buyFromFreAndOrder.mock.calls[0]
    expect(freParams.exchangeContract).to.equal(OWN_CONTRACT)
    expect(freParams.exchangeId).to.equal('0xlive')
  })
})

describe('a dispenser other than the config names', () => {
  const OWN_DISPENSER = PONTUSX_DEVNET_DISPENSER

  function mockDispensers(dispensers: unknown[]) {
    constructs(vi.mocked(Datatoken), {
      getId: async () => 2,
      getFixedRates: async () => [],
      getDispensers: async () => dispensers,
      getPublishingMarketFee: async () => publishMarketFee
    })
  }

  it("reports the datatoken's own dispenser", async () => {
    mockDispensers([OWN_DISPENSER])

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)

    expect(pricing.schema).to.equal('free')
    expect(pricing.dispenserAddress).to.equal(OWN_DISPENSER)
  })

  it("keeps the config's dispenser when the datatoken is registered on it too", async () => {
    mockDispensers([OWN_DISPENSER, chainConfig.dispenserAddress])

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)

    expect(pricing.dispenserAddress).to.equal(chainConfig.dispenserAddress)
  })

  it('leaves the address out for entries that are not addresses, so the config is the fallback', async () => {
    mockDispensers(['0xdispenser'])

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)

    expect(pricing.schema).to.equal('free')
    expect(pricing.dispenserAddress).to.equal(undefined)
  })

  it("orders from the datatoken's own dispenser end to end (template 2)", async () => {
    const buyFromDispenserAndOrder = vi
      .fn()
      .mockResolvedValue({ wait: async () => ({ hash: '0xreceipt' }) })
    constructs(vi.mocked(Datatoken), {
      getId: async () => 2,
      getFixedRates: async () => [],
      getDispensers: async () => [OWN_DISPENSER],
      getPublishingMarketFee: async () => publishMarketFee,
      buyFromDispenserAndOrder
    })

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)

    await order({
      signer,
      config: chainConfig,
      pricing,
      price: await getOrderPrice(signer, pricing, chainConfig),
      serviceIndex: 0,
      providerFees: signedProviderFee({ providerFeeAmount: '0' }),
      consumer: CONSUMER
    })

    expect(buyFromDispenserAndOrder.mock.calls[0][2]).to.equal(OWN_DISPENSER)
  })
})

describe('pricing on contracts that are neither the chain’s nor the config’s', () => {
  function mockDatatoken(params: {
    fixedRates?: unknown[]
    dispensers?: unknown[]
    exchanges?: Record<string, Record<string, unknown>>
  }) {
    constructs(vi.mocked(Datatoken), {
      getId: async () => 2,
      getFixedRates: async () => params.fixedRates ?? [],
      getDispensers: async () => params.dispensers ?? [],
      getPublishingMarketFee: async () => publishMarketFee
    })

    const builtFor: string[] = []
    vi.mocked(FixedRateExchange).mockImplementation(function (
      this: void,
      address: string
    ) {
      builtFor.push(address)
      const own = params.exchanges?.[address.toLowerCase()] ?? {}

      return {
        getExchange: async (id: string) =>
          own[id] ?? exchange({ active: false })
      } as never
    } as never)

    return builtFor
  }

  it('skips a foreign exchange and uses the next usable one', async () => {
    const builtFor = mockDatatoken({
      fixedRates: [
        { contractAddress: FOREIGN, id: '0xforeign' },
        { contractAddress: PONTUSX_DEVNET_FIXED_PRICE, id: '0xlive' }
      ],
      exchanges: {
        [FOREIGN.toLowerCase()]: { '0xforeign': exchange() },
        [PONTUSX_DEVNET_FIXED_PRICE.toLowerCase()]: { '0xlive': exchange() }
      }
    })

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)

    expect(pricing.exchangeId).to.equal('0xlive')
    expect(pricing.exchangeAddress).to.equal(PONTUSX_DEVNET_FIXED_PRICE)
    expect(builtFor).to.not.include(FOREIGN)
  })

  it('accepts the config’s own fixedRateExchangeAddress (a custom deployment)', async () => {
    mockDatatoken({
      fixedRates: [
        { contractAddress: chainConfig.fixedRateExchangeAddress, id: '0xlive' }
      ],
      exchanges: {
        [(chainConfig.fixedRateExchangeAddress as string).toLowerCase()]: {
          '0xlive': exchange()
        }
      }
    })

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)

    expect(pricing.exchangeAddress).to.equal(
      chainConfig.fixedRateExchangeAddress
    )
  })

  it('skips a foreign exchange in favour of a usable dispenser', async () => {
    const builtFor = mockDatatoken({
      fixedRates: [{ contractAddress: FOREIGN, id: '0xforeign' }],
      dispensers: [PONTUSX_DEVNET_DISPENSER],
      exchanges: { [FOREIGN.toLowerCase()]: { '0xforeign': exchange() } }
    })

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)

    expect(pricing.schema).to.equal('free')
    expect(pricing.dispenserAddress).to.equal(PONTUSX_DEVNET_DISPENSER)
    expect(builtFor).to.deep.equal([])
  })

  it('skips a foreign dispenser', async () => {
    mockDatatoken({ dispensers: [FOREIGN, chainConfig.dispenserAddress] })

    const pricing = await getPricingInfo(signer, DATATOKEN, chainConfig)

    expect(pricing.dispenserAddress).to.equal(chainConfig.dispenserAddress)
  })

  it('says so when only foreign pricing is left', async () => {
    mockDatatoken({
      fixedRates: [{ contractAddress: FOREIGN, id: '0xforeign' }],
      dispensers: [FOREIGN],
      exchanges: { [FOREIGN.toLowerCase()]: { '0xforeign': exchange() } }
    })

    await expectThrowsAsync(
      () => getPricingInfo(signer, DATATOKEN, chainConfig),
      new RegExp(
        `no usable pricing.*exchange contract ${FOREIGN}, dispenser ${FOREIGN}.*set those in the config`,
        'i'
      )
    )
  })

  it('says so without a config too', async () => {
    mockDatatoken({
      fixedRates: [{ contractAddress: FOREIGN, id: '0xforeign' }]
    })
    const withNetwork = {
      ...signer,
      provider: { getNetwork: async () => ({ chainId: 32456n }) }
    } as unknown as Signer

    await expectThrowsAsync(
      () => getPricingInfo(withNetwork, DATATOKEN),
      /no usable pricing/i
    )
  })

  it('refuses to order on a foreign exchange named by the caller’s pricing', async () => {
    const pricing: PricingInfo = {
      schema: 'fixed',
      templateId: 1,
      datatokenAddress: DATATOKEN,
      exchangeId: '0xforeign',
      exchangeAddress: FOREIGN,
      baseTokenAddress: BASE_TOKEN,
      baseTokenDecimals: 18,
      publishMarketFee
    }

    await expectThrowsAsync(
      () =>
        order({
          signer,
          config: chainConfig,
          pricing,
          price: { total: '1' } as OrderPrice,
          serviceIndex: 0,
          providerFees: signedProviderFee({ providerFeeAmount: '0' }),
          consumer: CONSUMER
        }),
      new RegExp(`on contract ${FOREIGN}, which is not this chain's`)
    )
    expect(vi.mocked(approve)).not.toHaveBeenCalled()
    expect(vi.mocked(approveWei)).not.toHaveBeenCalled()
  })

  it('refuses to order from a foreign dispenser named by the caller’s pricing', async () => {
    const pricing: PricingInfo = {
      schema: 'free',
      templateId: 1,
      datatokenAddress: DATATOKEN,
      dispenserAddress: FOREIGN,
      publishMarketFee
    }

    await expectThrowsAsync(
      () =>
        order({
          signer,
          config: chainConfig,
          pricing,
          price: { total: '0' } as OrderPrice,
          serviceIndex: 0,
          providerFees: signedProviderFee({ providerFeeAmount: '0' }),
          consumer: CONSUMER
        }),
      new RegExp(`dispenser ${FOREIGN}, which is not this chain's Dispenser`)
    )
  })
})

describe('contracts the config’s Router approves', () => {
  const APPROVED = getAddress('0x00000000000000000000000000000000000000a1')
  const UNAPPROVED = getAddress('0x00000000000000000000000000000000000000a2')
  const ROUTER_READS = new Interface([
    'function isFixedRateContract(address) view returns (bool)',
    'function isDispenserContract(address) view returns (bool)'
  ])

  // The Router's answers are kept for the process, so each test gets a Router of its own.
  let routers = 0
  let config: Config
  let routerDown: boolean
  const call = vi.fn(async (tx: { to: string; data: string }) => {
    if (routerDown) throw new Error('router rpc down')
    const read = ROUTER_READS.parseTransaction({ data: tx.data })
    if (!read || tx.to !== config.routerFactoryAddress)
      throw new Error(`unexpected eth_call to ${tx.to}`)

    const approved =
      read.name === 'isFixedRateContract'
        ? [APPROVED]
        : [APPROVED, chainConfig.dispenserAddress]
    return ROUTER_READS.encodeFunctionResult(read.name, [
      approved.some(
        (address) => address?.toLowerCase() === read.args[0].toLowerCase()
      )
    ])
  })
  const routerSigner = { ...signer, call } as unknown as Signer

  beforeEach(() => {
    routers += 1
    config = {
      ...chainConfig,
      routerFactoryAddress: `0x${routers.toString(16).padStart(40, '0')}`
    } as Config
    routerDown = false
    call.mockClear()
  })

  function mockChain(params: {
    templateId?: number
    fixedRates?: unknown[]
    dispensers?: unknown[]
    calls?: Record<string, unknown>
  }) {
    constructs(vi.mocked(Datatoken), {
      getId: async () => params.templateId ?? 1,
      getFixedRates: async () => params.fixedRates ?? [],
      getDispensers: async () => params.dispensers ?? [],
      getPublishingMarketFee: async () => publishMarketFee,
      ...params.calls
    })

    const builtFor: string[] = []
    vi.mocked(FixedRateExchange).mockImplementation(function (
      this: void,
      address: string
    ) {
      builtFor.push(address)
      return {
        getExchange: async () => exchange(),
        calcBaseInGivenDatatokensOut: vi.fn(async () => ({
          baseTokenAmount: '3',
          oceanFeeAmount: '0',
          marketFeeAmount: '0',
          consumeMarketFeeAmount: '0'
        })),
        buyDatatokens: vi.fn(async () => ({
          wait: async () => ({ hash: '0xbuy' })
        }))
      } as never
    } as never)

    return builtFor
  }

  const orderWith = (pricing: PricingInfo, price: OrderPrice) =>
    order({
      signer: routerSigner,
      config,
      pricing,
      price,
      serviceIndex: 0,
      providerFees: signedProviderFee({ providerFeeAmount: '0' }),
      consumer: CONSUMER
    })

  it('reads, prices and orders on an approved exchange (template 1)', async () => {
    const startOrder = vi.fn(async () => ({
      wait: async () => ({ hash: '0xorder' })
    }))
    const builtFor = mockChain({
      fixedRates: [{ contractAddress: APPROVED, id: '0xlive' }],
      calls: { startOrder }
    })

    const pricing = await getPricingInfo(routerSigner, DATATOKEN, config)
    expect(pricing.exchangeAddress).to.equal(APPROVED)

    await orderWith(pricing, await getOrderPrice(routerSigner, pricing, config))

    expect(new Set(builtFor)).to.deep.equal(new Set([APPROVED]))
    expect(vi.mocked(approve).mock.calls[0][4]).to.equal(APPROVED)
    expect(startOrder).toHaveBeenCalledOnce()
  })

  it('orders from an approved dispenser (template 2)', async () => {
    const buyFromDispenserAndOrder = vi
      .fn()
      .mockResolvedValue({ wait: async () => ({ hash: '0xreceipt' }) })
    mockChain({
      templateId: 2,
      dispensers: [APPROVED],
      calls: { buyFromDispenserAndOrder }
    })

    const pricing = await getPricingInfo(routerSigner, DATATOKEN, config)
    expect(pricing.dispenserAddress).to.equal(APPROVED)

    await orderWith(pricing, await getOrderPrice(routerSigner, pricing, config))

    expect(buyFromDispenserAndOrder.mock.calls[0][2]).to.equal(APPROVED)
  })

  it('asks the Router once per contract', async () => {
    mockChain({ fixedRates: [{ contractAddress: APPROVED, id: '0xlive' }] })

    const pricing = await getPricingInfo(routerSigner, DATATOKEN, config)
    await getPricingInfo(routerSigner, DATATOKEN, config)
    await getOrderPrice(routerSigner, pricing, config)

    expect(call).toHaveBeenCalledOnce()
  })

  it('does not ask the Router about the chain’s or the config’s own contracts', async () => {
    mockChain({
      fixedRates: [
        { contractAddress: chainConfig.fixedRateExchangeAddress, id: '0xa' },
        { contractAddress: PONTUSX_DEVNET_FIXED_PRICE, id: '0xb' }
      ],
      dispensers: [PONTUSX_DEVNET_DISPENSER]
    })

    await getPricingInfo(routerSigner, DATATOKEN, config)

    expect(call).not.toHaveBeenCalled()
  })

  it('refuses an exchange and a dispenser the Router does not approve', async () => {
    mockChain({
      fixedRates: [{ contractAddress: UNAPPROVED, id: '0xother' }],
      dispensers: [UNAPPROVED]
    })

    await expectThrowsAsync(
      () => getPricingInfo(routerSigner, DATATOKEN, config),
      new RegExp(
        `no usable pricing.*exchange contract ${UNAPPROVED}, dispenser ${UNAPPROVED}.*routerFactoryAddress approves`,
        'i'
      )
    )

    await expectThrowsAsync(
      () =>
        orderWith(
          {
            schema: 'fixed',
            templateId: 1,
            datatokenAddress: DATATOKEN,
            exchangeId: '0xother',
            exchangeAddress: UNAPPROVED,
            baseTokenAddress: BASE_TOKEN,
            baseTokenDecimals: 18,
            publishMarketFee
          },
          { total: '1' } as OrderPrice
        ),
      new RegExp(`on contract ${UNAPPROVED}, which is not.*Router approves`)
    )
    expect(vi.mocked(approve)).not.toHaveBeenCalled()
  })

  it('refuses when the Router cannot be read, before any approval', async () => {
    routerDown = true
    mockChain({ fixedRates: [{ contractAddress: APPROVED, id: '0xlive' }] })
    const refused =
      /Could not read from the Router at .* whether .* is a fixed-rate exchange it approves: router rpc down\./

    await expectThrowsAsync(
      () => getPricingInfo(routerSigner, DATATOKEN, config),
      refused
    )
    await expectThrowsAsync(
      () =>
        orderWith(
          {
            schema: 'fixed',
            templateId: 1,
            datatokenAddress: DATATOKEN,
            exchangeId: '0xlive',
            exchangeAddress: APPROVED,
            baseTokenAddress: BASE_TOKEN,
            baseTokenDecimals: 18,
            publishMarketFee
          },
          { total: '1' } as OrderPrice
        ),
      refused
    )
    expect(vi.mocked(approve)).not.toHaveBeenCalled()
  })

  it('asks again after a failed read', async () => {
    routerDown = true
    mockChain({ fixedRates: [{ contractAddress: APPROVED, id: '0xlive' }] })
    await expectThrowsAsync(
      () => getPricingInfo(routerSigner, DATATOKEN, config),
      /router rpc down/
    )

    routerDown = false
    const pricing = await getPricingInfo(routerSigner, DATATOKEN, config)

    expect(pricing.exchangeAddress).to.equal(APPROVED)
  })

  it('uses a known exchange when the Router cannot be read about another entry', async () => {
    routerDown = true
    mockChain({
      fixedRates: [
        { contractAddress: UNAPPROVED, id: '0xother' },
        { contractAddress: PONTUSX_DEVNET_FIXED_PRICE, id: '0xlive' }
      ]
    })

    const pricing = await getPricingInfo(routerSigner, DATATOKEN, config)

    expect(pricing.exchangeAddress).to.equal(PONTUSX_DEVNET_FIXED_PRICE)
  })

  it('asks again after a refusal', async () => {
    mockChain({ fixedRates: [{ contractAddress: UNAPPROVED, id: '0xother' }] })

    for (let attempt = 0; attempt < 2; attempt++)
      await expectThrowsAsync(
        () => getPricingInfo(routerSigner, DATATOKEN, config),
        /no usable pricing/i
      )

    expect(call).toHaveBeenCalledTimes(2)
  })

  it('asks no Router when the signer is on another chain than the config', async () => {
    mockChain({ fixedRates: [{ contractAddress: APPROVED, id: '0xlive' }] })
    const elsewhere = {
      ...routerSigner,
      call,
      provider: { getNetwork: async () => ({ chainId: 10n }) }
    } as unknown as Signer

    await expectThrowsAsync(
      () => getPricingInfo(elsewhere, DATATOKEN, config),
      /signer is on chain 10, but the config is for chain 32456/
    )
    expect(call).not.toHaveBeenCalled()
  })

  it('without routerFactoryAddress, asks no Router and refuses', async () => {
    mockChain({ fixedRates: [{ contractAddress: APPROVED, id: '0xlive' }] })

    await expectThrowsAsync(
      () => getPricingInfo(routerSigner, DATATOKEN, chainConfig),
      /no usable pricing/i
    )
    expect(call).not.toHaveBeenCalled()
  })
})

describe('a chain ocean.js does not know, with the contracts in the config', () => {
  const CUSTOM_EXCHANGE = getAddress(
    '0x00000000000000000000000000000000000000b1'
  )
  const CUSTOM_DISPENSER = getAddress(
    '0x00000000000000000000000000000000000000b2'
  )
  const config = {
    chainId: 4242424242,
    fixedRateExchangeAddress: CUSTOM_EXCHANGE,
    dispenserAddress: CUSTOM_DISPENSER
  } as Config

  it('reads, prices and orders on the config’s exchange', async () => {
    const startOrder = vi.fn(async () => ({
      wait: async () => ({ hash: '0xorder' })
    }))
    constructs(vi.mocked(Datatoken), {
      getId: async () => 1,
      getFixedRates: async () => [
        { contractAddress: CUSTOM_EXCHANGE, id: '0xlive' }
      ],
      getDispensers: async () => [],
      getPublishingMarketFee: async () => publishMarketFee,
      startOrder
    })
    constructs(vi.mocked(FixedRateExchange), {
      getExchange: async () => exchange(),
      calcBaseInGivenDatatokensOut: async () => ({
        baseTokenAmount: '2',
        oceanFeeAmount: '0',
        marketFeeAmount: '0',
        consumeMarketFeeAmount: '0'
      }),
      buyDatatokens: async () => ({ wait: async () => ({ hash: '0xbuy' }) })
    })

    const pricing = await getPricingInfo(signer, DATATOKEN, config)
    expect(pricing.exchangeAddress).to.equal(CUSTOM_EXCHANGE)

    await order({
      signer,
      config,
      pricing,
      price: await getOrderPrice(signer, pricing, config),
      serviceIndex: 0,
      providerFees: signedProviderFee({ providerFeeAmount: '0' }),
      consumer: CONSUMER
    })

    expect(vi.mocked(approve).mock.calls[0][4]).to.equal(CUSTOM_EXCHANGE)
    expect(startOrder).toHaveBeenCalledOnce()
  })

  it('orders from the config’s dispenser', async () => {
    const buyFromDispenserAndOrder = vi
      .fn()
      .mockResolvedValue({ wait: async () => ({ hash: '0xreceipt' }) })
    constructs(vi.mocked(Datatoken), {
      getId: async () => 2,
      getFixedRates: async () => [],
      getDispensers: async () => [CUSTOM_DISPENSER],
      getPublishingMarketFee: async () => publishMarketFee,
      buyFromDispenserAndOrder
    })

    const pricing = await getPricingInfo(signer, DATATOKEN, config)

    await order({
      signer,
      config,
      pricing,
      price: await getOrderPrice(signer, pricing, config),
      serviceIndex: 0,
      providerFees: signedProviderFee({ providerFeeAmount: '0' }),
      consumer: CONSUMER
    })

    expect(buyFromDispenserAndOrder.mock.calls[0][2]).to.equal(CUSTOM_DISPENSER)
  })
})
