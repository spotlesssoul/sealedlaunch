# SealedLaunch

Confidential (sealed-bid) fair-launch auction for the Flap track of the
BNB Privacy Hackathon: a commit–reveal uniform-price auction designed as a
Flap Pool Launch *Launcher* — it raises the initial liquidity under its own
rules before any token exists, then hands the proceeds to the Flap Portal
(`0x000042108465206185A077Edc3F3fd2b49060000`, BNB Chain / BSC Testnet).

## What is private, exactly

- **Private during the commit phase:** bid size and maximum price. Only
  a domain-separated commitment
  `keccak256(abi.encode(chainId, launcher, bid, maxPrice, salt, bidder))`
  and a fixed-denomination ticket deposit are onchain. The ticket is
  fixed precisely so `msg.value` cannot leak the bid. Salt must be a
  fresh 32-byte CSPRNG value (dashboard enforces this); losing it
  forfeits the ticket.
- **Visible:** participant addresses and the fact of participation.
- **Bids become public at reveal.** This is **not** anonymous
  participation and **not** anti-Sybil: multi-wallet participation remains
  possible; it is only made costly (ticket forfeited per non-revealed
  address) and bounded (per-address allocation cap).

## Mechanism

1. **Commit** — domain-separated hash + fixed ticket. One commit per
   address, max 200 participants. Commits close before reveals open, so
   nobody can bid after seeing another bid.
2. **Reveal** — bid opened, hash verified, and the bid paid in full
   (`msg.value == bid`). Underfunded reveals revert, so a giant unfunded
   commit cannot distort clearing. Revealed bids are capped
   at **100x ticket**, bounding last-revealer abort (abstaining
   forfeits >= 1% of the largest enterable position; bounded, not
   eliminated).
3. **Clearing** — uniform price: highest price whose demand still
   covers supply, floored at the reserve, located to within a declared
   0.1% tolerance; undersubscribed clears at reserve; oversubscription
   fills pro-rata to demand at clearing (no max-price priority tiers),
   per-address cap. Full definition in `DESIGN.md`, differential-fuzzed
   against the contract. Allocation is a function of the revealed bid
   set only — transaction order (sniper/MEV) cannot change it.
   Finalize is batched (`finalizeBatch`, <= 50 participants/call).
   Refunds are pull-based: `bid - payment + ticket`, directable to an
   accepting address via `claimRefundTo`; non-revealed tickets are
   forfeited into proceeds.
4. **Minimum raise / cancel** — if proceeds < `minimumRaise` (set >= the
   Portal creation floor), the auction **cancels at finalize**: no launch,
   and every participant refunds in full (revealed: `bid + ticket`;
   non-revealed: ticket). The same full-refund cancel opens to anyone via
   `cancelExpiredLaunch()` if the creator never launches within the
   30-day launch window, so funds cannot be locked by inaction or a
   permanently failing Portal call.
5. **Launch** — creator calls `launch()` once; proceeds
   (payments + forfeited tickets) go to the abstract `_launchHook`.
   The pool token side is **derived, not preset**:
   `poolToken = proceeds * 1e18 / clearingPrice`, so the pool opening
   price equals the clearing price within integer rounding (poolToken
   floored ⇒ opening >= clearing by < 1 part in poolToken; regression
   test asserts relative gap < 1e-12). Total supply =
   `auctionSupply + poolToken`, known only at launch. Winners claim
   exactly their allocation; any unallocated remainder
   (undersubscription, rounding dust) is claimable by the creator via
   `claimLeftover()` — disclosed here because it is part of the mechanism,
   not a detail.

Accounting invariant after finalize:
`sum(refunds) + proceeds == sum(tickets) + sum(revealed bids)`.

## Status / honest limitations

- **Dashboard published at https://sealedlaunch.vercel.app; contracts not deployed live; project not submitted.** The dashboard uses a BNB Chain yellow/black visual identity and is a multi-view app (Overview / Simulate / Mechanism / Privacy / Sniper Test / Flap Launch / Status & Limits) with sticky top-menu hash routing; see `dashboard/README.md`.
- Portal integration implemented: `contracts/SealedLaunchFlap.sol`
  (concrete Launcher) + `contracts/SealedLaunchFactory.sol` (lf-v1
  factory) against `contracts/flap/IFlapPortal.sol`, transcribed from the
  official `flap-sh/FlapPoolLaunchVaultExample` `src/flap` interfaces
  (read 2026-12-18). Flow mirrors the official MintLauncher reference:
  Launcher locks its own salt at construction, launch calls
  `Portal.launchTaxTokenV2{value: proceeds}` with
  `poolQuote = proceeds` and `creatorBuyQuote = 0`, auction supply
  returns via Distribution EXPLICIT + `initializeDistribution`, winners
  `claimTokens()` exactly their allocation.
- Verified locally against `test/MockFlapPortal.sol` (documented Portal
  rules) **and** fork-tested against the real Portal bytecode/state at
  pinned BSC-testnet block 149161960 via read-only RPC
  (`https://bsc-testnet-rpc.publicnode.com`, ethereumjs lazy-state
  simulation): 4/4 scenarios — demo config, 1000/1000 bps tax boundary,
  below-floor rejection + expiry refunds, creation failures. Token landed
  exactly at the predicted vanity address, pool opened at the clearing
  price, distribution pulled in full, LP burned. Evidence:
  `deployments/FORK-EVIDENCE-2026-12-18.json`, detail in
  `QA-REPORT-2026-12-18.md` §9. This is simulation against real
  bytecode/state, **not** a live deployment or full archive fork.
- Live BSC Testnet read-only probe 2026-12-18: chain 97, Portal code
  present at `0x000042108465206185A077Edc3F3fd2b49060000`,
  `SALT_LOCK_FEE() = 0.005 BNB`, `featureFlags() = 0` (creation not
  paused), `launcherFactoryMultiplier(0x0) = (false, 10000)`.
- **Blocker for live testnet deploy:** as of 2026-12-18, deploy still
  needs about 3.75 tBNB and an allocation request has been sent to the
  official BNB Hack group (options in `deployments/FUNDING-OPTIONS.md`).
  No static deployer balance is claimed here; verify it live before any
  deployment attempt.
  The vanity salt is already mined (predicted token ends `0x7777`). Per Flap docs, on BSC Testnet a
  factory can be tested before being enabled; audit + enable is a
  mainnet gate.

- Launch parameters in the concrete Launcher: `creatorBuyQuote = 0`
  (asserted in tests); buy/sell tax and anti-farmer/tax durations are
  declared creator config with hard bounds (each tax <= 1000 bps,
  anti-farmer <= 7 days, tax duration <= 90 days; demo 300/500 bps,
  1 day, 30 days), tax split 10% burn / 15% LP / 75% dividends. While
  taxes or the anti-farmer window apply, the effective pool price
  differs from the clearing price.
- **Fixed 2026-12-18 (two Highs + Mediums 3-6):** pool opening price
  tied to the clearing price by deriving `poolToken` at launch;
  minimum-raise + cancel/full-refund paths prevent fund lock;
  last-revealer abort bounded by the 100x-ticket bid cap; clearing
  definition written in `DESIGN.md` and fuzzed (5,000 model + 60
  differential contract auctions); commitments domain-separated with
  CSPRNG salt enforced in the dashboard; tax/duration config bounded;
  finalize batched (200 participants: max 1.16M gas/tx typical,
  2.88M constructed worst case). Regression tests cover each.
- **Remaining limitations:** not deployed live (funding-blocked, see
  `deployments/FUNDING-OPTIONS.md`); fork simulation only, no live
  transactions;
  token claims are same-address (allocations linkable to the visible
  participant address; refunds can be redirected via `claimRefundTo`);
  Sybil slot-filling at ticket cost; last-revealer abort bounded, not
  eliminated. Full audit: `QA-REPORT-2026-12-18.md`. Do not describe
  this as a sniper-proof launch without the abort qualifier.

## Tests

```
node test/run-tests.mjs          # auction: 13/13
node test/run-portal-tests.mjs   # Portal wiring vs mock: 4/4
node dashboard/test-dashboard.mjs # dashboard logic: 14/14
node test/fuzz-clearing.mjs      # fuzz: 5,000 model + 60 differential
FORK_BLOCK=149161960 node test/run-fork-portal-tests.mjs  # real Portal fork, read-only RPC
```

Compiles with solc (`$SOLC`, `~/.solcx/solc-v0.8.26`, or `solc` on PATH)
and runs on a local `@ethereumjs/vm`; only the fork test uses the network
(read-only RPC at a pinned block). Covers: happy path
(uniform clearing, pro-rata, refunds, launch hook), underfunded-reveal
revert + unfunded-whale non-distortion, sniper/order invariance, copycat
commitment + front-run reveal failure, batched finalize gas at 200
participants (201st commit reverts), phase/ticket guards, a seeded
randomized invariant run, below-minimum cancel with full refunds,
expired-launch cancel, pool opening price == clearing price, 100x-ticket
abort bound, cross-auction commitment replay rejection, rejecting /
reentrant refund receivers with third-party cancel, tax/duration config
bounds, and the clearing fuzz campaign.

## License

MIT — see `LICENSE`.
