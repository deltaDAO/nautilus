---
'@deltadao/nautilus': minor
---

Scripts, CI jobs and MCP servers present credentials and sign DDOs with an access key that an
organisation admin issued in the wallet UI (walt.id wallet-api2). They no longer need a Hanko
session token copied from a browser.

- `WalletApi2CredentialProvider.withAccessKey({ gateway, accessKey | accessKeyFile, walletId?, address?, organization?, actor?, … })`
  and `WalletApi2CredentialProvider.fromEnv()` read `PONTUSX_ACCESS_KEY` or
  `PONTUSX_ACCESS_KEY_FILE`, and `PONTUSX_WALLET_URL`. nautilus exchanges the key at
  `<PONTUSX_WALLET_URL>/api/gateway` for short-lived, DPoP-bound access tokens. The key never
  goes to a wallet route. By default nautilus asks for a token for the consumer's address.
  `prepare()` fails before a node session opens when the key has no wallet for the consumer,
  cannot present, or has no credentials. A key may present to any verifier that signs its
  requests.
- `AccessKeyTokenSource` keeps the key in a private field, and printing it shows the key id
  only. It checks the key's form and checksum offline (`parseAccessKey`). It makes one
  non-extractable P-256 DPoP key per instance, or uses a `DpopSigner`. It accepts `https://`
  only and sends requests with `redirect: 'error'`. It caches a token until 30 s before expiry,
  shares one renewal between callers and never retries `invalid_client` or `key_*`. It has `check()`,
  `revoke()` for the token and `revokeKey()` for the key. A deployed server can mount the key as
  a file. nautilus reads the file again after the gateway refuses the key, so a rotation needs
  no restart. nautilus sends an optional `actor` as `X-Access-Key-Actor`, for the audit log.
- `WalletApi2VcSigner.withAccessKey()` and `fromEnv()` sign DDOs with the key's wallet key, with
  a separate `sign_ddo` token. The signing key id and DID come from `GET auth/account`.
  `DdoSigner.prepareDocument` lets a signer shape the DDO before nautilus validates and signs it.
- `CredentialPresentationReason` gains `'access-key'` and `'out-of-scope'`. An exhaustive
  `switch` over the reason needs two more cases. With an access key, every error sets
  `details.code` and `details.hint`, which names who fixes it. New codes cover signer, network
  and gateway failures (`signer_failed`, `network_error`, `timeout`, `gateway_unreachable`). A
  proxy's 429 without a coded body is `rate_limited`.
- `WaltIdWalletError` gains `code`, `hint` and `retryAfter`. `WalletApi2HttpClient` accepts a
  `WalletApi2TokenSource` (`staticTokenSource()` for a fixed token), retries once after a 401
  that a new token can fix, and validates `timeoutMs`.
- Logs mask access keys (`pxk_…`), access tokens (`pxt_…`), DPoP credentials and DPoP proofs
  at every `NAUTILUS_DEBUG` level.
- The legacy walt.id v1 client signs only a login nonce and refuses anything else with
  `message_unexpected`. The remote MCP gateway (`pontusx-nautilus-mcp`) logs in to legacy
  walt.id, so it must stay on `2.0.0-beta.3` until it moves to wallet-api2 with an access key.
- The address sign-in of the unreleased #242 is gone. Access keys replace it.

See the guide "Use an access key in scripts, CI and MCP".
