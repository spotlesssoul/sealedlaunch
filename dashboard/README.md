# SealedLaunch dashboard (judge path, no install)

Static site: `index.html` + `styles.css` + `app.js`. Zero dependencies,
zero network calls, works offline from `file://` or any static host.
Published at https://sealedlaunch.vercel.app (Vercel root directory:
`dashboard`).

Visual identity uses the BNB Chain yellow/black palette (`#F0B90B` on
`#0B0E11` / `#181A20`) with white/neutral text and black text on yellow
controls. Multi-view app shell: a sticky top menu switches between seven views —
Overview, Simulate, Mechanism, Privacy, Sniper Test, Flap Launch, and
Status & Limits. Hash routes (`#/overview`, `#/simulate`, …) are
deep-linkable, browser back/forward works, only the active view is
shown below the top menu, and simulation state survives view switching
because nothing reloads. On mobile the top menu remains at the top with
a horizontally scrollable nav.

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
- Honest status: dashboard published; contracts not deployed live;
  project not submitted. Portal wiring verified against a mock and by
  real-Portal fork simulation (4/4 scenarios, 118 assertions, pinned
  BSC-testnet block 149161960; QA §9), but no live deployment exists
  yet — as of 18 Dec 2026 the deployer demo still needs about
  3.75 tBNB and an allocation request has been sent to the official
  BNB Hack group. The static dashboard does not read or display a live
  deployer balance.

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
invariance, unit parsing, hash routing, the multi-view shell, and
commitment-preview/input-lock regressions. 14/14.

Identity: spotlesssoul. Simulation only — no wallet, no chain state.
