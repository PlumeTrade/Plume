# Security Policy

## Reporting a vulnerability

Please report vulnerabilities privately via **GitHub Security Advisories**
("Report a vulnerability" on this repository). Do not open public issues for
security reports.

Include: affected contract/function, a minimal reproduction (forge test
preferred), and impact assessment against the core invariants:

1. **Collateral invariant** — no option can exist without full collateral locked.
2. **Conservation invariant** — series-token totalSupply == sold − redeemed −
   exercised − boughtToClose; contract balance ≥ obligations at every step.
3. **Settlement determinism** — a series settles only at the earliest feed
   round at/after expiry, regardless of caller or timing.

Anything that violates one of these is critical — a supply bug is a
collateral-release bug.

## Scope notes

- The contracts are immutable and have **no admin powers**; there is no
  privileged role to compromise. The underlying assets (USDG, stock tokens)
  DO have issuer controls — issuer risk is disclosed in the README and is out
  of scope for this policy.
- The keeper is untrusted by design: any holder can settle correctly
  themselves with a valid round hint.
