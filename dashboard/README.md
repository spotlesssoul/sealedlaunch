# SealedLaunch dashboard (judge path, no install)

Static site: `index.html` + `styles.css` + `app.js`. Zero dependencies,
zero network calls, works offline from `file://` or any static host.
Published at https://sealedlaunch.vercel.app (Vercel root directory:
`dashboard`).

Visual identity uses a light blue-gray palette (`#EEF3F9` background,
white cards, navy `#0B2447` text) with royal-blue `#2456D6` controls
(white text) and cyan `#0E7490` proof accents. A functional status
dropdown in the topbar links to the Flap Launch, Mechanism, and
Status & Limits views plus the HackQuest project and BscScan evidence. Multi-view app shell: a sticky top menu switches between seven views —
Overview, Simulate, Mechanism, Privacy, Sniper Test, Flap Launch, and
Status & Limits. Hash routes (`#/overview`, `#/simulate`, …) are
deep-linkable, browser back/forward works, only the active view is
shown below the top menu, and simulation state survives view switching
because nothing reloads. On mobile the top menu remains at the top with
a horizontally scrollable nav.

- Explains commit / reveal / uniform clearing (pro-rata) / pull-based refund,
  the dual-quote design (`quoteToken = address(0)` = native BNB, otherwise a
  Portal-enabled 18-decimal ERC20), and the Flap Portal launch flow. The
  simulation runs in the completed live demo's quote mode — Flap BSC-testnet test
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
- Honest status: dashboard published; contracts deployed live on BSC
  testnet; project submitted to the BNB Privacy Hackathon Flap track. Live implementation `0xa6b5b7fb39fb0b8193fce460091eab4cca1a247b`,
  factory `0x34e2e9be4abfdc8eb10507f79bfb454f544938f1`, launcher `0xFF9EB3280590c9EA5e90405838Aa7F2c82769176`,
  SEAL `0xb50124B87c5C8B5475F22895670E8bEE962F7777`, pool `0x2f89AE665509D3773fce614345501e3a83F1E942`, launch tx
  `0x25bb77124791256cb0a7bdb89bc7b2aa17a61319dcfac8dcbd8034d8d350acaf`. Clearing 0.0125 test USD/SEAL, proceeds 3,000
  test USD, allocated 240,000 SEAL, reserves 3,000 test USD / 240,000
  SEAL, LP burned, claims/refunds complete. Portal wiring was also
  verified by real-Portal fork simulation (7/7 scenarios, 208 assertions,
  pinned BSC-testnet block 149161960; QA §10). The former ~3.75 tBNB
  funding requirement was removed by the dual-quote pivot; tBNB covered
  gas + the 0.005 salt-lock fee and the deployer retained 0.063860086
  tBNB after the live run. Native mode
  still requires the full BNB/tBNB quote amount for the floors.
  Fee-on-transfer ERC20 quotes are rejected by balance-delta checks;
  rebasing/paused/blacklist-capable quote tokens are not supported.
  The static dashboard does not read balances live; balances shown are dated records.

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

Identity: spotlesssoul. Local simulation plus static live-evidence links — no wallet or chain reads/writes by the dashboard.
