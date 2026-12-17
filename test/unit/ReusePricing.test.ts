/**
 * How `completePublish()` compares a reused datatoken's pricing with the service's config.
 *
 * `completePublish()` never changes existing pricing, so a datatoken priced differently
 * from its service would go live as it is: another rate, free instead of fixed, a previous
 * owner's exchange. Every difference that can be read from chain is named.
 */
import { Interface, Wallet } from 'ethers'
import { describe, expect, it, vi } from 'vitest'
import type { PricingConfigWithoutOwner } from '../../src/@types/Publish.js'
import {
  type ExistingPricing,
  pricingMismatches,
  readExistingPricing
} from '../../src/publish/reuse.js'

const OWNER = '0x1111111111111111111111111111111111111111'
const FACTORY = '0x2222222222222222222222222222222222222222'
const OTHER = '0x3333333333333333333333333333333333333333'
const BASE_TOKEN = '0x4444444444444444444444444444444444444444'
const COLLECTOR = '0x5555555555555555555555555555555555555555'
const ZERO = '0x0000000000000000000000000000000000000000'
const DATATOKEN = '0x6666666666666666666666666666666666666666'
/** OP Sepolia's `FixedPriceEnterprise` and `Dispenser` (ocean.js's address data), not the config's. */
const ENTERPRISE_EXCHANGE = '0x6976320eC365202118B4B0B0906E13DDf21633A5'
const CHAIN_DISPENSER = '0x30E4CC2C7A9c6aA2b2Ce93586E3Df24a3A00bcDD'

const reads = vi.hoisted(() => ({
  exchange: {} as Record<string, unknown>,
  fees: {} as Record<string, unknown>,
  dispenser: {} as Record<string, unknown>,
  /** The contract address each reader was constructed with. */
  addresses: [] as string[]
}))

vi.mock('@oceanprotocol/lib', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()

  return {
    ...actual,
    Datatoken: class {
      async getPaymentCollector() {
        return OWNER
      }
    },
    FixedRateExchange: class {
      constructor(address: string) {
        reads.addresses.push(address)
      }
      async getExchange(exchangeId: string) {
        return { ...reads.exchange, exchangeId }
      }
      async getFeesInfo() {
        return reads.fees
      }
    },
    Dispenser: class {
      constructor(address: string) {
        reads.addresses.push(address)
      }
      async status() {
        return reads.dispenser
      }
    }
  }
})

const freCreationParams = {
  fixedRateAddress: OTHER,
  baseTokenAddress: BASE_TOKEN,
  baseTokenDecimals: 18,
  datatokenDecimals: 18,
  fixedRate: '10',
  marketFee: '0.01',
  marketFeeCollector: COLLECTOR
}

const fixed: PricingConfigWithoutOwner = { type: 'fixed', freCreationParams }

/** The exchange `publish()` creates for `fixed`, as the readers report it. */
const exchange: ExistingPricing = {
  schema: 'fixed',
  exchangeId: '0x01',
  exchangeAddress: OTHER,
  exchangeOwner: OWNER,
  baseToken: BASE_TOKEN,
  fixedRate: '10.0',
  marketFee: '0.01',
  marketFeeCollector: COLLECTOR,
  allowedSwapper: ZERO,
  withMint: true,
  paymentCollector: OWNER
}

/** The dispenser `publish()` creates for `{ type: 'free' }`. */
const dispenser: ExistingPricing = {
  schema: 'free',
  dispenserAddress: FACTORY,
  active: true,
  owner: OWNER,
  maxTokens: '1.0',
  maxBalance: '100000000.0',
  allowedSwapper: ZERO,
  isMinter: true,
  paymentCollector: OWNER
}

const compare = (
  pricing: PricingConfigWithoutOwner | undefined,
  existing: ExistingPricing
) =>
  pricingMismatches({
    pricing,
    existing,
    owner: OWNER,
    nftFactoryAddress: FACTORY,
    // The dispenser fixture is on FACTORY, standing in for the config's dispenser.
    dispenserAddress: FACTORY
  })

describe('pricingMismatches', () => {
  it('finds none for the pricing publish() creates', () => {
    expect(compare(fixed, exchange)).to.deep.equal([])
    expect(compare({ type: 'free' }, dispenser)).to.deep.equal([])
    // Addresses in another case are the same addresses.
    expect(
      compare(fixed, {
        ...exchange,
        baseToken: BASE_TOKEN.toUpperCase().replace('0X', '0x')
      })
    ).to.deep.equal([])
  })

  it('names another pricing scheme and stops there', () => {
    expect(compare(fixed, dispenser)).to.deep.equal([
      "it is priced 'free', the service 'fixed'"
    ])
    expect(compare({ type: 'free' }, exchange)).to.deep.equal([
      "it is priced 'fixed', the service 'free'"
    ])
  })

  it('names every difference of a fixed-rate exchange', () => {
    const mismatches = compare(fixed, {
      ...exchange,
      exchangeOwner: OTHER,
      baseToken: OTHER,
      fixedRate: '1.0',
      marketFee: '0.0',
      marketFeeCollector: OTHER,
      allowedSwapper: OTHER,
      withMint: false,
      paymentCollector: OTHER
    })

    expect(mismatches).to.have.length(8)
    for (const what of [
      'the payment collector',
      'the exchange owner',
      'the base token',
      'the rate is 1.0, the service wants 10',
      'the market fee',
      'the market fee collector',
      'the allowed consumer',
      'withMint is false'
    ])
      expect(mismatches.some((entry) => entry.startsWith(what))).to.equal(true)
  })

  it('compares the rate in the units both publish paths create it with', () => {
    // The exchange reports with 18 decimals; a 6-decimal datatoken's rate is scaled with 6.
    const six = {
      ...fixed,
      freCreationParams: {
        ...freCreationParams,
        datatokenDecimals: 6,
        marketFee: '0'
      }
    }

    expect(
      compare(six, {
        ...exchange,
        fixedRate: '0.00000000001',
        marketFee: '0.0'
      })
    ).to.deep.equal([])
    expect(compare(six, { ...exchange, marketFee: '0.0' })).to.have.length(1)
  })

  it('names every difference of a dispenser', () => {
    const mismatches = compare(
      { type: 'free' },
      {
        ...dispenser,
        active: false,
        owner: OTHER,
        maxTokens: '5.0',
        maxBalance: '1.0',
        allowedSwapper: OTHER,
        isMinter: false
      }
    )

    expect(mismatches).to.deep.equal([
      'the dispenser is not active',
      `the dispenser owner is ${OTHER}, the service wants ${OWNER}`,
      'maxTokens is 5.0, the service wants 1',
      'maxBalance is 1.0, the service wants 100000000',
      `the allowed swapper is ${OTHER}, the service wants ${ZERO}`,
      'the dispenser cannot mint, the service wants withMint'
    ])
  })

  it('accepts the ERC721 factory as the owner of a dispenser created with the NFT', () => {
    expect(
      compare({ type: 'free' }, { ...dispenser, owner: FACTORY })
    ).to.deep.equal([])
  })

  describe('the allowed swapper of a dispenser created with the NFT (#235)', () => {
    // ERC20TemplateEnterprise registers its dispenser with the datatoken as the swapper.
    const enterprise = {
      ...dispenser,
      owner: FACTORY,
      allowedSwapper: DATATOKEN
    } as ExistingPricing
    const compareFor = (
      pricing: PricingConfigWithoutOwner,
      existing: ExistingPricing,
      datatokenAddress?: string
    ) =>
      pricingMismatches({
        pricing,
        existing,
        owner: OWNER,
        nftFactoryAddress: FACTORY,
        dispenserAddress: FACTORY,
        datatokenAddress
      })

    it('accepts the datatoken itself as the swapper for the default zero address', () => {
      expect(compareFor({ type: 'free' }, enterprise, DATATOKEN)).to.deep.equal(
        []
      )
      // Addresses in another case are the same addresses.
      expect(
        compareFor({ type: 'free' }, enterprise, DATATOKEN.toLowerCase())
      ).to.deep.equal([])
      // An explicit zero address is the default.
      expect(
        compareFor(
          {
            type: 'free',
            dispenserParams: { allowedSwapper: ZERO }
          },
          enterprise,
          DATATOKEN
        )
      ).to.deep.equal([])
    })

    it('still names a swapper that is neither zero nor the datatoken', () => {
      expect(
        compareFor(
          { type: 'free' },
          { ...enterprise, allowedSwapper: OTHER },
          DATATOKEN
        )
      ).to.deep.equal([
        `the allowed swapper is ${OTHER}, the service wants ${ZERO}`
      ])
    })

    it("still names the datatoken as swapper when it is another datatoken's", () => {
      expect(compareFor({ type: 'free' }, enterprise, OTHER)).to.deep.equal([
        `the allowed swapper is ${DATATOKEN}, the service wants ${ZERO}`
      ])
    })

    it('still names the datatoken as swapper without a datatoken to compare with', () => {
      expect(compareFor({ type: 'free' }, enterprise)).to.deep.equal([
        `the allowed swapper is ${DATATOKEN}, the service wants ${ZERO}`
      ])
    })

    it('compares an explicit swapper as it is', () => {
      const pricing: PricingConfigWithoutOwner = {
        type: 'free',
        dispenserParams: { allowedSwapper: OTHER }
      }

      expect(compareFor(pricing, enterprise, DATATOKEN)).to.deep.equal([
        `the allowed swapper is ${DATATOKEN}, the service wants ${OTHER}`
      ])
      expect(
        compareFor(pricing, { ...enterprise, allowedSwapper: OTHER }, DATATOKEN)
      ).to.deep.equal([])
    })

    it('still accepts a zero-address swapper', () => {
      expect(
        compareFor(
          { type: 'free' },
          { ...enterprise, allowedSwapper: ZERO },
          DATATOKEN
        )
      ).to.deep.equal([])
    })
  })

  it("compares a dispenser with the service's own dispenser parameters", () => {
    const pricing: PricingConfigWithoutOwner = {
      type: 'free',
      dispenserParams: { maxTokens: '5', maxBalance: '10' }
    }

    expect(compare(pricing, dispenser)).to.have.length(2)
    expect(
      compare(pricing, { ...dispenser, maxTokens: '5.0', maxBalance: '10.0' })
    ).to.deep.equal([])
  })

  it('has nothing to compare without a pricing config', () => {
    expect(compare(undefined, exchange)).to.deep.equal([])
  })

  it('names an exchange on another contract than the service asks for', () => {
    expect(
      compare(fixed, { ...exchange, exchangeAddress: ENTERPRISE_EXCHANGE })
    ).to.deep.equal([
      `the exchange contract is ${ENTERPRISE_EXCHANGE}, the service wants ${OTHER}`
    ])
  })

  it('compares the exchange contract regardless of address case', () => {
    expect(
      compare(fixed, { ...exchange, exchangeAddress: OTHER.toLowerCase() })
    ).to.deep.equal([])
  })

  it("names a dispenser on another contract than the config's", () => {
    expect(
      compare(
        { type: 'free' },
        { ...dispenser, dispenserAddress: ENTERPRISE_EXCHANGE }
      )
    ).to.deep.equal([
      `the dispenser contract is ${ENTERPRISE_EXCHANGE}, the chain config's dispenserAddress is ${FACTORY}`
    ])
  })

  it('skips the dispenser contract when no config dispenser is given', () => {
    expect(
      pricingMismatches({
        pricing: { type: 'free' },
        existing: { ...dispenser, dispenserAddress: ENTERPRISE_EXCHANGE },
        owner: OWNER,
        nftFactoryAddress: FACTORY
      })
    ).to.deep.equal([])
  })

  it('refuses a fixed service without freCreationParams', () => {
    expect(compare({ type: 'fixed' }, exchange)).to.deep.equal([
      "the service's fixed pricing has no freCreationParams"
    ])
  })
})

describe('readExistingPricing', () => {
  const config = {
    chainId: 11155420,
    fixedRateExchangeAddress: OTHER,
    dispenserAddress: FACTORY
  } as never
  const signer = new Wallet(`0x${'01'.repeat(32)}`)

  it('reads a fixed-rate exchange, its fees and the payment collector (config address as fallback)', async () => {
    reads.addresses = []
    reads.exchange = {
      exchangeOwner: OWNER,
      baseToken: BASE_TOKEN,
      fixedRate: '10.0',
      allowedSwapper: ZERO,
      withMint: true
    }
    reads.fees = { marketFee: '0.01', marketFeeCollector: COLLECTOR }

    const existing = await readExistingPricing({
      signer,
      chainConfig: config,
      datatokenAddress: DATATOKEN,
      info: { schema: 'fixed', exchangeId: '0x01' } as never
    })

    expect(existing).to.deep.equal(exchange)
    expect(reads.addresses).to.deep.equal([OTHER])
  })

  it("reads the exchange on its own contract, not the config's", async () => {
    reads.addresses = []
    reads.exchange = {
      exchangeOwner: OWNER,
      baseToken: BASE_TOKEN,
      fixedRate: '10.0',
      allowedSwapper: ZERO,
      withMint: true
    }
    reads.fees = { marketFee: '0.01', marketFeeCollector: COLLECTOR }

    const existing = await readExistingPricing({
      signer,
      chainConfig: config,
      datatokenAddress: DATATOKEN,
      info: {
        schema: 'fixed',
        exchangeId: '0x01',
        exchangeAddress: ENTERPRISE_EXCHANGE
      } as never
    })

    expect(existing).to.deep.equal({
      ...exchange,
      exchangeAddress: ENTERPRISE_EXCHANGE
    })
    expect(reads.addresses).to.deep.equal([ENTERPRISE_EXCHANGE])
  })

  it('reads the dispenser at the configured address (fallback)', async () => {
    reads.addresses = []
    reads.dispenser = {
      active: true,
      owner: OWNER,
      maxTokens: '1.0',
      maxBalance: '100000000.0',
      allowedSwapper: ZERO,
      isMinter: true
    }

    const existing = await readExistingPricing({
      signer,
      chainConfig: config,
      datatokenAddress: DATATOKEN,
      info: { schema: 'free' } as never
    })

    expect(existing).to.deep.equal(dispenser)
    expect(reads.addresses).to.deep.equal([FACTORY])
  })

  it("reads the dispenser the datatoken is registered on, not the config's", async () => {
    reads.addresses = []
    reads.dispenser = {
      active: true,
      owner: OWNER,
      maxTokens: '1.0',
      maxBalance: '100000000.0',
      allowedSwapper: ZERO,
      isMinter: true
    }

    const existing = await readExistingPricing({
      signer,
      chainConfig: config,
      datatokenAddress: DATATOKEN,
      info: { schema: 'free', dispenserAddress: CHAIN_DISPENSER } as never
    })

    expect(existing).to.deep.equal({
      ...dispenser,
      dispenserAddress: CHAIN_DISPENSER
    })
    expect(reads.addresses).to.deep.equal([CHAIN_DISPENSER])
  })

  it('refuses a datatoken without pricing, or an exchange without an id', async () => {
    for (const info of [{ schema: 'none' }, { schema: 'fixed' }])
      await expect(
        readExistingPricing({
          signer,
          chainConfig: config,
          datatokenAddress: DATATOKEN,
          info: info as never
        })
      ).rejects.toThrow(/no pricing to read|could not be read/)
  })
})

describe('readExistingPricing on a contract the config’s Router approves', () => {
  const APPROVED = '0x7777777777777777777777777777777777777777'
  const ROUTER_READS = new Interface([
    'function isFixedRateContract(address) view returns (bool)',
    'function isDispenserContract(address) view returns (bool)'
  ])
  const config = {
    chainId: 11155420,
    fixedRateExchangeAddress: OTHER,
    dispenserAddress: FACTORY,
    routerFactoryAddress: '0x8888888888888888888888888888888888888888'
  } as never
  const signer = {
    call: async (tx: { data: string }) => {
      const read = ROUTER_READS.parseTransaction({ data: tx.data })
      if (!read) throw new Error('unexpected eth_call')
      return ROUTER_READS.encodeFunctionResult(read.name, [
        read.name === 'isFixedRateContract' &&
          read.args[0].toLowerCase() === APPROVED.toLowerCase()
      ])
    }
  } as never

  it('reads an approved exchange on its own contract', async () => {
    reads.addresses = []
    reads.exchange = {
      exchangeOwner: OWNER,
      baseToken: BASE_TOKEN,
      fixedRate: '10.0',
      allowedSwapper: ZERO,
      withMint: true
    }
    reads.fees = { marketFee: '0.01', marketFeeCollector: COLLECTOR }

    const existing = await readExistingPricing({
      signer,
      chainConfig: config,
      datatokenAddress: DATATOKEN,
      info: {
        schema: 'fixed',
        exchangeId: '0x01',
        exchangeAddress: APPROVED
      } as never
    })

    expect(existing).to.deep.include({ exchangeAddress: APPROVED })
    expect(reads.addresses).to.deep.equal([APPROVED])
  })

  it('refuses a dispenser the Router does not approve', async () => {
    await expect(
      readExistingPricing({
        signer,
        chainConfig: config,
        datatokenAddress: DATATOKEN,
        info: { schema: 'free', dispenserAddress: APPROVED } as never
      })
    ).rejects.toThrow(/a dispenser the config's Router approves/)
  })
})
