---
'@deltadao/nautilus': patch
---

Paid compute now accepts the Escrow v1 contract that ocean-node on
`@oceanprotocol/contracts` 2.9.0 quotes, on Ethereum mainnet, Optimism, Base, Sepolia and
OP Sepolia. Oasis Sapphire (23294) is not on that list because its v1 contract is already
the `Escrow` in ocean.js 10's address data. Without `config.escrow`, `compute()` funds the
contract the node names if it is one of two. The first is the chain's `EnterpriseEscrow`
(else `Escrow`) in Ocean's address data. The second, on those chains, is its Escrow v1
contract, the `EnterpriseEscrow` in contracts 2.9.0's address data (else its `Escrow`).
nautilus adds no v1 contract when ocean.js reads its address data from `ADDRESS_FILE`. On
Node before 22.3, which lacks `process.getBuiltinModule`, nautilus cannot check the file,
so a set `ADDRESS_FILE` counts as read and no v1 contract is added. An explicit
`config.escrow` (or `escrow` in `compute()`'s context) is still the only contract funded.
Neither address data lists Pontus-X devnet or testnet, so both still need it. nautilus
refuses any other quoted contract with `EscrowPaymentNotAllowedError`
(`'escrow-address'`). Its message now lists every accepted contract and the rule that
chose it.

`compute()` tells Escrow v1 from v2 with an ERC-165 check. When that check fails for any
reason other than a revert without revert data, `compute()` now throws before anything is
sent. It used to treat the contract as v1. A `Nautilus` instance now also serialises paid
jobs per escrow contract.
