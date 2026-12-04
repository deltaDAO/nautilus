/**
 * Pricing, derived from chain state.
 *
 * Nautilus v1 read prices from the Ocean subgraph. That is gone: the current `Config` has
 * no `subgraphUri` at all, and ocean.js derives everything from contract reads plus the
 * indexed `indexedMetadata.stats[].prices`. This module does the same, so nautilus no
 * longer depends on urql, graphql or a subgraph deployment.
 */
import {
  type Config,
  Datatoken,
  type FixedPriceExchange,
  FixedRateExchange,
  type PublishingMarketFee,
  unitsToAmount,
  ZERO_ADDRESS
} from '@oceanprotocol/lib'
import { Decimal } from 'decimal.js'
import { getAddress, Interface, isAddress, type Signer } from 'ethers'
import { endSentence } from '../node/messages.js'
import { errorMessage } from './http.js'
import {
  type ChainContracts,
  getChainContracts,
  getChainId,
  knownDispensers,
  knownExchanges,
  sameAddress
} from './index.js'

export type PricingSchema = 'fixed' | 'free' | 'none'

export interface PricingInfo {
  schema: PricingSchema
  /** Datatoken template: 1 (basic), 2 (enterprise) or 4 (confidential EVM). */
  templateId: number
  datatokenAddress: string
  /** The *active* fixed-rate exchange, when `schema` is `'fixed'`. */
  exchangeId?: string
  /**
   * The contract `exchangeId` lives on, from its `getFixedRates()` entry; the id is unknown
   * on any other. When absent, `config.fixedRateExchangeAddress` is used. Only the chain's
   * `FixedPrice` and `FixedPriceEnterprise`, `config.fixedRateExchangeAddress` and
   * exchanges the config's Router approves are accepted.
   */
  exchangeAddress?: string
  /**
   * The dispenser the datatoken is registered on, when `schema` is `'free'`; on any other
   * the order reverts. When absent, `config.dispenserAddress` is used. Only the chain's
   * `Dispenser`, `config.dispenserAddress` and dispensers the config's Router approves are
   * accepted.
   */
  dispenserAddress?: string
  baseTokenAddress?: string
  baseTokenDecimals?: number
  publishMarketFee: PublishingMarketFee
}

/**
 * Your market's cut of a fixed-rate order, and who collects it.
 *
 * Both halves are required, because an amount on its own has nowhere to go: the exchange
 * pays its swap fee to whichever address the order names, and that used to be the
 * *publish* market's collector — so a consume-market fee was quoted to the caller and then
 * handed to somebody else.
 */
export interface ConsumeMarketFee {
  /** The account that collects the fee. */
  address: string
  /**
   * The cut as a decimal **fraction**, not an amount — `'0.01'` is 1%.
   *
   * This is the unit the exchange works in: it scales the fraction by 1e18 and derives the
   * amount from the swap itself, so an absolute token amount passed here was read as a
   * percentage and meant something else entirely.
   */
  fee: string
}

export interface OrderPrice {
  /**
   * What to approve and spend **in the base token**, the exchange's own fees included.
   *
   * Only the base token: the publish-market fee is charged separately, in a token of its
   * own choosing, and nautilus approves it for you. Adding it in here mixed two currencies
   * into one number — and, because the contract reports it in base units while this is a
   * human-readable amount, mixed two *units* as well.
   */
  total: string
  /** Base-token amount the exchange charges, its own fees included. */
  baseTokenAmount: string
  opcFee: string
  /** The publishing market's cut, in `publishMarketFeeToken` — not in the base token. */
  publishMarketFee: string
  /** What your market collects — the absolute amount the exchange derived from `fee`. */
  consumeMarketFee: string
  /**
   * The consume-market fee this quote was calculated with.
   *
   * Carried on the quote rather than taken as a second argument to `order()`, so the fee
   * that was priced is necessarily the fee that gets charged, to the address it was priced
   * with.
   */
  consumeMarket?: ConsumeMarketFee
}

/**
 * Reads which pricing scheme a datatoken uses.
 *
 * `getFixedRates()` and `getDispensers()` are the authoritative source — a datatoken can
 * have neither, in which case it simply cannot be ordered.
 *
 * `getFixedRates()` is a history rather than a shortlist, so only an *active* exchange
 * counts as fixed-rate pricing; a datatoken whose exchanges are all deactivated falls
 * through to its dispenser.
 *
 * Entries on contracts nautilus does not use (see {@link isUsablePricingContract}) are
 * skipped, and so are entries the Router could not be asked about. When nothing usable is
 * left, this throws, with the Router's error if there was one.
 *
 * @param config the chain config, as `Nautilus.getOceanConfig()` returns it. Without it,
 * the chain id is read from the signer, only the chain's contracts from Ocean's address
 * data count (no config contracts, no Router), and the first usable fixed-rate entry is
 * reported as `fixed` without checking that its exchange is active. On a chain ocean.js
 * does not know, or for pricing on any other contract, pass the config.
 */
export async function getPricingInfo(
  signer: Signer,
  datatokenAddress: string,
  config?: Config
): Promise<PricingInfo> {
  // Without a config, the chain id is read from the signer (the datatoken reads need no
  // contract address from it): ocean.js is given the chain either way, so it does not look
  // a config up for an undefined network, which it reports as an error ("No config found
  // for given network 'undefined'").
  const chainConfig =
    config ?? ({ chainId: await getChainId(signer) } as Config)
  const datatoken = new Datatoken(signer, chainConfig.chainId, chainConfig)

  const [templateId, fixedRates, dispensers, publishMarketFee] =
    await Promise.all([
      datatoken.getId(datatokenAddress),
      datatoken.getFixedRates(datatokenAddress),
      datatoken.getDispensers(datatokenAddress),
      datatoken.getPublishingMarketFee(datatokenAddress)
    ])

  const chain = getChainContracts(Number(chainConfig.chainId))
  // An entry naming no contract falls back to the config's.
  let routerError: unknown
  const usable = async (kind: PricingContract, address: string | undefined) => {
    if (!address) return true
    try {
      return await isUsablePricingContract(
        kind,
        address,
        chainConfig,
        signer,
        chain
      )
    } catch (error) {
      routerError ??= error
      return false
    }
  }

  const rates = fixedRates ?? []
  const ratesUsable = await Promise.all(
    rates.map((row) => usable('exchange', extractExchangeAddress(row)))
  )
  const usableRates = rates.filter((_, index) => ratesUsable[index])

  if (usableRates.length) {
    // Without a config the entries are not resolved. Report the scheme as read and let
    // `order()` fail on the missing base token, which names the real problem — falling
    // through to 'none' here would blame the datatoken instead.
    if (!config) {
      const exchangeAddress = extractExchangeAddress(usableRates[0])

      return {
        schema: 'fixed',
        templateId: Number(templateId),
        datatokenAddress,
        exchangeId: extractExchangeId(usableRates[0]),
        ...(exchangeAddress ? { exchangeAddress } : {}),
        publishMarketFee
      }
    }

    const active = await findActiveExchange(signer, config, usableRates)

    // No *active* exchange is not fixed-rate pricing: fall through, because a dispenser
    // may well be live. Reporting 'fixed' on the strength of a deactivated exchange
    // pointed orders at one that reverts, and hid the dispenser that would have worked.
    if (active)
      return {
        schema: 'fixed',
        templateId: Number(templateId),
        datatokenAddress,
        exchangeId: active.exchangeId,
        exchangeAddress: active.exchangeAddress,
        baseTokenAddress: active.exchange.baseToken,
        baseTokenDecimals: toDecimals(active.exchange.btDecimals),
        publishMarketFee
      }
  }

  const listedDispensers = (dispensers ?? []).filter(
    (row): row is string => typeof row === 'string' && isAddress(row)
  )
  const dispensersUsable = await Promise.all(
    listedDispensers.map((address) => usable('dispenser', address))
  )
  const dispenserAddress = pickDispenser(
    listedDispensers.filter((_, index) => dispensersUsable[index]),
    config
  )

  // Entries that are not addresses leave the config's dispenser as the fallback.
  if (dispenserAddress || (dispensers?.length && !listedDispensers.length))
    return {
      schema: 'free',
      templateId: Number(templateId),
      datatokenAddress,
      ...(dispenserAddress ? { dispenserAddress } : {}),
      publishMarketFee
    }

  const foreign = [
    ...new Set([
      ...rates.flatMap((row, index) =>
        ratesUsable[index]
          ? []
          : [`exchange contract ${extractExchangeAddress(row)}`]
      ),
      ...listedDispensers.flatMap((address, index) =>
        dispensersUsable[index] ? [] : [`dispenser ${getAddress(address)}`]
      )
    ])
  ]

  if (routerError) throw routerError

  if (foreign.length)
    throw new Error(
      `Datatoken ${datatokenAddress} has no usable pricing. It lists pricing on contracts nautilus does not use: ${foreign.join(', ')}. Nautilus uses the FixedPrice, FixedPriceEnterprise and Dispenser contracts of Ocean's address data, the config's fixedRateExchangeAddress and dispenserAddress, and contracts the Router at the config's routerFactoryAddress approves. For a custom deployment, set those in the config.`
    )

  return {
    schema: 'none',
    templateId: Number(templateId),
    datatokenAddress,
    publishMarketFee
  }
}

/**
 * What ordering one datatoken will cost.
 *
 * Free (dispenser) pricing still carries the publish market's fee, so this is not simply
 * zero.
 *
 * @param consumeMarketFee your own market's cut, if you charge one. Only fixed-rate
 * pricing can carry it — see {@link ConsumeMarketFee}.
 */
export async function getOrderPrice(
  signer: Signer,
  pricing: PricingInfo,
  config: Config,
  consumeMarketFee?: ConsumeMarketFee
): Promise<OrderPrice> {
  const publishMarketFee = await readPublishMarketFee(signer, pricing)

  const consumeMarket = validateConsumeMarketFee(pricing, consumeMarketFee)

  if (pricing.schema !== 'fixed' || !pricing.exchangeId)
    return {
      total: '0',
      baseTokenAmount: '0',
      opcFee: '0',
      publishMarketFee,
      consumeMarketFee: '0'
    }

  const exchange = new FixedRateExchange(
    await exchangeAddressOf(pricing, config, signer),
    signer,
    config.chainId,
    config
  )

  const priceAndFees = await exchange.calcBaseInGivenDatatokensOut(
    pricing.exchangeId,
    '1',
    consumeMarket?.fee || '0'
  )

  return {
    // `baseTokenAmount` is what the exchange wants in, fees included — the OPC cut, its
    // own market fee and the consume-market fee are all already inside it. Adding those
    // back on top double-counted them, and adding the consume-market *fraction* to a token
    // amount was not even the same unit.
    total: priceAndFees.baseTokenAmount,
    baseTokenAmount: priceAndFees.baseTokenAmount,
    opcFee: priceAndFees.oceanFeeAmount,
    publishMarketFee,
    consumeMarketFee: priceAndFees.consumeMarketFeeAmount || '0',
    ...(consumeMarket ? { consumeMarket } : {})
  }
}

/**
 * Whether the node reports a usable order for this service in `initialize`'s
 * `validOrder`.
 *
 * ocean-node's compute `initialize` reports one for an input whose `transferTxId` is still
 * valid; its access `initialize` reports none. `access()` then looks the account's previous
 * order up on chain itself.
 */
export function hasReusableOrder(initialize: { validOrder?: string }): boolean {
  return Boolean(initialize?.validOrder)
}

/** `pricing.exchangeAddress`, else the config's; throws when neither is set or nautilus does not use the contract. */
export async function exchangeAddressOf(
  pricing: PricingInfo,
  config: Config,
  signer: Signer
): Promise<string> {
  const address = pricing.exchangeAddress || config.fixedRateExchangeAddress

  if (!address)
    throw new Error(
      `Fixed-rate exchange ${pricing.exchangeId} of datatoken ${pricing.datatokenAddress} has no contract address: the datatoken did not name one, and the chain config has no fixedRateExchangeAddress, so it cannot be priced or ordered.`
    )

  if (!(await isUsablePricingContract('exchange', address, config, signer)))
    throw new Error(
      `Fixed-rate exchange ${pricing.exchangeId} of datatoken ${pricing.datatokenAddress} is on contract ${address}, which is not this chain's FixedPrice, FixedPriceEnterprise, the config's fixedRateExchangeAddress or an exchange the config's Router approves. Nautilus does not trade on it. For a custom deployment, set fixedRateExchangeAddress or routerFactoryAddress in the config.`
    )

  return address
}

/** `pricing.dispenserAddress`, else the config's; throws when neither is set or nautilus does not use the contract. */
export async function dispenserAddressOf(
  pricing: PricingInfo,
  config: Config,
  signer: Signer
): Promise<string> {
  const address = pricing.dispenserAddress || config.dispenserAddress

  if (!address)
    throw new Error(
      `Datatoken ${pricing.datatokenAddress} names no dispenser contract, and the chain config has no dispenserAddress, so it cannot be ordered.`
    )

  if (!(await isUsablePricingContract('dispenser', address, config, signer)))
    throw new Error(
      `Datatoken ${pricing.datatokenAddress} names dispenser ${address}, which is not this chain's Dispenser, the config's dispenserAddress or a dispenser the config's Router approves. Nautilus does not order from it. For a custom deployment, set dispenserAddress or routerFactoryAddress in the config.`
    )

  return address
}

export type PricingContract = 'exchange' | 'dispenser'

const ROUTER = new Interface([
  'function isFixedRateContract(address) view returns (bool)',
  'function isDispenserContract(address) view returns (bool)'
])

const routerApprovals = new Map<string, Promise<boolean>>()

/**
 * Whether nautilus prices and orders on this exchange or dispenser: the chain's own
 * contract from Ocean's address data, the config's `fixedRateExchangeAddress` or
 * `dispenserAddress`, or a contract the Router at `config.routerFactoryAddress` approves
 * (`isFixedRateContract` / `isDispenserContract`).
 *
 * The Router is only asked about other contracts. An approval is kept for the process, a
 * refusal is asked again next time. When the Router cannot be read, or the signer is on
 * another chain than `config.chainId`, this throws.
 */
export async function isUsablePricingContract(
  kind: PricingContract,
  address: string,
  config: Config,
  signer: Signer,
  chain: ChainContracts = getChainContracts(Number(config.chainId))
): Promise<boolean> {
  const known =
    kind === 'exchange'
      ? knownExchanges(config, chain)
      : knownDispensers(config, chain)

  if (known.some((entry) => sameAddress(entry, address))) return true

  const router = config.routerFactoryAddress
  if (!router || !isAddress(router) || !isAddress(address)) return false

  const method =
    kind === 'exchange' ? 'isFixedRateContract' : 'isDispenserContract'
  const chainId = signer.provider
    ? await getChainId(signer)
    : Number(config.chainId)

  if (chainId !== Number(config.chainId))
    throw new Error(
      `The signer is on chain ${chainId}, but the config is for chain ${config.chainId}, so nautilus does not ask the config's Router about ${address}.`
    )

  const key = [chainId, router, method, address].join('|').toLowerCase()
  let approved = routerApprovals.get(key)

  if (!approved) {
    approved = signer
      .call({ to: router, data: ROUTER.encodeFunctionData(method, [address]) })
      .then((result) => ROUTER.decodeFunctionResult(method, result)[0] === true)
    routerApprovals.set(key, approved)
    const forget = () => routerApprovals.delete(key)
    approved.then((ok) => ok || forget(), forget)
  }

  try {
    return await approved
  } catch (error) {
    throw new Error(
      `Could not read from the Router at ${router} whether ${address} is ${kind === 'exchange' ? 'a fixed-rate exchange' : 'a dispenser'} it approves: ${endSentence(errorMessage(error))} Nautilus does not use a contract it cannot check.`
    )
  }
}

/** The config's dispenser if the datatoken is registered on it, else the first one. */
function pickDispenser(
  addresses: string[],
  config?: Config
): string | undefined {
  const usable = addresses.map((address) => getAddress(address))

  return (
    usable.find((address) => sameAddress(address, config?.dispenserAddress)) ??
    usable[0]
  )
}

/**
 * The first *active* exchange on the datatoken, and the contract it lives on.
 *
 * `getFixedRates()` is a history, not a shortlist: deactivating an exchange leaves it
 * listed on the datatoken, so entry zero is regularly a dead one.
 *
 * Each id is read on its entry's own `contractAddress` (`FixedPrice` or
 * `FixedPriceEnterprise`), else on `config.fixedRateExchangeAddress`.
 */
async function findActiveExchange(
  signer: Signer,
  config: Config,
  rows: unknown[]
): Promise<
  | {
      exchangeId: string
      exchangeAddress: string
      exchange: FixedPriceExchange
    }
  | undefined
> {
  const contracts = new Map<string, FixedRateExchange>()
  const contractAt = (address: string) => {
    const key = address.toLowerCase()
    let contract = contracts.get(key)

    if (!contract) {
      contract = new FixedRateExchange(address, signer, config.chainId, config)
      contracts.set(key, contract)
    }

    return contract
  }

  for (const row of rows) {
    const exchangeId = extractExchangeId(row)
    if (!exchangeId) continue

    const exchangeAddress =
      extractExchangeAddress(row) || config.fixedRateExchangeAddress
    if (!exchangeAddress) continue

    // One unreadable row must not hide the others: an id this contract does not know
    // throws rather than answering.
    const exchange = await contractAt(exchangeAddress)
      .getExchange(exchangeId)
      .catch(() => undefined)

    if (exchange?.active) return { exchangeId, exchangeAddress, exchange }
  }

  return undefined
}

/**
 * The publish-market fee as a human-readable amount of its own token.
 *
 * `getPublishingMarketFee()` hands back the raw `uint256` — base units — while every other
 * amount here is human-readable. Reporting it unconverted made the two indistinguishable,
 * and the one place that then spent it (`approve`, which scales by the token's decimals)
 * inflated it by a further 10^18.
 */
async function readPublishMarketFee(
  signer: Signer,
  pricing: PricingInfo
): Promise<string> {
  const fee = pricing.publishMarketFee
  const amount = fee?.publishMarketFeeAmount

  if (!amount || amount === '0') return '0'

  // Decimals come from the fee's own token, which need not be the exchange's base token.
  return unitsToAmount(signer, fee.publishMarketFeeToken, amount)
}

/**
 * Rejects a consume-market fee this order cannot actually carry.
 *
 * Quoting a fee that nothing charges — or charges to the wrong account — is worse than
 * refusing it, because the caller believes their market is being paid.
 */
function validateConsumeMarketFee(
  pricing: PricingInfo,
  consumeMarketFee?: ConsumeMarketFee
): ConsumeMarketFee | undefined {
  if (!consumeMarketFee || toDecimal(consumeMarketFee.fee).lte(0))
    return undefined

  if (!consumeMarketFee.address || consumeMarketFee.address === ZERO_ADDRESS)
    throw new Error(
      'A consume-market fee needs the address that collects it; a fee paid to the zero address is simply lost.'
    )

  if (pricing.schema !== 'fixed')
    throw new Error(
      `A consume-market fee rides on the fixed-rate swap, and this datatoken is priced '${pricing.schema}' — there is no swap to take it from. Order without the fee, or price the asset with a fixed-rate exchange.`
    )

  if (toDecimal(consumeMarketFee.fee).gte(1))
    throw new Error(
      `A consume-market fee is a fraction of the swap, not an amount: '${consumeMarketFee.fee}' means ${toDecimal(consumeMarketFee.fee).mul(100)}% of it. Pass '0.01' for 1%.`
    )

  return consumeMarketFee
}

/** `btDecimals` arrives as a string or a bigint, and 0 is a legitimate value. */
function toDecimals(value: unknown): number {
  const parsed = Number.parseInt(String(value ?? ''), 10)

  return Number.isFinite(parsed) ? parsed : 18
}

/**
 * `getFixedRates()` returns loosely-typed rows. Depending on the ABI shape the exchange id
 * arrives as a named field, a plain string, or the second tuple element.
 */
function extractExchangeId(row: unknown): string | undefined {
  if (typeof row === 'string') return row

  if (row && typeof row === 'object') {
    const record = row as Record<string, unknown>

    for (const key of ['exchangeId', 'id', '1']) {
      const value = record[key]
      if (typeof value === 'string' && value) return value
    }
  }

  return undefined
}

/** A `getFixedRates()` row's `contractAddress` (named or first tuple element), checksummed. */
function extractExchangeAddress(row: unknown): string | undefined {
  if (!row || typeof row !== 'object') return undefined

  const record = row as Record<string, unknown>

  for (const key of ['contractAddress', '0']) {
    const value = record[key]
    if (typeof value === 'string' && isAddress(value)) return getAddress(value)
  }

  return undefined
}

/** `new Decimal()` throws on unparseable input; a missing price is worth zero, not a crash. */
function toDecimal(value: string): Decimal {
  try {
    return new Decimal(value || 0)
  } catch {
    return new Decimal(0)
  }
}
