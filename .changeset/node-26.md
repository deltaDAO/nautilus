---
'@deltadao/nautilus': patch
---

Tested on Node.js 22, 24 and 26. CI now runs the unit tests on each of them and uses
Node.js 26 (the current LTS) for everything else. `engines.node` stays `>=22`, and the
package's Node.js types now come from `@types/node` 22, so the code cannot use an API
newer than the supported floor.
