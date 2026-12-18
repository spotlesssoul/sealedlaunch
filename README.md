# SealedLaunch

Confidential (sealed-bid) fair-launch auction for the Flap track of the
BNB Privacy Hackathon: a commit–reveal uniform-price auction designed as a
Flap Pool Launch *Launcher* — it raises the initial liquidity under its own
rules before any token exists, then hands the proceeds to the Flap Portal
(`0x000042108465206185A077Edc3F3fd2b49060000`, BNB Chain / BSC Testnet).

**Dual-quote:** `quoteToken = address(0)` runs the auction in native BNB;
any other quote is an 18-decimal ERC20 enabled in the Portal, and ticket,
bids, refunds and proceeds are all denominated in that quote. The completed
live demo quoted in Flap's BSC-testnet test USD/USDT
(`0x190C989D5665a0e404B444b53CAE9AbCfb600157`) — mintable from the official
faucet, no real value — with 3,000 test USD of proceeds (Portal
creation floor 1,500; graduation floor 3,000 at 50% pool share). tBNB covered only gas + the 0.005 salt-lock fee; the deployer retained
0.063860086 tBNB after the independently verified run. Demo bids were
mintable test tokens, not capital at risk.

**Live BSC-testnet demo complete (2026-12-18), project submitted to the BNB Privacy Hackathon Flap track.**
Implementation [`0xa6b5b7fb39fb0b8193fce460091eab4cca1a247b`](https://testnet.bscscan.com/address/0xa6b5b7fb39fb0b8193fce460091eab4cca1a247b),
factory [`0x34e2e9be4abfdc8eb10507f79bfb454f544938f1`](https://testnet.bscscan.com/address/0x34e2e9be4abfdc8eb10507f79bfb454f544938f1),
launcher [`0xFF9EB3280590c9EA5e90405838Aa7F2c82769176`](https://testnet.bscscan.com/address/0xFF9EB3280590c9EA5e90405838Aa7F2c82769176),
SEAL [`0xb50124B87c5C8B5475F22895670E8bEE962F7777`](https://testnet.bscscan.com/address/0xb50124B87c5C8B5475F22895670E8bEE962F7777), and pool
[`0x2f89AE665509D3773fce614345501e3a83F1E942`](https://testnet.bscscan.com/address/0x2f89AE665509D3773fce614345501e3a83F1E942). The
[launch transaction](https://testnet.bscscan.com/tx/0x25bb77124791256cb0a7bdb89bc7b2aa17a61319dcfac8dcbd8034d8d350acaf) completed at
clearing 0.0125 test USD/SEAL with 3,000 test USD proceeds, 240,000 SEAL
allocated, pool reserves of 3,000 test USD / 240,000 SEAL, LP burned, and
claims/refunds completed. Test USD is mintable and has no value, so this
proves mechanism and Portal integration, not capital at risk or market demand.
Post-launch trading, tax collection, and dividend distribution were not tested
live.

## What is private, exactly

- **Private during the commit phase:** bid size and maximum price. Only
  a domain-separated commitment
  `keccak256(abi.encode(chainId, launcher, bid, maxPrice, salt, bidder))`
  and a fixed-denomination ticket deposit (in the auction's quote) are
  onchain. The ticket is fixed precisely so the amount paid at commit
  (`msg.value` in native mode, the ERC20 transfer in token mode) cannot
  leak the bid. Salt must be a
  fresh 32-byte CSPRNG value (dashboard enforces this); losing it
  forfeits the ticket.
- **Visible:** participant addresses and the fact of participation.
- **Bids become public at reveal.** This is **not** anonymous
  participation and **not** anti-Sybil: multi-wallet participation remains
  possible; it is only made costly (ticket forfeited per non-revealed
  address) and bounded (per-address allocation cap).

## Mechanism

1. **Commit** — domain-separated hash + fixed ticket in the quote asset.
   One commit per address, max 200 participants. Commits close before
   reveals open, so nobody can bid after seeing another bid.
2. **Reveal** — bid opened, hash verified, and the bid paid in full
   (native: `msg.value == bid`; ERC20: received amount verified by
   balance delta, which rejects fee-on-transfer quote tokens).
   Underfunded reveals revert, so a giant unfunded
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

- **Dashboard published at https://sealedlaunch.vercel.app; contracts deployed live on BSC testnet; project submitted to the BNB Privacy Hackathon Flap track.** The dashboard uses a light blue-gray + royal-blue visual identity with a functional status dropdown and is a multi-view app (Overview / Simulate / Mechanism / Privacy / Sniper Test / Flap Launch / Status & Limits) with sticky top-menu hash routing; see `dashboard/README.md`.
- Portal integration implemented: `contracts/SealedLaunchFlap.sol`
  (concrete Launcher) + `contracts/SealedLaunchFactory.sol` (lf-v1
  factory) against `contracts/flap/IFlapPortal.sol`, transcribed from the
  official `flap-sh/FlapPoolLaunchVaultExample` `src/flap` interfaces
  (read 2026-12-18). Flow mirrors the official MintLauncher reference:
  Launcher locks its own salt at construction, launch calls
  `Portal.launchTaxTokenV2` with `poolQuote = proceeds` in the
  auction's quote (native BNB attached as value in native mode) and
  `creatorBuyQuote = 0`, auction supply
  returns via Distribution EXPLICIT + `initializeDistribution`, winners
  `claimTokens()` exactly their allocation.
- Verified locally against `test/MockFlapPortal.sol` (documented Portal
  rules) **and** fork-tested against the real Portal bytecode/state at
  pinned BSC-testnet block 149161960 via read-only RPC
  (`https://bsc-testnet-rpc.publicnode.com`, ethereumjs lazy-state
  simulation): 7/7 scenarios and 208 assertions in the dual-quote run.
  Evidence: `deployments/FORK-EVIDENCE-DUAL-QUOTE-2026-12-18.json`, detail
  in `QA-REPORT-2026-12-18.md` §10. The subsequent live demo is recorded in
  `deployments/bsc-testnet.json` and QA §11.
- Live BSC Testnet read-only probe 2026-12-18: chain 97, Portal code
  present at `0x000042108465206185A077Edc3F3fd2b49060000`,
  `SALT_LOCK_FEE() = 0.005 BNB`, `featureFlags() = 0` (creation not
  paused), `launcherFactoryMultiplier(0x0) = (false, 10000)`.
- **Demo funding (dual-quote pivot, 2026-12-18):** the earlier
  native-only demo needed ~3.75 tBNB because the Portal floors had to be
  met in tBNB. The completed demo quoted in mintable Flap test USD (no
  value), so tBNB covered gas + salt-lock fee only. Native mode remains
  available but still requires the full BNB/tBNB quote amount to meet the
  floors. Per Flap docs, on BSC Testnet a factory can be tested before
  being enabled; audit + enable is a mainnet gate.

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
- **Remaining limitations:** deployed live on BSC testnet but not
  submitted yet; post-launch trading/tax/dividend behavior not tested live;
  ERC20 quote mode supports only plain Portal-enabled
  18-decimal tokens — fee-on-transfer quotes are rejected by
  balance-delta checks, and rebasing/paused/blacklist-capable tokens are
  not supported (a rebase or freeze mid-auction can break accounting or
  lock refunds);
  token claims are same-address (allocations linkable to the visible
  participant address; refunds can be redirected via `claimRefundTo`);
  Sybil slot-filling at ticket cost; last-revealer abort bounded, not
  eliminated. Full audit: `QA-REPORT-2026-12-18.md`. Do not describe
  this as a sniper-proof launch without the abort qualifier.

## Tests

```
node test/run-tests.mjs          # auction: 16/16
node test/run-portal-tests.mjs   # Portal wiring vs mock: 6/6
node dashboard/test-dashboard.mjs # dashboard logic: 15/15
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
