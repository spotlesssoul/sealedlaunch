# SealedLaunch demo funding — dual-quote pivot (blocker removed)

Status 2026-12-18: **DEPLOYED_DEMO_COMPLETE, not submitted.** The
former funding requirement is gone: it belonged to the native-only demo
plan. No purchase, transfer, or faucet abuse has been done or is
proposed here.

## What changed

The contract is dual-quote: `quoteToken = address(0)` = native BNB;
otherwise an 18-decimal ERC20 enabled in the Portal. The completed live
demo quoted in Flap's BSC-testnet test USD/USDT
(`0x190C989D5665a0e404B444b53CAE9AbCfb600157`), which is mintable from
the official faucet and has **no real value**.

| Demo item | Amount |
|---|---|
| Proceeds (test USD) | 3,000 |
| Portal creation floor (test USD) | 1,500 |
| Portal graduation floor at 50% pool share (test USD) | 3,000 |
| Salt-lock fee | 0.005 tBNB |
| Gas, whole demo run at 0.1 gwei (estimate) | ~0.0015 tBNB |
| **Total tBNB needed (estimate)** | **~0.0065 tBNB** |
| Safe tBNB reserve | 0.02 tBNB |
| Deployer balance after live run | 0.063860086 tBNB |

Deployer: `0x731b992182Cca7e7acD7Fa8fbcd19CfDD64117a1`
(testnet-only key held locally outside the repository).

Honestly: because the quote is mintable test token, demo bids are not
capital at risk. What the live demo proves is the mechanism (sealed
commit/reveal, uniform clearing, refunds) and the Portal integration
(creation, pool seeding at the clearing price, distribution) — not
market demand or willingness to pay.

## What the old ~3.75 tBNB figure was (superseded)

Pre-pivot, the demo quoted in native tBNB, so the Portal floors had to
be met in tBNB: ~2.5 tBNB minimum pool quote plus 3.63 tBNB of
bids/tickets and gas ≈ 3.75 tBNB upfront. No realistic full-free
faucet path reached that (official faucet: mainnet-balance gate +
hCaptcha, 0.3/day; others gated or far smaller; checked 2026-12-18),
so an allocation request was sent to the official BNB Hack group.
That request is no longer needed for the demo and no follow-up is
planned. Native mode itself is unchanged: choosing
`quoteToken = address(0)` still requires the full BNB/tBNB quote
amount to meet the floors.

## Remaining gates (not funding)

1. Zahra audit of the live-evidence update and Gabe's approval before any
   submission.
2. Live run complete: implementation, factory, launcher, SEAL token, pool,
   launch, claims, refunds, and LP burn are recorded in `bsc-testnet.json`.
3. Post-launch trading, tax collection, and dividend distribution remain
   untested live. Quote-token scope stays as designed: plain Portal-enabled
   18-decimal ERC20s only; fee-on-transfer quotes rejected by
   balance-delta checks; rebasing/paused/blacklist-capable tokens not
   supported.
