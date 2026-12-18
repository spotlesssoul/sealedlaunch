# SealedLaunch — locked design (final mechanism definition, 2026-12-18)

Sealed-bid fair-launch auction as a Flap Pool Launch *Launcher*: a
commit–reveal uniform-price auction raises the initial liquidity under
its own rules before any token exists, then hands the proceeds to the
Flap Portal (`0x000042108465206185A077Edc3F3fd2b49060000`, BNB Chain /
BSC Testnet), which creates the token and seeds the pool.

This document is the explicit mechanism definition the code implements.
Where prose and code disagree, that is a bug in one of them — the fuzz
campaign (`test/fuzz-clearing.mjs`) differential-tests the clearing
definition below against the contract.

## Privacy claim, exactly

- **Private during commit:** bid size and maximum price. On-chain there
  is only a domain-separated commitment hash and a fixed-denomination
  ticket deposit. The ticket is fixed precisely so `msg.value` cannot
  leak the bid.
- **Visible:** participant addresses and the fact of participation.
- **Bids become public at reveal.** Not anonymous participation, not
  anti-Sybil: multi-wallet participation remains possible; it is only
  made costly (ticket forfeited per non-revealed address) and bounded
  (per-address allocation cap, 200-participant cap — one actor with 200
  wallets can fill the auction at ticket cost; that exclusion angle is
  part of the claim, not a footnote).

## Commitment (Medium 5 — domain separation + CSPRNG salt)

```
commitment = keccak256(abi.encode(
  block.chainid, address(launcher), bid, maxPrice, salt, bidder))
```

- Binding chainId + launcher + bidder makes a copied commitment
  useless to anyone else and unreplayable into another auction or chain
  (regression-tested).
- The salt MUST be a fresh 32-byte CSPRNG value generated client-side.
  The dashboard generates it with `crypto.getRandomValues`, locks the
  field against manual editing, and refuses to proceed without a
  CSPRNG. A weak/user-chosen salt would make round-number bids
  dictionary-attackable during commit. Losing the salt forfeits the
  ticket (the bid can never be revealed).

## Phases and bounds

1. **Commit** — `commit(bytes32)` paying exactly `ticketDeposit`.
   One commit per address, at most 200 participants. Commits close
   before reveals open: nobody can bid after seeing another bid.
2. **Reveal** — `reveal(bid, maxPrice, salt)` paying the bid in full
   (`msg.value == bid`, ticket already deposited). Underfunded reveals
   revert; a giant unfunded commit cannot distort clearing.
   - **Last-revealer abort bound (Medium 3):** `bid <= 100 * ticket`.
     Reveal is sequential, so the last participant can abstain after
     seeing other bids. That option is *bounded, not eliminated*:
     abstaining forfeits the ticket, which is at least 1% of the
     largest position anyone may enter. Forfeited tickets go into
     proceeds (waived only on cancellation, below).
   - `maxPrice <= 10000 * reservePrice`, bounding the clearing search.
3. **Finalize** — permissionless, batched (see Gas).
4. **Refund / launch** — pull-based refunds; creator-triggered launch
   inside a 30-day window, with cancellation paths below.

## Clearing definition (Medium 4 — explicit)

For revealed bidder *i* and price *p* (wei per whole token):

```
demand_i(p) = 0                                  if maxPrice_i < p
            = min(capPerAddress, floor(bid_i * 1e18 / p))   otherwise
```

- **Clearing price:** the highest price `>= reservePrice` whose total
  demand still covers `tokenSupply`, located to within a declared
  **0.1% relative tolerance** (binary search stops when
  `hi - lo <= lo / 1000`). Clearing is therefore never above the exact
  highest covering price and never more than 0.1% below it.
  Exact-integer search over wei prices would need ~60 demand
  evaluations and dominate finalize gas; the tolerance is part of the
  definition, not an implementation detail.
- **Undersubscribed** (demand at reserve does not exceed supply):
  clearing is exactly `reservePrice`.
- **Oversubscribed:** every eligible bidder (`maxPrice >= clearing`)
  is filled **pro-rata to `demand_i(clearing)`**, floored. There are
  no max-price priority tiers beyond eligibility: a higher maxPrice
  buys eligibility at higher prices, not priority at the clearing
  price.
- **Payment:** `payment_i = floor(allocation_i * clearing / 1e18)`,
  always `<= bid_i`. Everyone pays the same clearing price, never
  their max.
- **Ticket is outside the bid:** refunded on reveal
  (`refund = bid - payment + ticket`), forfeited into proceeds on
  non-reveal. Accounting invariant after finalize:
  `sum(refunds) + proceeds == sum(tickets) + sum(revealed bids)`,
  where `proceeds = sum(payments) + forfeited tickets`.
- **Unsold supply** (undersubscription + pro-rata rounding dust) is
  not allocated by the auction. In the Flap Launcher it returns with
  the auction supply and is claimable by the creator via
  `claimLeftover()` — disclosed here and in the README because it is
  part of the mechanism. Winner allocations are never touched by it.
- **Order independence:** allocation is a function of the revealed bid
  set only. Commit/reveal/finalize transaction order (sniper/MEV)
  cannot change anyone's allocation, for a fixed revealed set. This
  does not cover last-revealer abort (bounded above) — do not market
  this as a "sniper-proof launch" without that qualifier.

## Minimum raise, cancellation, fund-lock paths (High 2 — closed)

- If `proceeds < minimumRaise` at finalize, the auction **cancels**:
  no launch, every participant refunds in full (revealed:
  `bid + ticket`; non-revealed: ticket, forfeit waived). Creator
  receives nothing.
- If the creator never launches within 30 days after reveal end (or
  the Portal launch keeps failing), `launch()` reverts and **anyone**
  can `cancelExpiredLaunch()`. Participants who already claimed the
  partial refund recover the remaining `payment`; total per
  participant is exactly a full refund, never double-paid.
- Refunds are pull-based and can be directed to a chosen recipient
  (`claimRefundTo`), so a participant contract that rejects ETH can
  recover to an accepting address, and one rejecting recipient can
  never block anyone else's refund or a third-party cancellation
  (regression-tested, including reentrancy).

## Launch and pool opening price (High 1 — closed)

- `creatorBuyQuote = 0`, hard-coded and asserted in tests: no creator
  first-buy.
- The pool token side is **derived, not preset**:
  `poolToken = floor(proceeds * 1e18 / clearingPrice)`,
  `totalSupply = auctionSupply + poolToken`. The pool therefore opens
  at the auction clearing price within integer rounding (poolToken
  floored ⇒ opening >= clearing by < 1 part in poolToken; test asserts
  relative gap < 1e-12). No first-block arbitrage gap.
- Auction supply returns to the Launcher via Distribution EXPLICIT +
  `initializeDistribution`; winners `claimTokens()` exactly their
  allocation.

## Taxes and durations (Medium 6 — declared and bounded)

Creator config, validated at Launcher creation; out-of-bound configs
revert:

| Parameter | Bound |
|---|---|
| `buyTaxRate` | <= 1000 bps (10%) |
| `sellTaxRate` | <= 1000 bps (10%) |
| `antiFarmerDuration` | <= 7 days |
| `taxDuration` | <= 90 days; non-zero while either tax is set |

Demo config: buy 300 bps, sell 500 bps, anti-farmer 1 day, tax
duration 30 days. Tax split: 10% burn / 15% LP / 75% dividends.
While taxes or the anti-farmer window apply, the *effective* pool
price differs from the clearing price — stated wherever the opening
price equality is claimed.

## Gas: batched finalize (200 participants)

`finalizeBatch(maxCount)` with `maxCount <= 50`, permissionless,
repeat until `finalized`. The first batch fixes the clearing price
(price discovery reads a compact revealed-bid snapshot appended at
reveal); later batches only write allocations. Refunds and launch
stay locked until the last batch. Measured locally
(`test/run-tests.mjs`, 200 participants):

- Typical oversubscribed auction: batches
  1,160,052 + 419,937 + 419,937 + 469,496 gas (max per tx 1.16M,
  total 2.47M — vs 6.67M for the old one-shot finalize).
- Constructed worst case (all maxPrices at the 10000x reserve bound):
  first batch 2,877,225 gas, later batches <= 1,312,184 gas.

Whoever calls each batch pays its gas; there is no reimbursement from
proceeds. That cost/UX note is part of the design, stated honestly.

## Known limitations (not claimed otherwise)

- Not deployed live, not submitted. Portal wiring is verified against a
  local mock **and** by fork simulation against the real Portal
  bytecode/state at pinned block 149161960 (QA §9) — simulation, not a
  live deployment or full archive fork.
- Claim-to-other-address exists for refunds (`claimRefundTo`, recovery
  path); token claims are same-address, so allocations remain linkable
  to the visible participant address.
- Sybil slot-filling at ticket cost (above); last-revealer abort
  bounded, not eliminated (above).
- Live testnet demo is blocked on deployer funding — see
  `deployments/FUNDING-OPTIONS.md`.
