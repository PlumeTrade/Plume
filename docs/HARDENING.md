# HARDENING — adversarial-review register

Every item below comes from the protocol's adversarial review
(`test/Adversarial*.t.sol`) or a deliberate design decision, and is tracked
to an explicit disposition — implemented, mitigated, or risk-accepted in
writing — as part of the phased rollout. None affects the collateral or
conservation invariants.

| # | Item | Status | Notes |
|---|---|---|---|
| H-1 | Series listing lockout via deep-ratio exercise (review F2): one exercise leaving dust outstanding collapses `scale` below SCALE_FLOOR, permanently blocking NEW writes/buys on that (strike, expiry). No fund loss; unwind clean; adjacent strikes unaffected. | OPEN — accept or re-anchor scale | PoC: test_F2_ScaleExhaustedLockout_BricksSeriesForNewWriters |
| H-2 | Feed with future `updatedAt` panics in exercise staleness math (fail-safe revert, trusted-oracle only). | OPEN — accept (fail-safe) or clamp | Review INFO item |
| H-3 | Settlement prev-round waiver edges: first-round-of-phase and invalid-previous-print are accepted by design; a chain of >1 consecutive invalid prints before the first valid post-expiry round would reject the hint until the NEXT valid round. | OPEN — document for keeper ops | Documented in PlumeMarket header |
| H-4 | Worthless fallback still zeroes holders if the feed NEVER produces a post-expiry round (true feed death). Funds are not locked (writers exit), but holder claims die with the feed. | OPEN — disclose | Inherent to the settlement design |
| H-5 | Offer spam / dust offers: nextOfferId unbounded, no listing fee; UI-level curation only. | OPEN — accepted for the initial rollout | |
| H-6 | Keeper single-instance ops: bot is idempotent and two-instance-safe, but there is no redundancy/alerting beyond loud logs. Add monitoring before external users. | OPEN | keeper/settle-bot.ts |
| H-7 | IP-level geofencing (self-attestation only today). | OPEN — application scope | |
| H-8 | 48h feed-staleness verdict must be rendered from validation/feed-log.json before weekly Friday expiries are offered publicly. Feed is 24/5 (RDD: heartbeat 24h, deviation 0.5%) — overnight/weekend gaps ~90min+ observed. | OPEN — data accumulating | validate-feed.ts running |
| H-9 | Fee-review F3: `buybackAndBurn` burns any PLM donated to the treasury along with swap output, and the event attributes the whole amount to the swap. No fund loss (donations are voluntarily burned); telemetry inaccuracy only. | OPEN — accept or snapshot-delta | test_F3 PoC |
| H-10 | Fee-review F7: no holder-side slippage guard on exercise/redeem — a compromised feeSetter can front-run an exit up to the immutable 10% cap. Within the documented trust model; must be stated in the point-of-transaction fee disclosure in the application. | OPEN — disclose | test_F7 PoC |
