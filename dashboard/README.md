# SealedLaunch dashboard (judge path, no install)

Static site: `index.html` + `styles.css` + `app.js`. Zero dependencies,
zero network calls, works offline from `file://` or any static host.

- Explains commit / reveal / uniform clearing (pro-rata) / pull-based refund
  and the Flap Portal launch flow.
- Interactive local simulation: real domain-separated
  `keccak256(abi.encode(chainId, launcher, bid, maxPrice, salt, bidder))`
  commitment computed in the browser (salt is a fresh 32-byte CSPRNG
  value, field locked against manual editing), reveal verification
  (tampered bid → `BadReveal`, underpaid reveal → `UnderfundedReveal`),
  uniform-price clearing with demand chart, refunds, forfeited ticket, and
  the accounting invariant — all mirroring `contracts/SealedLaunch.sol`
  BigInt-for-BigInt.
- Sniper simulation: late commit (`WrongPhase`), copycat commitment +
  front-run reveal (`BadReveal`), transaction reordering (allocations
  identical), giant unfunded commit (`UnderfundedReveal`),
  cross-auction/chain commitment replay (`BadReveal`), and
  last-revealer abort (bounded by the 100x-ticket bid cap).
- Privacy claim stated exactly: bid size + max price private during commit,
  participant addresses visible, bids public at reveal — **not anonymous,
  not anti-Sybil**.
- Honest status: not deployed publicly / not published / not submitted;
  Portal wiring verified against a mock and by real-Portal fork
  simulation (QA §9), but no live deployment exists yet.

## Run locally

```
cd dashboard
python3 -m http.server 8000   # then open http://localhost:8000
# or simply open index.html in a browser
```

## Test the simulation logic

```
node dashboard/test-dashboard.mjs
```

Checks keccak256 known vectors, domain-separated commitment encoding
against `@noble/hashes` when vendored (same resolution as
`test/run-tests.mjs`), copycat/replay hash mismatch, CSPRNG salt
generation, the contract happy-path numbers plus a forfeited ticket,
above-reserve clearing within the declared 0.1% tolerance, reordering
invariance, and unit parsing. 10/10.

Identity: spotlesssoul. Simulation only — no wallet, no chain state.
