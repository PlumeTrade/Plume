# Plume — Public Testnet Verification Record

Chain: **Robinhood Chain Testnet** (chain ID 46630) · Explorer: [explorer.testnet.chain.robinhood.com](https://explorer.testnet.chain.robinhood.com)
Executed: **2026-07-08 → 2026-07-09 (UTC)** · Every transaction below is live on-chain and independently verifiable.

Every balance transition in these flows was asserted to exact wei values by the
end-to-end harness in [`script/e2e-cycle.ts`](../script/e2e-cycle.ts) — a single
mismatch fails the run. All protocol contracts are source-verified on Blockscout.

## Actors

| Role | Address |
|---|---|
| Writer / deployer | [`0x4C38bBE843B715bD80AAc1386DAe7C4c12d34d1E`](https://explorer.testnet.chain.robinhood.com/address/0x4C38bBE843B715bD80AAc1386DAe7C4c12d34d1E) |
| Buyer | [`0xe23D07E5bE486DB4D4a42649Fc33CA37d608679b`](https://explorer.testnet.chain.robinhood.com/address/0xe23D07E5bE486DB4D4a42649Fc33CA37d608679b) |
| Secondary holder | [`0xA5B416B8341EaE5931F4Ae4B02da881c102789f6`](https://explorer.testnet.chain.robinhood.com/address/0xA5B416B8341EaE5931F4Ae4B02da881c102789f6) |
| Settlement keeper / fee operator | [`0xF8360F1C9C148B04eB5dCdf2981602C3DFA25503`](https://explorer.testnet.chain.robinhood.com/address/0xF8360F1C9C148B04eB5dCdf2981602C3DFA25503) |

The underlying **TSLA and AMD are the live Robinhood testnet stock tokens**
(faucet-issued, full Stock interface including the corporate-action registry).
The price feed and quote stablecoin are protocol-deployed stand-ins, because
the testnet publishes no Chainlink feeds and no canonical USDG. The identical lifecycle also passed 104/104
assertions against a fork of Robinhood **mainnet** using the production
NVDA/USD Chainlink feed and production USDG.

## Deployment — protocol v1 (pre-fee)

| Time (UTC) | Actor | Action | Transaction |
|---|---|---|---|
| 2026-07-08 23:13:43 | Deployer/Writer | **Deploy MockFeed** — Chainlink-interface price feed with full round history (testnet has no published Chainlink feeds) | [`0xb8ae3b0f…`](https://explorer.testnet.chain.robinhood.com/tx/0xb8ae3b0f15120ea1e875fe007b6ee6732e82579fffdc6b7d765dfba2186f2f49) |
| 2026-07-08 23:14:20 | Deployer/Writer | **Deploy PlumeCallDeployer** — market creation code, kept out of the factory for EIP-170 compliance | [`0xae5c2cca…`](https://explorer.testnet.chain.robinhood.com/tx/0xae5c2ccac12f8a82377cb2d7b5248d5c45e711c7e4dd465d069eafc7d4961536) |
| 2026-07-08 23:14:22 | Deployer/Writer | **Deploy PlumePutDeployer** — put-side counterpart | [`0x5baa90d0…`](https://explorer.testnet.chain.robinhood.com/tx/0x5baa90d0ae6a1194fe850381ad17ff443753409584763153b9edef9cfd064008) |
| 2026-07-08 23:14:23 | Deployer/Writer | **Deploy PlumeFactory** — permissionless market factory | [`0x9de0aad9…`](https://explorer.testnet.chain.robinhood.com/tx/0x9de0aad9ade574c927affa2f3872a11dda63d194a42c22edba0fea74e27e5e45) |
| 2026-07-08 23:14:25 | Deployer/Writer | **deployMarket(TSLA)** — factory deploys the TSLA call + put pair against the real faucet TSLA token | [`0x9cd02f40…`](https://explorer.testnet.chain.robinhood.com/tx/0x9cd02f40fa8b6395a7d0bc4908cd554973c78fef9c888635b33084a166c1f203) |

## Covered-call lifecycle — real TSLA collateral

| Time (UTC) | Actor | Action | Transaction |
|---|---|---|---|
| 2026-07-08 23:17:34 | Deployer/Writer | **approve** — writer authorizes TSLA collateral | [`0x33f77241…`](https://explorer.testnet.chain.robinhood.com/tx/0x33f772410292455136e2e1773bec285af20fbe9fa9ea21fe8c8f891cae02e84e) |
| 2026-07-08 23:17:36 | Deployer/Writer | **writeAndList** — writer locks 3 TSLA, lists 3 calls (strike ~5% above spot) | [`0xac2bcd84…`](https://explorer.testnet.chain.robinhood.com/tx/0xac2bcd84434e37566b852eeeb7a508051d59b7a0ef35f951ddc4100afe8ea57f) |
| 2026-07-08 23:17:41 | Buyer | **buy** — buyer pays the premium (writer receives it directly); series ERC-20 tokens mint to buyer | [`0x53778357…`](https://explorer.testnet.chain.robinhood.com/tx/0x537783579568c0acb3c80053c5a109a09d42b4f6c2d478cb654b4342bf78c0da) |
| 2026-07-08 23:17:44 | Buyer | **ERC-20 transfer** — buyer sends option tokens to a third wallet — positions are plain tokens | [`0x2d6f94fd…`](https://explorer.testnet.chain.robinhood.com/tx/0x2d6f94fdf8ccc005262d0db1fb9c870b1d75343d83f0644bc2958fb26528d9e8) |
| 2026-07-08 23:17:51 | Deployer/Writer | **buyToClose** — writer burns repurchased options against their own position; collateral released instantly | [`0x5e8c19a1…`](https://explorer.testnet.chain.robinhood.com/tx/0x5e8c19a1f696a0a1958e42d94429271a84c7834616bd6cf77d81719915c665b4) |
| 2026-07-08 23:17:54 | Deployer/Writer | **cancelOffer** — unsold offer cancelled, collateral returned | [`0x293edd63…`](https://explorer.testnet.chain.robinhood.com/tx/0x293edd63bf85650976ba65b4a86665640b61290564ef27f2443a00c99f965a75) |
| 2026-07-08 23:29:39 | Buyer | **settle(round hint)** — series settles at the earliest oracle round at/after expiry — deterministic, caller-verified | [`0x8332350c…`](https://explorer.testnet.chain.robinhood.com/tx/0x8332350c11086b447545b72266b016899921e816ba599b4d93b153b2b3f4addb) |
| 2026-07-08 23:29:43 | Buyer | **redeem** — holder burns tokens, collects intrinsic payout in TSLA | [`0xac9c5a71…`](https://explorer.testnet.chain.robinhood.com/tx/0xac9c5a719a550bb574c3e3fe9148811b08f01d6e3a36b657b40af86cc4d3f8a5) |
| 2026-07-08 23:29:46 | Deployer/Writer | **reclaim** — writer recovers remaining collateral; vault empties to 1 wei of rounding dust | [`0x492f7478…`](https://explorer.testnet.chain.robinhood.com/tx/0x492f7478db4d3aabdd63d9184d60dcddd34b910471cd01b4ddced8c431744fed) |

## Cash-secured put lifecycle — quote collateral

| Time (UTC) | Actor | Action | Transaction |
|---|---|---|---|
| 2026-07-08 23:29:51 | Deployer/Writer | **writeAndList** — writer locks full strike value in quote currency | [`0xeddbf80c…`](https://explorer.testnet.chain.robinhood.com/tx/0xeddbf80cd6bc4c21532651017a4726ab257b7fb82d675ef99a103ac9c0bbe587) |
| 2026-07-08 23:29:56 | Buyer | **buy** — premium paid, put series tokens mint | [`0x6bad361d…`](https://explorer.testnet.chain.robinhood.com/tx/0x6bad361db7da4d5f207dfb83cee51f95c609d99dd377fe21915374951c17084d) |
| 2026-07-08 23:29:58 | Buyer | **ERC-20 transfer** — secondary transfer of put tokens | [`0x32da2142…`](https://explorer.testnet.chain.robinhood.com/tx/0x32da2142975c40763d868149032ccbe01cb41f571c1616ffaa8a38c37aab1dc9) |
| 2026-07-08 23:30:06 | Deployer/Writer | **buyToClose** — partial close, quote collateral released | [`0x5b2a3981…`](https://explorer.testnet.chain.robinhood.com/tx/0x5b2a398174904531b1a68bf309671488f6792bbf68dd63471455e329ab8393f1) |
| 2026-07-08 23:40:54 | Buyer | **settle(round hint)** — round-bound expiry settlement | [`0xeddc14bb…`](https://explorer.testnet.chain.robinhood.com/tx/0xeddc14bbbf3a912fb84524052aa6fc7588da580dd81374bbfd8ba5d6af5e1465) |
| 2026-07-08 23:40:58 | Buyer | **redeem** — holder collects payout in quote currency | [`0x3b94aa4d…`](https://explorer.testnet.chain.robinhood.com/tx/0x3b94aa4d94281c667de18d92d51d52dd7b8ee4ec99cf08bc63d0e02c10156114) |
| 2026-07-08 23:41:01 | Deployer/Writer | **reclaim** — writer recovers the remainder | [`0x24633863…`](https://explorer.testnet.chain.robinhood.com/tx/0x24633863e4955e4c0b747be80edba86442778a6066e9f2e5d504e3d5f4c283f6) |

## Autonomous keeper settlement

| Time (UTC) | Actor | Action | Transaction |
|---|---|---|---|
| 2026-07-08 23:42:02 | Deployer/Writer | **writeAndList** — a fresh series written with a 4-minute expiry | [`0x8108fe89…`](https://explorer.testnet.chain.robinhood.com/tx/0x8108fe894f165f9b382ecfb7e2a44a262dbf5a520d39a80084d6c745f46aabe7) |
| 2026-07-08 23:42:05 | Buyer | **buy** — 0.5 calls sold, in the money | [`0xfd42087a…`](https://explorer.testnet.chain.robinhood.com/tx/0xfd42087a412a414dfe2cdb9bcd066cddc408ee644ae7952217ec888bd0f49655) |
| 2026-07-08 23:46:40 | Keeper / feeSetter (testnet) | **settle — sent by the KEEPER** — the settlement bot independently discovered the expired series, computed the correct oracle-round hint off-chain, and settled it with no human input | [`0xb4ab2daf…`](https://explorer.testnet.chain.robinhood.com/tx/0xb4ab2daf94792ca99d1b57d9e5686a0b851f3d86130f98819f447f337688fe14) |
| 2026-07-08 23:47:55 | Buyer | **redeem** — holder collects (431−410)/431 = 0.04872 TSLA per option — exact | [`0x4c271805…`](https://explorer.testnet.chain.robinhood.com/tx/0x4c27180511df3225c4f238332fa8231994a0718bee3f677828f66cf636e4532f) |
| 2026-07-08 23:47:58 | Deployer/Writer | **reclaim** — writer exits | [`0x6c7da230…`](https://explorer.testnet.chain.robinhood.com/tx/0x6c7da23034239716018fecb7f3701c5086f9c59c36b8292dcd83da3b1ee8d395) |

## Fee-enabled markets — full lifecycle with 1% / 3% fee splits (AMD)

| Time (UTC) | Actor | Action | Transaction |
|---|---|---|---|
| 2026-07-09 02:15:58 | Deployer/Writer | **Deploy PLM (testnet mock)** — fixed 10,000,000 supply | [`0xca2079d1…`](https://explorer.testnet.chain.robinhood.com/tx/0xca2079d1b22ff76726dd4afb39761a857258fed9ae7654d81f2cd210a472bcff) |
| 2026-07-09 02:16:01 | Deployer/Writer | **Deploy FeeTreasury** — immutable revenue wallet; one-way burn bucket | [`0x376594a2…`](https://explorer.testnet.chain.robinhood.com/tx/0x376594a269c4f46d8997abe0021b4ed7157b9cdf14360dec34d2f6a14652bbf9) |
| 2026-07-09 02:19:16 | Deployer/Writer | **Deploy PlumeFactory (fee-enabled)** — launch rates 1% premium / 3% settlement, immutable caps 5% / 10% | [`0x8d2d2ad3…`](https://explorer.testnet.chain.robinhood.com/tx/0x8d2d2ad3548fab1b71ee579a41fd55d278f06e531da03b3f5b551d3ca65b76c2) |
| 2026-07-09 02:19:18 | Deployer/Writer | **deployMarket(TSLA)** — fee-enabled TSLA pair | [`0xa14103b3…`](https://explorer.testnet.chain.robinhood.com/tx/0xa14103b396a8fd1d3346b16be3f8b8db937a23c3731cbcb47ef8aa370d95fe51) |
| 2026-07-09 02:22:05 | Deployer/Writer | **deployMarket(AMD)** — fee-enabled AMD pair against the real faucet AMD token | [`0x62bf91c8…`](https://explorer.testnet.chain.robinhood.com/tx/0x62bf91c81a82cbd2a028b25bc25c5957580fbda3fd9d362f4bfe1d026aae9dbe) |
| 2026-07-09 02:22:27 | Deployer/Writer | **writeAndList** — 5 AMD locked as call collateral | [`0x33c3c601…`](https://explorer.testnet.chain.robinhood.com/tx/0x33c3c6016b00e6b6e6b2dc6df649304b19cfb871c0b59d9e815897135c1fa2d9) |
| 2026-07-09 02:22:33 | Buyer | **buy** — buyer pays 9.00 USDG premium → writer receives 8.91 (99%), treasury 0.09 (1%) — split verified on-chain | [`0xd91a4a64…`](https://explorer.testnet.chain.robinhood.com/tx/0xd91a4a645b681375d7c76fc9f1b9179897e50d19d1d66ed5a3315868e39bfe7e) |
| 2026-07-09 02:22:40 | Buyer | **ERC-20 transfer** — option tokens to the third wallet | [`0x9276eece…`](https://explorer.testnet.chain.robinhood.com/tx/0x9276eece0141982cb1f3bdbbdb7d1c2f1677bf267713036ace64009c181fcc73) |
| 2026-07-09 02:22:43 | Wallet-3 (secondary holder / feed ops) | **exercise (early, third wallet)** — American exercise at the live oracle price; holder receives 97% of intrinsic value, treasury 3%; writers assigned pro-rata | [`0x36e13668…`](https://explorer.testnet.chain.robinhood.com/tx/0x36e13668364cdfd3656e1bd8be1038dfa7ca74fdfe6878c16edbe525fe05c669) |
| 2026-07-09 02:22:47 | Deployer/Writer | **buyToClose** — bounded by the writer's unassigned outstanding — over-close attempts revert | [`0xc5a950ee…`](https://explorer.testnet.chain.robinhood.com/tx/0xc5a950eed7025d70c0a61168f404965642ea9519450145da506d51e549850def) |
| 2026-07-09 02:28:00 | Buyer | **settle(round hint)** — payout fixed at 0.05 AMD per option | [`0xc4d9ba90…`](https://explorer.testnet.chain.robinhood.com/tx/0xc4d9ba90ad79a17ad2f07712ec9f22ae02f3a166b86282a46b08b6717a5af767) |
| 2026-07-09 02:28:06 | Buyer | **redeem** — holder receives 0.0485 AMD (97%); treasury 0.0015 (3%) | [`0xd9cc6bb0…`](https://explorer.testnet.chain.robinhood.com/tx/0xd9cc6bb09ab2111a6e02ae0b70e02588ae6e0acf1287af10de2d8b7c4d3ce225) |
| 2026-07-09 02:28:08 | Deployer/Writer | **reclaim** — writer reclaims 2.85 AMD — byte-identical to the no-fee computation (fee neutrality) | [`0xf4e44332…`](https://explorer.testnet.chain.robinhood.com/tx/0xf4e443327392907763861f93e7076441efcf04c1b51337dd2d7925bf41cc1a13) |
| 2026-07-09 02:28:14 | Deployer/Writer | **writeAndList (put)** — the same lifecycle then executed on the AMD put | [`0x20b29272…`](https://explorer.testnet.chain.robinhood.com/tx/0x20b29272b491fd507486700274eb01b23fbbb10839fd6273d44fdb8fd7074a55) |
| 2026-07-09 02:28:28 | Wallet-3 (secondary holder / feed ops) | **exercise (put)** — holder receives 20.9035 USDG (97% of 21.55 intrinsic) | [`0x104dc22a…`](https://explorer.testnet.chain.robinhood.com/tx/0x104dc22a8855b4cfa4fe4f84a2e62966aebc35b7d0364e007036ee92fb742365) |
| 2026-07-09 02:33:46 | Buyer | **settle (put)** — payout 21.55 USDG per option | [`0x59d69d1c…`](https://explorer.testnet.chain.robinhood.com/tx/0x59d69d1cbde32b6b891643a2a76061a8d0276bde4d75e89f433c867aac4f3f5d) |
| 2026-07-09 02:33:54 | Deployer/Writer | **reclaim (put)** — writer exits with pre-fee math intact | [`0xfc6d3b44…`](https://explorer.testnet.chain.robinhood.com/tx/0xfc6d3b44dc8beabe4904a2398d8023965db439d341937d4912c5889af463c245) |

## Treasury cycle — distribute and buyback-and-burn

| Time (UTC) | Actor | Action | Transaction |
|---|---|---|---|
| 2026-07-09 02:34:35 | Deployer/Writer | **Deploy MockRouter** — DEX stand-in funded with PLM inventory | [`0x24c75951…`](https://explorer.testnet.chain.robinhood.com/tx/0x24c75951256c61e08f8c3001c672d02928623437cfce295a5e47c01f19b2181d) |
| 2026-07-09 02:35:06 | Keeper / feeSetter (testnet) | **distribute (USDG)** — 2.1795 USDG of collected fees split exactly 50/50: 1.08975 to the revenue wallet, 1.08975 into the one-way burn bucket | [`0xf3d834b3…`](https://explorer.testnet.chain.robinhood.com/tx/0xf3d834b3e192ca41b1eb5cc85528988eb83c6ae08fad6aa4443614fecf1fb520) |
| 2026-07-09 02:35:12 | Keeper / feeSetter (testnet) | **distribute (AMD)** — 0.0045 AMD of call-side fees split 50/50 | [`0xe581559d…`](https://explorer.testnet.chain.robinhood.com/tx/0xe581559dec42354e75fd2ce18d864bcac7a8862a12789687cb8588f6c74e8411) |
| 2026-07-09 02:35:19 | Keeper / feeSetter (testnet) | **buybackAndBurn** — 1.00 USDG from the burn bucket swapped for PLM and burned: total supply 10,000,000 → 9,999,999 — exactly 1 PLM destroyed, verifiable on-chain | [`0xb3b1798a…`](https://explorer.testnet.chain.robinhood.com/tx/0xb3b1798a2ef4a20d6cd803053a1e5b5d0f4f4ffa26d1915ef94c6400e4548e29) |

## What this demonstrates

1. **Full collateralization end to end** — every option was backed by locked
   collateral before it existed; every vault emptied to ≤1 wei of rounding dust
   after full unwind.
2. **American-style exercise** — a third wallet exercised early at the live
   oracle price, with assignment distributed pro-rata across writers and
   premiums untouched.
3. **Deterministic settlement** — every settlement bound to the earliest
   oracle round at/after expiry, supplied by the caller and verified by the
   contract; the keeper settled one series entirely autonomously.
4. **Positions as ERC-20 tokens** — bought options were transferred between
   wallets like any token and redeemed by the recipient.
5. **Fee integrity** — the 1% premium and 3% settlement splits landed to the
   exact wei, and writer reclaims were byte-identical to the no-fee
   computation.
6. **Treasury discipline** — fees distributed 50/50 between the immutable
   revenue destination and the burn bucket; a buyback burned exactly 1.0 PLM,
   reducing total supply on-chain.

In addition to the transactions above, the actors published ~60 oracle price
rounds to the mock feed during the session (omitted from the tables for
brevity; visible in the wallets' full histories on the explorer).

One superseded deployment attempt exists on-chain
([`0xf3685c1f…`](https://explorer.testnet.chain.robinhood.com/tx/0xf3685c1f7b5ec978dc260f175d5d2da966a77cca89d75f88728901a91dd01cf8),
status *failed*): a nonce race between simulation and broadcast during the
first fee-stack deployment. It was diagnosed, the tooling was hardened with
receipt verification, and the deployment re-executed cleanly — kept here for
completeness.
