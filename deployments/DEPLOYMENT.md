# SealedLaunch — BSC Testnet deployment (chain 97)

Status 2026-12-18: **NOT_DEPLOYED** — nothing deployed live yet, project
not submitted. Real-Portal fork test passed 4/4 at pinned block
149161960 (QA §9). The former ~3.75 tBNB funding requirement belonged to the
native-only demo plan and is **removed by the dual-quote pivot** below;
it is not a blocker anymore.

## Dual-quote demo plan (approved pivot, 2026-12-18)

The contract is dual-quote: `quoteToken = address(0)` = native BNB;
otherwise the quote is an 18-decimal ERC20 enabled in the Portal, and
ticket / bids / refunds / proceeds are denominated in that quote.

Planned live demo:

- Quote: Flap BSC-testnet test USD/USDT
  `0x190C989D5665a0e404B444b53CAE9AbCfb600157` — mintable from the
  official faucet, **no real value**. Demo bids are therefore not
  capital at risk; the demo proves the mechanism and the Portal
  integration, not market demand.
- Proceeds target: **3,000 test USD**. Portal creation floor **1,500**;
  graduation floor **3,000** at 50% pool share.
- tBNB is needed only for gas + the 0.005 salt-lock fee: estimated
  ~0.0065 tBNB total at 0.1 gwei, 0.02 tBNB as a safe reserve. The
  deployer holds 0.1 tBNB, so **gas is sufficient**.
- Native mode remains supported, but still requires the full BNB/tBNB
  quote amount to meet the Portal floors — that is what the old
  ~3.75 tBNB figure was for. It does not apply to this demo.
- ERC20 quote scope: plain Portal-enabled 18-decimal tokens only.
  Fee-on-transfer quotes are rejected by balance-delta checks at
  ticket/bid payment; rebasing/paused/blacklist-capable tokens are not
  supported (a rebase or freeze mid-auction can break accounting or
  lock refunds).

## Addresses / config

- Portal: `0x000042108465206185A077Edc3F3fd2b49060000` (chain 97),
  probed live 2026-12-18: `SALT_LOCK_FEE = 0.005`, creation not paused
  (`featureFlags = 0`).
- Deployer (testnet-only key in `../.env.testnet`, gitignored, chmod
  600): `0x731b992182Cca7e7acD7Fa8fbcd19CfDD64117a1`, holding 0.1 tBNB
  (verify live before any deployment attempt).
- Demo config + status live in `bsc-testnet.json` (`status:
  NOT_DEPLOYED`, no txs recorded). The live run — factory deploy,
  launcher creation via the Portal, commit/reveal/finalize/launch/claim
  in test USD, recording token/pool/LP + tx hashes — has **not** been
  executed yet and still needs final approval before it runs.

## Vanity salt (mined, unused)

- Salt: `0xfab3e94ad57370fb83b03425758517fd61457ab21cc2ea61abdc1f6b74bbb5e4`
- Predicted token: `0xb50124B87c5C8B5475F22895670E8bEE962F7777`
- Formula verified against 3 live `FlapSaltLocked` events: CREATE2
  from Portal, EIP-1167 init code to FlapDirectTaxToken impl
  `0x7777c57ff7dc441c1715b2e36fa581c48b782222`. `getSaltLock(salt)` =
  locker 0x0, unused; predicted token has no code.

## Historical note: why the old plan needed 3.75 tBNB

The pre-pivot demo quoted in native tBNB, so the Portal creation floor
($750 x totalSupply/poolToken ≈ $1,500 of pool quote at 50% pool share,
≈2.5 tBNB at the probed $600 testnet quote price) plus bids/tickets
and gas required ~3.75 tBNB upfront, and no realistic full-free faucet
path reached that (official faucet requires mainnet BNB + hCaptcha,
0.3/day; other faucets are gated or far smaller — checked 2026-12-18).
An allocation request was sent to the official BNB Hack group that day.
The dual-quote pivot makes that request unnecessary for the demo; no
further organizer follow-up is planned. Faucet detail is kept in git
history / QA report, not repeated here.

## Explorer verification

BscScan testnet API V1 deprecated; Etherscan API V2 returns
`Missing/Invalid API Key` without a key. Sourcify API v2 supports
keyless verification (`POST /v2/verify/{chainId}/{address}`) — attempt
after deployment. Not done yet (nothing deployed).

## Tests

`node test/run-tests.mjs` 13/13, `node test/run-portal-tests.mjs` 4/4,
`node dashboard/test-dashboard.mjs` 15/15, `node test/fuzz-clearing.mjs`
5,000 model + 60 differential auctions, and
`FORK_BLOCK=149161960 node test/run-fork-portal-tests.mjs` 4/4 against
the real Portal (read-only RPC; evidence `FORK-EVIDENCE-2026-12-18.json`).
Funding note: `FUNDING-OPTIONS.md`.
