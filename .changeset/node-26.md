---
'@deltadao/nautilus': patch
---

Tested on Node.js 22, 24 and 26. CI now runs the unit tests on each of them and uses
Node.js 26 (the current LTS) for everything else. `engines.node` stays `>=22`. The source
is type-checked against the Node.js 22 typings, and the Node.js 22 CI job guards runtime
compatibility with the supported floor.

Note for apps that use ethers' `WebSocketProvider`: ethers 6.17.0 (the latest release)
pins `ws` 8.21.0, which is affected by
[GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) (high, fixed in
8.23.0). nautilus does not use WebSockets itself. Until ethers ships a fix, add
`"overrides": { "ws": "^8.23.0" }` to your `package.json`.
