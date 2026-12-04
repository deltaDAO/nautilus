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

**New**

- `PricingInfo.exchangeAddress` and `PricingInfo.dispenserAddress`.
- `exchangeAddressOf(pricing, config)` and `dispenserAddressOf(pricing, config)`, which
  resolve them and fall back to the config.
