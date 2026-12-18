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

- Explains commit / reveal / uniform clearing (pro-rata) / pull-based refund,
  the dual-quote design (`quoteToken = address(0)` = native BNB, otherwise a
  Portal-enabled 18-decimal ERC20), and the Flap Portal launch flow. The
  simulation runs in the planned demo's quote mode — Flap BSC-testnet test
  USD/USDT (`0x190C989D5665a0e404B444b53CAE9AbCfb600157`, mintable from the
  official faucet, no real value) — at demo scale: 1,000 tokens, reserve
  3 test USD, ticket 20, bids 1,500/1,000/1,000 targeting ~3,000 test USD of
  proceeds. Demo bids are not capital at risk; the demo proves the mechanism
  and Portal integration.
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
  yet. The former ~3.75 tBNB funding requirement (native-only demo meeting
  the Portal floors in tBNB) is removed by the dual-quote pivot: demo
  proceeds are ~3,000 mintable test USD (creation floor 1,500;
  graduation floor 3,000 at 50% pool share) and tBNB covers only gas +
  the 0.005 salt-lock fee (est. ~0.0065 tBNB at 0.1 gwei; 0.02 safe
  reserve; deployer holds 0.1 tBNB, so gas is sufficient). Native mode
  still requires the full BNB/tBNB quote amount for the floors.
  Fee-on-transfer ERC20 quotes are rejected by balance-delta checks;
  rebasing/paused/blacklist-capable quote tokens are not supported.
  The static dashboard does not read or display a live deployer balance.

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
commitment-preview/input-lock and dual-quote demo-fact regressions. 15/15.

Identity: spotlesssoul. Simulation only — no wallet, no chain state.
