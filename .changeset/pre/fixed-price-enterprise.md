---
'@deltadao/nautilus': minor
---

Default the fixed-rate exchange to the chain's `FixedPriceEnterprise`. Read and use every
existing exchange and dispenser on the contract its datatoken lists.

ocean.js's `ConfigHelper` fills `fixedRateExchangeAddress` from the plain `FixedPrice` entry
only. Ocean Enterprise markets, the deltaDAO market among them, publish on
`FixedPriceEnterprise`. nautilus also priced, ordered and repriced every exchange through
`config.fixedRateExchangeAddress`. An exchange on the other contract then read as all zeros
and looked inactive, so its asset showed as unpriced.

**Changed**

- **`fixedRateExchangeAddress` defaults to `FixedPriceEnterprise`.** `Nautilus.create` and
  `getOceanConfig(chainId)` take the chain's `FixedPriceEnterprise` from Ocean's address data
  (ocean.js's bundled addresses, or `ADDRESS_FILE` when set). The data lists one for OP
  Sepolia, Optimism, Sepolia and Ethereum mainnet. Other chains, Pontus-X devnet among them,
  keep `ConfigHelper`'s `FixedPrice`. A `config.fixedRateExchangeAddress` passed to
  `Nautilus.create` wins. New fixed-rate pricing whose `fixedRateAddress` comes from the
  config is now created on `FixedPriceEnterprise`. Pass the plain `FixedPrice` to keep it.
  `EnterpriseFeeCollector` sets `FixedPriceEnterprise`'s protocol fee per base token, and it
  can be higher. On OP Sepolia with devEURAU it is 1.9%, against 0.2% on `FixedPrice`.
  `FixedPriceEnterprise` also sells only for base tokens that `EnterpriseFeeCollector`
  allows. It creates an exchange in any base token, but every purchase in another one
  reverts. On Ethereum mainnet and Optimism the collector allows native USDC but not OCEAN or
  WETH. On Sepolia and OP Sepolia it allows OCEAN.
- **`publish()`, `completePublish()` and `edit()` check the base token.** Before any
  transaction, they ask `EnterpriseFeeCollector.isTokenAllowed()` about each new fixed-rate
  exchange on the chain's `FixedPriceEnterprise`. Any other exchange except the chain's
  `FixedPrice` is asked for its `enterpriseFeeCollector()`, so a `FixedPriceEnterprise` of
  your own is checked against its own collector. An exchange without that function is not
  checked. A base token the collector does not allow fails with an error that names it. Use
  an allowed token, or pass the plain `FixedPrice` as `fixedRateAddress`. This is the one
  new default that can need a change on the caller's side: OCEAN-priced assets on Ethereum
  mainnet and Optimism that take `fixedRateAddress` from the config are refused until the
  caller changes one of the two.
- **`FixedPriceEnterprise` comes from one source.** `ConfigHelper` finds a chain's addresses
  by network name, the address data by chain id. With an `ADDRESS_FILE` keyed differently,
  the two can disagree. nautilus takes `FixedPriceEnterprise` only from an address-data entry
  whose `FixedPrice` is `ConfigHelper`'s, and keeps `ConfigHelper`'s `FixedPrice` otherwise.

**Fixes**

- **Existing exchanges are read on their own contract.** `getPricingInfo()` reads each
  `getFixedRates()` entry on the entry's `contractAddress` and returns that contract as the
  new `PricingInfo.exchangeAddress`. These use it too: `getOrderPrice()`, `editPrice()`,
  `completePublish()`'s check of a reused datatoken, and `order()` (the exchange of
  `buyFromFreAndOrder` and `buyDatatokens`, and the base-token approval on template 1).
  `config.fixedRateExchangeAddress` is only the fallback for pricing that names no contract.
- **`completePublish()` compares the contract.** It refuses a reused datatoken whose exchange
  is on another contract than its service's `freCreationParams.fixedRateAddress`. It also
  refuses one whose dispenser is not the config's `dispenserAddress`. Both count as a pricing
  difference and fail before any transaction. Before, such an exchange read as unpriced on the
  config's contract, and nautilus priced it again.
- **Free datatokens are ordered from their own dispenser.** `getPricingInfo()` returns the
  dispenser the datatoken is registered on (from its `getDispensers()`) as the new
  `PricingInfo.dispenserAddress`. That is the config's dispenser when the datatoken lists it,
  else the first one listed. `order()` uses it (`buyFromDispenserAndOrder` on templates 2 and
  4, `dispense` on template 1), and so does `completePublish()`'s check of a reused datatoken.
  `config.dispenserAddress` now only creates dispensers and serves as the fallback. Its
  default is unchanged, since Ocean's address data lists one `Dispenser` per chain.
- **Only known or Router-approved contracts are used.** nautilus accepts an exchange
  contract only if it is the chain's `FixedPrice` or `FixedPriceEnterprise` from Ocean's
  address data, the config's `fixedRateExchangeAddress`, or a contract the Router at the
  config's `routerFactoryAddress` approves (`isFixedRateContract`). It accepts a dispenser
  only if it is the chain's `Dispenser`, the config's `dispenserAddress`, or approved by the
  Router (`isDispenserContract`). nautilus asks the Router only about other contracts. It
  keeps an approval for the process and asks again after a refusal. A Router that cannot be
  read refuses the contract.
  `getPricingInfo()` skips any other `getFixedRates()` or `getDispensers()` entry, and throws
  when nothing usable is left. Without a config it counts only the chain's own contracts
  from Ocean's address data, so on a chain ocean.js does not know it throws. Pass the
  config there.
  `exchangeAddressOf()` and `dispenserAddressOf()` throw for any other contract, so `order()`
  approves nothing for it. `publish()`, `completePublish()` and `edit()` refuse new pricing on
  any other contract before any transaction. For a custom deployment, set the two addresses
  or the Router in the config.

**New**

- `PricingInfo.exchangeAddress` and `PricingInfo.dispenserAddress`.
- `exchangeAddressOf(pricing, config, signer)` and
  `dispenserAddressOf(pricing, config, signer)`, which resolve them, fall back to the config
  and refuse contracts nautilus does not use.
- `isUsablePricingContract(kind, address, config, signer)`, which tells whether nautilus
  uses an exchange or dispenser.
