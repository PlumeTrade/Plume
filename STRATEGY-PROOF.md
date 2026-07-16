# Plume — three options strategies, executed on-chain

Robinhood Chain **testnet** (chain id 46630) · [explorer](https://explorer.testnet.chain.robinhood.com)
Every option was fully collateralized before it existed. Fees: 1% premium, 3% settlement.
All hashes are live and verifiable.

`EX = https://explorer.testnet.chain.robinhood.com/tx/`

## 1 · Covered Call — NVDA (income)

Hold the stock, sell the upside above a strike, collect premium up front.

- Wrote **5 NVDA $190 calls** → collected **$14.85** premium (5 × $3, net of 1% fee)
- NVDA ran **$182 → $200**; the buyer exercised
- **0.2425 NVDA** delivered out of the writer's locked collateral (0.25 − 3% fee); writer kept the premium and reclaimed the rest — never at risk beyond what was locked

| Step | Tx |
|---|---|
| Write + list | [`0xbc5e…3e60`](https://explorer.testnet.chain.robinhood.com/tx/0xbc5e9626f8335ed970020f7e6fded6ab07824f276c72241a5cd97a31d2333e60) |
| Buy | [`0x6edb…92b3`](https://explorer.testnet.chain.robinhood.com/tx/0x6edbc77d1071b7c2018bf3b1631631cc7fd705da4bce4670a20f226a274192b3) |
| Exercise | [`0x8ed6…0a91`](https://explorer.testnet.chain.robinhood.com/tx/0x8ed646ec4363d83fde773f08ba2e485d6ef31b72cf91aead4e200ec0f9050a91) |
| Reclaim | [`0x621d…4d22b`](https://explorer.testnet.chain.robinhood.com/tx/0x621db0107b1232763a00dc7e6f561a69ebab41f22be4244e6a08438937c4d22b) |

## 2 · Cash-Secured Put — AAPL (income)

Lock stablecoins, get paid to promise to buy lower.

- Wrote **5 AAPL $210 puts** (locked **$1,050 USDG**) → collected **$14.85** premium
- AAPL fell **$219 → $200**; the buyer exercised
- **$48.50 USDG** paid out of locked collateral ($50 − 3% fee); writer kept the premium

| Step | Tx |
|---|---|
| Write + list | [`0x0fe9…8063`](https://explorer.testnet.chain.robinhood.com/tx/0x0fe95130bd327313c49ad75c5507bc866e9e1847e0398a6c20c1920ed17c8063) |
| Buy | [`0x1447…07b2f`](https://explorer.testnet.chain.robinhood.com/tx/0x1447bf67935ad469e2d4a6c44f92f6e34534a95f1af96b5bbee97c4334307b2f) |
| Exercise | [`0xb6f8…ecdd`](https://explorer.testnet.chain.robinhood.com/tx/0xb6f8ad828d31df9a52e62e447b4bb2e1999eebe2a90e5688bc7517ab136becdd) |
| Reclaim | [`0x31a9…9248`](https://explorer.testnet.chain.robinhood.com/tx/0x31a90280716d8a58242a0977157d09131c4746a514c98423d9b395beafe39248) |

## 3 · Long Call — MSFT (directional)

A leveraged bet on a move up; downside fixed at the click; exercise any time.

- Bought **3 MSFT $440 calls** for **$24** (max loss = the premium)
- MSFT ran **$430 → $480**; exercised early at the live oracle price
- Collected **0.2425 MSFT** — small, known downside; open-ended upside

| Step | Tx |
|---|---|
| Write + list | [`0xa7ee…5f3e`](https://explorer.testnet.chain.robinhood.com/tx/0xa7ee90de45b2ed1da74357b5fe15b5ba6d0c8e7c52edcbd95589c2668e825f3e) |
| Buy | [`0xb8f0…71ce`](https://explorer.testnet.chain.robinhood.com/tx/0xb8f00f15c7cad48237ae3d9cde68e5479c26d87ffb0b5c31e2924f0d331271ce) |
| Exercise | [`0x77ff…9d66`](https://explorer.testnet.chain.robinhood.com/tx/0x77ff70a5193da781423b45e6f425ad6ec4bb27c39d0d9448c2b04540abec9d66) |
| Reclaim | [`0xfe12…e8c4`](https://explorer.testnet.chain.robinhood.com/tx/0xfe122ea20a652b8a86e1960ff1bc1fcb73204d126342cd96aa2ac3d5d6bfe8c4) |

---

Every payoff caps below the collateral locked against it at any price, at any moment — which is
why exercise works any day and there is nothing to liquidate. Testnet mock feeds/quote; the same
mechanics run against the production Chainlink feed + USDG on mainnet.
