# deployments/ — frozen interface

One file per chain: `{chainId}.json`. This is the only handoff between the
protocol and applications; the app curates markets exclusively
from these files (the factory itself is permissionless and unvetted).

Schema:

```json
{
  "chainId": 4663,
  "quote": "0x..",
  "factory": "0x..",
  "plmToken": "0x..",
  "feeTreasury": "0x..",
  "markets": [
    {
      "underlyingSymbol": "NVDA",
      "underlying": "0x..",
      "feed": "0x..",
      "call": "0x..",
      "put": "0x..",
      "maxCollateral": "25000000000000000000 underlying / 5000000000 quote"
    }
  ]
}
```

`plmToken` and `feeTreasury` (extended schema, docs/INTERFACES.md) are the
fee-system contracts shared by every market the factory deploys. On mainnet
both are fixed at deployment; on testnet/local they may be
TESTNET-ONLY mocks (see script/deploy-market.ts banners).

Written by deploy scripts only — never by hand.
