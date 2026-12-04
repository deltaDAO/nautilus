<br />

<p align="center">
  <a href="https://nautilus.delta-dao.com">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="https://github.com/deltaDAO/nautilus/raw/main/docs/public/logo-dark.svg">
        <img alt="nautilus logo" src="https://github.com/deltaDAO/nautilus/raw/main/docs/public/logo-light.svg" width="auto" height="60">
      </picture>
</a>
</p>

<p align="center">
   The Data Economy TypeScript Toolkit
<p>

<p align="center">
  <a href="https://www.npmjs.com/package/deltadao/nautilus">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/npm/v/@deltadao/nautilus?colorA=21262d&colorB=21262d&style=for-the-badge">
      <img src="https://img.shields.io/npm/v/@deltadao/nautilus?colorA=f6f8fa&colorB=f6f8fa&style=for-the-badge" alt="Version">
    </picture>
  </a>
  <a href="https://github.com/deltaDAO/nautilus/blob/main/LICENSE">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/npm/l/@deltadao/nautilus?colorA=21262d&colorB=21262d&style=for-the-badge">
      <img src="https://img.shields.io/npm/l/@deltadao/nautilus?colorA=f6f8fa&colorB=f6f8fa&style=for-the-badge" alt="Apache-2.0 License">
    </picture>
  </a>
  <a href="https://www.npmjs.com/package/deltadao/nautilus">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/github/actions/workflow/status/deltaDAO/nautilus/changeset.yml?colorA=21262d&colorB=21262d&style=for-the-badge">
      <img src="https://img.shields.io/github/actions/workflow/status/deltaDAO/nautilus/changeset.yml?colorA=f6f8fa&colorB=f6f8fa&style=for-the-badge" alt="GitHub Actions Workflow Status">
    </picture>
  </a>
</p>


A TypeScript library enabling you to explore the Data Economy. It is built on top of [ocean.js](https://github.com/oceanprotocol/ocean.js) and offers feature complete, automated interactions with any [Ocean Protocol](https://oceanprotocol.com) ecosystem.

> **Beta** — nautilus 2.0.0 is a pre-release. The API can still change between betas and you should expect bugs. Install it with `npm install @deltadao/nautilus@beta`, and please report anything you hit at [github.com/deltaDAO/nautilus/issues](https://github.com/deltaDAO/nautilus/issues).

## Overview

nautilus addresses many common pain points faced by developers interacting with the data economy by offering a range of features enhancing productivity and efficiency.
You will find a quick introduction on this page to get you setup with the **Data Economy TypeScript Toolkit**.

Looking for dedicated feature documentations? Follow the links below:
- [Download](https://nautilus.delta-dao.com/docs/guides/download)
- [Compute to Data](https://nautilus.delta-dao.com/docs/guides/compute)
- [Publishing](https://nautilus.delta-dao.com/docs/guides/publish)
- [Editing](https://nautilus.delta-dao.com/docs/guides/edit)
- [Credential-gated assets](https://nautilus.delta-dao.com/docs/guides/identity)

Prefer running code to reading it? Every flow above is a command in [`examples/`](https://github.com/deltaDAO/nautilus/tree/main/examples) — see [Examples](#examples) below.

## What's new in 2.0.0

nautilus v1 targeted `@oceanprotocol/lib` 3.4.6, ethers v5, Aquarius, Provider and DDO v4.1.0 — none of which a current Ocean deployment runs. v2 targets `@oceanprotocol/lib` 10.x, ethers v6, ocean-node and DDO v5, and supports credential-gated assets on nodes with the native SSI module (pontusx-node: walt.id verifier-api2, OpenID4VP and DCQL) through walt.id's wallet-api2.

The builder pattern is unchanged as the primary API: `AssetBuilder`, `ServiceBuilder` and `ConsumerParameterBuilder` keep their fluent shape, and every v1 capability still has a method. This is a breaking major because the DDO model, the transport and the signer library all changed underneath.

- **ocean-node replaces Aquarius and Provider.** One `OceanNodeClient` wraps both, and `Config.oceanNodeUri` replaces `metadataCacheUri` and `providerUri`.
- **The subgraph is gone.** Pricing comes from chain reads and the DDO's indexed stats, so `urql`, `graphql` and graphql-codegen are no longer dependencies.
- **DDO v5.** Assets are W3C Verifiable Credentials: everything moved under `credentialSubject`, DIDs use the `did:ope:` prefix, `description` and `displayTitle` are language-tagged, `license` is structured, and `providedBy` is required.
- **DDOs are signed, encrypted and stored off chain.** The remote store (IPFS via `IpfsRemoteStore`, or S3 via `S3RemoteStore`) holds a node-encrypted envelope, and only a node-encrypted `{remote}` pointer is written on chain. There is no plaintext mode.
- **Credential-gated access.** On nodes with the native SSI module, nautilus opens an SSI session per service (`ssiInitiate` / `ssiStatus`) and presents through wallet-api2. It runs headless by default and takes optional selection callbacks. Scripts and CI jobs sign in to the wallet with an access key. Publishers write `SSIpolicyV2` entries with `addSsiPolicyV2()` and check rego with `validateRego()`.
- **Compute is C2D v2.** Explicit resource requests, escrow payment, free compute, streamable logs and results.
- **Local DDO validation** via ddo-js SHACL, before any gas is spent.
- **`strict` TypeScript** is enabled, and ethers v6 is required.

**Compatibility.** From 2.0.0-beta.4, nautilus supports nodes with the native SSI module, such as pontusx-node. Nodes with a policy server, such as [OceanProtocolEnterprise ocean-node](https://github.com/OceanProtocolEnterprise/ocean-node), need `2.0.0-beta.3`. See [Upgrading to 2.0.0-beta.4](https://nautilus.delta-dao.com/docs/migration#upgrading-to-200-beta4). For access to the deltaDAO test environment, or to have your own ocean-node run as a service, contact deltaDAO at [delta-dao.com/contact](https://delta-dao.com/contact) or [contact@delta-dao.com](mailto:contact@delta-dao.com).

Because this is a beta, the surface above can still move. [MIGRATION.md](https://github.com/deltaDAO/nautilus/blob/main/MIGRATION.md) has the call-by-call mapping from v1, and the [changelog](https://github.com/deltaDAO/nautilus/blob/main/src/CHANGELOG.md) tracks what lands in each beta.

## Quick Start

### 1. Set up your Signer

nautilus uses the ethers.js `Signer`. Note that v2 requires **ethers v6**, where
`JsonRpcProvider` is a top-level export and the `providers` namespace no longer exists.

```ts twoslash
import { JsonRpcProvider, Wallet } from 'ethers'

const provider = new JsonRpcProvider('https://rpc.dev.pontus-x.eu')
const signer = new Wallet('0x...', provider)
```

### 2. Set up the nautilus instance

One **ocean-node** now serves metadata, provider services and the indexer, so a single
`oceanNodeUri` replaces v1's `metadataCacheUri` and `providerUri`.

```ts twoslash
import { JsonRpcProvider, Wallet } from 'ethers'
import { Nautilus } from '@deltadao/nautilus'

const provider = new JsonRpcProvider('https://rpc.dev.pontus-x.eu')
const signer = new Wallet('0x...', provider)

const nautilus = await Nautilus.create(signer, {
  config: { oceanNodeUri: 'https://node.example.org' }
})
```

ocean.js's `ConfigHelper` ships contract addresses for a set of chains, including Pontus-X
devnet (32456) and OP Sepolia (11155420). On a chain it does not know, pass the contract
addresses in `config` as well. `fixedRateExchangeAddress` defaults to the chain's
`FixedPriceEnterprise` where Ocean's address data lists one, else to its `FixedPrice`.

### 3. Download an asset

```ts twoslash
import { JsonRpcProvider, Wallet } from 'ethers'
import { Nautilus } from '@deltadao/nautilus'

const provider = new JsonRpcProvider('https://rpc.dev.pontus-x.eu')
const signer = new Wallet('0x...', provider)
const nautilus = await Nautilus.create(signer, {
  config: { oceanNodeUri: 'https://node.example.org' }
})
// ---cut---
const { url } = await nautilus.access({ assetDid: 'did:ope:12345' })
const data = await fetch(url)
```

nautilus orders the service if you do not already hold a valid order, and reuses the
existing one if you do. The node sets the order's provider fee, so a non-zero one is paid
only within a ceiling you set (`maxProviderFee`, per call or in `Nautilus.create`). Paid
compute likewise needs `maxEscrowPayment`. It funds only the chain's `EnterpriseEscrow`
contract or, on some chains, the Escrow v1 contract older ocean-nodes quote. With
`config.escrow` set, it funds only that contract. Without these ceilings nautilus throws
before anything is spent.

### 4. Publish an asset

nautilus signs the DDO as a verifiable credential, has the node encrypt it and stores it off
chain, writing only an encrypted `{ remote }` pointer on chain — so publishing needs a
**remote store**. Use IPFS: a Kubo node, or a pinning service such as Pinata
(`https://api.pinata.cloud/pinning/pinFileToIPFS` with `headers: { Authorization: 'Bearer <JWT>' }`):

```ts twoslash
import { JsonRpcProvider, Wallet } from 'ethers'
import {
  AssetBuilder,
  FileTypes,
  IpfsRemoteStore,
  Nautilus,
  ServiceBuilder,
  ServiceTypes
} from '@deltadao/nautilus'

const provider = new JsonRpcProvider('https://rpc.dev.pontus-x.eu')
const signer = new Wallet('0x...', provider)
const config = { oceanNodeUri: 'https://node.example.org' }

const nautilus = await Nautilus.create(signer, {
  config,
  remoteStore: new IpfsRemoteStore({
    uploadUrl: 'http://127.0.0.1:5001/api/v0/add',
    probe: 'upload' // test the store before anything is minted
  })
})

const service = new ServiceBuilder<ServiceTypes.ACCESS, FileTypes.URL>({
  serviceType: ServiceTypes.ACCESS
})
  .setServiceEndpoint('https://node.example.org')
  .setName('Access Service')
  .setTimeout(86400)
  .addFile({ type: 'url', url: 'https://data.example/set.csv', method: 'GET' })
  .setPricing({ type: 'free' })
  .build()

const asset = new AssetBuilder()
  .setType('dataset')
  .setName('My Dataset')
  .setDescription('What it contains')
  .setAuthor('Me')
  .setProvidedBy('My Organisation') // required by DDO v5
  .setLicense('https://example.org/terms')
  .addService(service)
  .build()

const { ddo } = await nautilus.publish(asset, { waitForIndexer: true })
```

The DDO is validated locally and the store is probed before anything is written, so a
missing field or a bad store key costs no gas. If the node cannot index the asset,
`waitForIndexer` throws an `IndexingError` with the node's message; the asset is on chain by
then, and the error carries the full result as `error.published`.

`oceanNodeUri` and the store endpoints must be `https://`, except on `localhost`,
`127.0.0.0/8`, `::1` and `*.localhost` (like the local Kubo node above); pass
`allowInsecureTransport: true` to accept plain `http://` elsewhere.

To keep DDOs in an S3 bucket (AWS S3, Exoscale SOS, MinIO) instead, use `S3RemoteStore`.
ocean-node 4.2 cannot read DDOs from its own bucket storage, so `NodePersistentRemoteStore`
is rejected as the DDO store. See [remote stores](https://nautilus.delta-dao.com/docs/guides/remote-stores).

### 5. Credential-gated assets

nautilus opens the session itself, before anything is ordered, so an asset gated by addresses
needs no setup. If an asset requires a verifiable credential, configure a credential provider
once to answer the presentation request from your wallet. Nothing changes at the call site.
On a node with the native SSI module (`SSIpolicyV2` assets, OpenID4VP), use
`WalletApi2CredentialProvider` (walt.id wallet-api2):

```ts twoslash
import { JsonRpcProvider, Wallet } from 'ethers'
import { Nautilus, WalletApi2CredentialProvider } from '@deltadao/nautilus'

const provider = new JsonRpcProvider('https://rpc.dev.pontus-x.eu')
const signer = new Wallet('0x...', provider)
const config = { oceanNodeUri: 'https://node.example.org' }
declare function hankoSessionToken(): Promise<string>

const nautilus = await Nautilus.create(signer, {
  config,
  // presents from the organisation wallet of the signer's address
  credentials: new WalletApi2CredentialProvider({
    walletApi: 'https://wallet-api.example.org',
    token: hankoSessionToken
  })
})

const { url } = await nautilus.access({ assetDid: 'did:ope:12345' })
```

A script, CI job or MCP server without a browser session uses an access key an admin of the
organisation issued in the wallet UI (`PONTUSX_ACCESS_KEY` and `PONTUSX_WALLET_URL`):

```ts twoslash
import { JsonRpcProvider, Wallet } from 'ethers'
import { Nautilus, WalletApi2CredentialProvider } from '@deltadao/nautilus'

const provider = new JsonRpcProvider('https://rpc.dev.pontus-x.eu')
const config = { oceanNodeUri: 'https://node.example.org' }

const signer = new Wallet(process.env.PRIVATE_KEY as string, provider)
const credentials = WalletApi2CredentialProvider.fromEnv()

try {
  const nautilus = await Nautilus.create(signer, { config, credentials })
  const { url } = await nautilus.access({ assetDid: 'did:ope:12345' })
} finally {
  await credentials.tokenSource.revoke()
}
```

See [use an access key in scripts, CI and MCP](https://nautilus.delta-dao.com/docs/guides/access-keys).

Nodes with a policy server (OceanProtocolEnterprise ocean-node) need `2.0.0-beta.3`. See
[Upgrading to 2.0.0-beta.4](https://nautilus.delta-dao.com/docs/migration#upgrading-to-200-beta4).
With that version, configure `WaltIdCredentialProvider` (walt.id wallet-api) for such a node:

```ts twoslash
import { JsonRpcProvider, Wallet } from 'ethers'
import { Nautilus, WaltIdCredentialProvider } from '@deltadao/nautilus'

const provider = new JsonRpcProvider('https://rpc.dev.pontus-x.eu')
const signer = new Wallet('0x...', provider)
const config = { oceanNodeUri: 'https://node.example.org' }

const bootstrap = await Nautilus.create(signer, { config })
const nautilus = await Nautilus.create(signer, {
  config,
  credentials: new WaltIdCredentialProvider(bootstrap.getNodeClient(), {
    walletApi: 'https://wallet.example.org'
  })
})

const { url } = await nautilus.access({ assetDid: 'did:ope:12345' })
```

See [credential-gated assets](https://nautilus.delta-dao.com/docs/guides/identity) for the full flow,
publishing `SSIpolicyV2` assets and Compute-to-Data on them.

## Examples

Everything above, wired up and runnable, lives in [`examples/`](https://github.com/deltaDAO/nautilus/tree/main/examples) in this repository: a small CLI covering publishing, editing, downloading, Compute-to-Data and credential-gated access.

```sh
git clone https://github.com/deltaDAO/nautilus.git
cd nautilus
npm install && npm run build

cd examples
npm install
cp example.env .env
```

Set `NETWORK` and `PRIVATE_KEY` in `.env` — and, to publish or edit, a DDO store with `DDO_STORE` (`ipfs` or `s3`), since ocean-node 4.2 cannot read DDOs from its own storage — then check that your ocean-node is reachable and your store works before anything else:

```sh
npm start -- check:node
npm start -- store:check
```

Every example is a named command, and `help` lists all of them:

```sh
npm start -- help
npm start -- publish:access-dataset
npm start -- access:download did:ope:...
```

The commands are grouped by prefix: `check:`, `store:`, `publish:`, `asset:`, `edit:`, `access:`, `compute:` and `ssi:` for the credential-gated flows. `npm start -- <command> --help` prints what one command needs.

### Local build or published package

The examples ship pointing at the nautilus in the same checkout, so they exercise your working copy by default. Three scripts switch between that and the released package:

```sh
npm run nautilus:which   # report which is active
npm run use:local        # build ../src and link it   (the default)
npm run use:npm          # switch to the published package
```

`npm run use:npm -- --spec <version>` pins a specific version or dist-tag. The examples use APIs that `2.0.0-beta.0` does not have (`S3RemoteStore`, `completePublish`, `getIndexingState`), so pin a release that does, or stay on the local build. Switching rewrites `package.json` and `package-lock.json`, so run `use:local` again before committing.

Full details, including the environment variables and the credential-gated setup, are in the [examples README](https://github.com/deltaDAO/nautilus/blob/main/examples/README.md) and on the [Examples](https://nautilus.delta-dao.com/docs/examples) docs page.

## Troubleshooting

Errors, warnings and log events are redacted: no RPC token, session id, signature or JWT. When
that hides why something failed, rerun with the sensitive debug channel on:

```sh
NAUTILUS_DEBUG=sensitive node app.js 2> debug.log
```

It prints the raw node, wallet, verifier and RPC answers (e.g. which SSI policy rejected a
presentation) as lines starting with `[nautilus:debug:`. `NAUTILUS_DEBUG=secrets` adds
credentials such as the RPC URL's token. The output is for you only: never use it in
production, and scan it for secrets before sharing any of it. See the
[debugging guide](https://nautilus.delta-dao.com/docs/guides/debugging).

## Next Steps

Find dedicated feature documentation by following one of the links below:
- [Download](https://nautilus.delta-dao.com/docs/guides/download)
- [Compute to Data](https://nautilus.delta-dao.com/docs/guides/compute)
- [Publishing](https://nautilus.delta-dao.com/docs/guides/publish)
- [Editing](https://nautilus.delta-dao.com/docs/guides/edit)
- [Credential-gated assets](https://nautilus.delta-dao.com/docs/guides/identity)

And if you would rather run code than read it, start with the [examples](#examples).

## License

```
Copyright ((C)) 2026 deltaDAO AG

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

   http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```
