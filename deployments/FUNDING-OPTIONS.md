# SealedLaunch demo deployer funding — options for Gabe's decision

Status 2026-12-18: **BLOCKED_FUNDING**. Nothing deployed. No purchase,
transfer, or faucet abuse has been done or is proposed here. With
Gabe's approval, an allocation request for about 3.75 tBNB was sent to
the official BNB Hack group on 2026-12-18; no email was sent to Flap.
Verify the deployer balance live before deployment — this note does not
assert a current balance.

## What the 3.75 tBNB is for (BSC Testnet, chain 97)

Deployer: `0x731b992182Cca7e7acD7Fa8fbcd19CfDD64117a1`
(testnet-only key in `../.env.testnet`, gitignored, chmod 600).

| Use | tBNB |
|---|---|
| Salt-lock fee (Portal) | 0.005 |
| Bidder funding: bids 1.47 + 1.2 + 0.9, tickets 3 x 0.02 | 3.63 |
| Bidder gas allowance (3 x 0.01) + deployer gas buffer | ~0.115 |
| **Total upfront** | **3.75** |

Of that, ~3.0 tBNB ends up locked in the pool as proceeds (LP burned
by the Portal), ~0.63 tBNB returns via bidder refunds, and the rest is
gas/salt fee. Testnet only, no real value — but the upfront amount is
real testnet balance that must exist before the script can run.

## Why it cannot simply be scaled down

The Portal creation floor is `$750 x totalSupply / poolToken`. Because
the pool side is derived from the clearing price (High 1 fix), a fully
allocated auction has `poolToken ~= auctionSupply`, so the floor is
~$1,500 of pool quote. At the probed testnet quote price ($600), that
is a **2.5 tBNB minimum poolQuote** regardless of auction size —
shrinking the demo does not shrink the floor. The demo targets 3.0
tBNB proceeds for margin above the floor. (If BNB's quote price rises,
the tBNB floor falls proportionally; the script re-checks live.)

## Faucet reality (checked 2026-12-18, see DEPLOYMENT.md)

- Official BNB Chain faucet: requires >= 0.002 BNB on BSC **mainnet**
  plus hCaptcha; drip 0.3 tBNB/day even if eligible. The mainnet
  requirement breaks the full-free rule, and 0.3/day would take
  ~13 days of daily claims for one wallet.
- QuickNode / Chainstack / faucets.dev: mainnet-balance or API-key
  gates, drips <= 0.5 tBNB.
- thirdweb 0.01/day, Terra 0.005: two orders of magnitude too small.
- Stacking every eligible drip is far below the 2.5 tBNB floor, and
  multi-wallet faucet farming would be abuse — not proposed.

**Conclusion: there is no realistic full-free faucet path to 3.75
tBNB before the 2027-01-16 deadline.** The options below are the
honest ones.

## Options

1. **Ask the organizers for a testnet allocation — DONE 2026-12-18.**
   With Gabe's approval, one message was sent to the official BNB Hack
   group requesting about 3.75 tBNB / faucet whitelisting for the
   Flap-track demo. No email was sent to Flap. Await the organizer
   response and verify any received balance live before deployment.
2. **Fork-test against the real Portal locally — DONE 2026-12-18.**
   Executed at pinned block 149161960 via read-only RPC
   `https://bsc-testnet-rpc.publicnode.com` (ethereumjs lazy-state
   simulation): 4/4 scenarios passed (demo config, tax boundary,
   below-floor rejection + refunds, creation failures). Evidence:
   `FORK-EVIDENCE-2026-12-18.json`; detail in `../QA-REPORT-2026-12-18.md`
   §9. Interface risk removed; live deployment still needs funding.
3. **Ship the judge path without a live deployment.** Dashboard
   simulation + contracts + test/fuzz evidence + honest
   "not deployed, funding-blocked" disclosure. Weakest on the Flap
   track's "real deployment" axis; the competitor is also an
   undeployed prototype, which softens but does not remove the gap.
4. **Gabe funds the deployer from an existing wallet.** Only if Gabe
   already holds tBNB somewhere (the VeilPay testnet employer wallet
   held ~0.086 tBNB — far short). Buying mainnet BNB to unlock the
   official faucet, or buying tBNB, breaks the full-free rule and is
   **not recommended**; listed only so the decision space is complete.
5. **Wait and drip legitimately.** If a wallet Gabe already controls
   is faucet-eligible without spending, daily official-faucet claims
   (0.3/day, one wallet, no abuse) reach 3.75 in ~13 days — inside the
   deadline only if started immediately and eligibility holds. The
   mainnet-balance gate makes this unlikely to apply.

## Recommendation

Option 1 has been sent to the official BNB Hack group; Option 2 is
done. Do not spend real funds, do not farm faucets, and do not email
Flap without a new decision from Gabe. Until funding lands and is
verified live, status stays: fork-verified but not deployed live.
