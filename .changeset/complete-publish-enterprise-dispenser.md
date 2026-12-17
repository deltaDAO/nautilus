---
'@deltadao/nautilus': patch
---

`completePublish()` accepts the free datatoken minted with the NFT. `ERC20TemplateEnterprise`
registers that dispenser with the datatoken itself as the allowed swapper, so the reuse check
refused it as priced differently from a `{ type: 'free' }` service, and a free asset whose
`publish()` failed after the mint could not be completed. For the default zero-address
swapper, the datatoken's own address now counts as a match; any other swapper is still
refused.
