import {
  type Config,
  ConfigHelper,
  Datatoken,
  getOceanArtifactsAddressesByChainId
} from '@oceanprotocol/lib'
import { isAddress, type Signer } from 'ethers'

/**
 * Ocean's default config for a chain, or `null` if it ships none, with the chain's
 * `FixedPriceEnterprise` (used by Ocean Enterprise markets) as `fixedRateExchangeAddress`
 * where listed; `ConfigHelper` only knows the plain `FixedPrice`.
 */
export function getOceanConfig(
  chainId: number,
  infuraProjectId?: string
): Config | null {
  const config = new ConfigHelper().getConfig(chainId, infuraProjectId)

  if (!config) return null

  const enterprise = enterpriseContracts(
    chainId,
    config.fixedRateExchangeAddress
  )?.fixedPriceEnterprise

  return enterprise
    ? { ...config, fixedRateExchangeAddress: enterprise }
    : config
}

/** The chain's `FixedPriceEnterprise` from Ocean's address data (`ADDRESS_FILE` if set), if any. */
export function enterpriseFixedRateExchangeAddress(
  chainId: number
): string | undefined {
  return getChainContracts(chainId).fixedPriceEnterprise
}

/** A chain's exchange and dispenser contracts, as ocean.js lists them. */
export interface ChainContracts {
  /** `ConfigHelper`'s `fixedRateExchangeAddress`. */
  fixedPrice?: string
  fixedPriceEnterprise?: string
  /** Holds the base-token allowlist of `FixedPriceEnterprise`. */
  enterpriseFeeCollector?: string
  /** `ConfigHelper`'s `dispenserAddress`. */
  dispenser?: string
}

const helperContracts = new Map<
  string,
  Pick<ChainContracts, 'fixedPrice' | 'dispenser'>
>()

/** The chain's contracts; enterprise ones only from an address-data entry with `ConfigHelper`'s `FixedPrice`. */
export function getChainContracts(chainId: number): ChainContracts {
  const key = `${chainId}|${process.env.ADDRESS_FILE ?? ''}`
  let helper = helperContracts.get(key)

  if (!helper) {
    let config: Config | null = null
    try {
      config = new ConfigHelper().getConfig(chainId) || null
    } catch {
      config = null
    }

    const fixedPrice = addressOrUndefined(config?.fixedRateExchangeAddress)
    const dispenser = addressOrUndefined(config?.dispenserAddress)
    helper = {
      ...(fixedPrice ? { fixedPrice } : {}),
      ...(dispenser ? { dispenser } : {})
    }
    helperContracts.set(key, helper)
  }

  return { ...helper, ...enterpriseContracts(chainId, helper.fixedPrice) }
}

/** The chain's `FixedPrice` and `FixedPriceEnterprise`, and `config.fixedRateExchangeAddress`. */
export function knownExchanges(
  config: Config,
  chain = getChainContracts(Number(config.chainId))
): string[] {
  return [
    chain.fixedPrice,
    chain.fixedPriceEnterprise,
    config.fixedRateExchangeAddress
  ].filter((address): address is string => Boolean(address))
}

/** The chain's `Dispenser` and `config.dispenserAddress`. */
export function knownDispensers(
  config: Config,
  chain = getChainContracts(Number(config.chainId))
): string[] {
  return [chain.dispenser, config.dispenserAddress].filter(
    (address): address is string => Boolean(address)
  )
}

/** The enterprise contracts of the address-data entry whose `FixedPrice` is `fixedPrice`. */
function enterpriseContracts(
  chainId: number,
  fixedPrice: string | undefined
): Pick<ChainContracts, 'fixedPriceEnterprise' | 'enterpriseFeeCollector'> {
  let addresses: Record<string, unknown> | null = null

  try {
    addresses = getOceanArtifactsAddressesByChainId(chainId)
  } catch {
    addresses = null
  }

  const listed = addressOrUndefined(addresses?.FixedPrice)

  if (!listed || !fixedPrice || !sameAddress(listed, fixedPrice)) return {}

  const fixedPriceEnterprise = addressOrUndefined(
    addresses?.FixedPriceEnterprise
  )
  const enterpriseFeeCollector = addressOrUndefined(
    addresses?.EnterpriseFeeCollector
  )

  return {
    ...(fixedPriceEnterprise ? { fixedPriceEnterprise } : {}),
    ...(enterpriseFeeCollector ? { enterpriseFeeCollector } : {})
  }
}

function addressOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && isAddress(value) ? value : undefined
}

/** Case-insensitive; `false` when either is missing. */
export function sameAddress(
  a: string | undefined,
  b: string | undefined
): boolean {
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase())
}

/**
 * The chain the signer is connected to.
 *
 * ethers v6 removed `Signer.getChainId()` and returns a `bigint` from the network, hence
 * the conversion.
 */
export async function getChainId(signer: Signer): Promise<number> {
  if (!signer.provider)
    throw new Error(
      'The signer has no provider, so its chain cannot be determined.'
    )

  return Number((await signer.provider.getNetwork()).chainId)
}

/**
 * The signer's balance of a datatoken.
 *
 * @param config the chain config, as `Nautilus.getOceanConfig()` returns it. Without it,
 * the chain id is read from the signer (the balance needs no contract address from the
 * config). Either way ocean.js is given the chain, so it does not look a config up for an
 * undefined network, which it reports as an error ("No config found for given network
 * 'undefined'").
 */
export async function getDatatokenBalance(
  signer: Signer,
  datatokenAddress: string,
  config?: Config
): Promise<string> {
  const chainConfig =
    config ?? ({ chainId: await getChainId(signer) } as Config)

  return new Datatoken(signer, chainConfig.chainId, chainConfig).balance(
    datatokenAddress,
    await signer.getAddress()
  )
}

/** Second-precision ISO-8601, the form DDO v5 timestamps use. */
export function dateToStringNoMS(date: Date): string {
  return date.toISOString().replace(/\.[0-9]{3}Z$/, 'Z')
}

export function removeDuplicatesFromArray<T>(array: T[]): T[] {
  return Array.from(new Set(array))
}

export function combineArrays<T>(arrayOne: T[], arrayTwo: T[]): T[] {
  return removeDuplicatesFromArray([...arrayOne, ...arrayTwo])
}

export function getAllPromisesOnArray<E, P>(
  array: E[],
  promise: (element: E) => Promise<P>
): Promise<P[]> {
  return Promise.all(array.map((element) => promise(element)))
}
