---
'@deltadao/nautilus': minor
---

Read the credential list with an access key. `WalletApi2CredentialReader.withAccessKey()` and
`fromEnv()` get a token of their own with the new scope `read_credentials`, and
`listCredentials()` answers the credentials in the key's scope as metadata (id, format, issuer,
when added, store), never the credentials themselves. `AccessKeyTokenSource` accepts the scope,
and `WalletApi2HttpClient` has `listCredentials(walletId)`. The key's admin turns on "Read
credential list" in the wallet UI; a key without it fails with `invalid_scope` or
`scope_not_enabled`. A token source passed to the constructor that does not ask for the scope
fails before any request with `scope_not_requested`.
