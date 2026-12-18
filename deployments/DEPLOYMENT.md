# SealedLaunch — BSC Testnet deployment (chain 97)

Status 2026-12-18: **BLOCKED_FUNDING** — nothing deployed live yet.
Real-Portal fork test passed 4/4 at pinned block 149161960 (QA §9);
one funding transfer unblocks the full live run. An allocation request
for about 3.75 tBNB was sent to the official BNB Hack group on
2026-12-18. Verify the deployer balance live before running the script;
this note does not assert a current balance.

## Fund this address

- Deployer (testnet-only key in `../.env.testnet`, gitignored, chmod 600):
  `0x731b992182Cca7e7acD7Fa8fbcd19CfDD64117a1`
- Amount: **>= 3.75 tBNB** on BSC Testnet (chain 97)
  - salt-lock fee 0.005, auction bids+tickets 3.63, gas buffer ~0.115
  - proceeds 3.0 tBNB end up locked in the pool (LP burned); ~0.63 tBNB
    returns via bidder refunds. Testnet only, no real value.
- Then run: `node scripts/deploy-testnet.mjs` (resumable, state in
  `bsc-testnet.json`). It deploys the factory, creates the launcher via
  `Portal.newLauncher`, runs commit/reveal/finalize/launch/claim for 3
  bidders, and records token/pool/LP + all tx hashes.

## Why 3.75 tBNB (creation floor + derived pool)

Portal `0x000042108465206185A077Edc3F3fd2b49060000`, probed live
2026-12-18: `SALT_LOCK_FEE = 0.005`, `launchQuoteConfig(0, 0x0) =
(true, $600)`, `featureFlags = 0`. Creation floor =
$750 x totalSupply/poolToken. Since the 2026-12-18 High fixes,
`poolToken` is derived at launch (`proceeds / clearingPrice`, pool
opens at the clearing price) and `minimumRaise` cancels with full
refunds below it. Demo config: 200,000 SEAL auction supply,
minimumRaise 2.6 tBNB, cap 100,000/address, ticket 0.02, reserve
5e-6 BNB/token. Bids 1.47/1.2/0.9 tBNB (each inside the 100x-ticket
bound of 2 tBNB) at maxPrices 20/18/15e-6 clear within 0.1% below
15e-6, payments/proceeds ~= 3.0 tBNB, derived poolToken ~= 200,000,
total supply 400,000. Floor = $750 x 400k/200k = $1,500 => 2.5 tBNB
minimum poolQuote < 3.0 proceeds. (Earlier preset-pool demo needed
only 2.2 tBNB; that config is gone with the preset.)

## Vanity salt (mined, unused)

- Salt: `0xfab3e94ad57370fb83b03425758517fd61457ab21cc2ea61abdc1f6b74bbb5e4`
- Predicted token: `0xb50124B87c5C8B5475F22895670E8bEE962F7777`
- Formula verified against 3 live `FlapSaltLocked` events: CREATE2
  from Portal, EIP-1167 init code to FlapDirectTaxToken impl
  `0x7777c57ff7dc441c1715b2e36fa581c48b782222`. `getSaltLock(salt)` =
  locker 0x0, unused; predicted token has no code.

## Faucet attempts 2026-12-18 (all insufficient / gated)

- BNB Chain official (WS `wss://testnet.bnbchain.org/faucet-smart/api`):
  exact error `insufficient BNB on BSC mainnet (require >=0.002BNB)`;
  also hCaptcha. Drip 0.3/day even if eligible.
- QuickNode: page states small mainnet balance required; 12h cooldown.
- Chainstack: API key + 0.08 ETH mainnet history; tops up to 0.5.
- thirdweb: 0.01 tBNB/day, wallet connect + sign-in.
- Terra Wallet: 0.005 tBNB, Turnstile, pool "opens when funded".
- faucets.dev: 0.3 tBNB but requires 0.001 ETH mainnet + Turnstile.
- Pinky / Zalalena: hCaptcha-gated, small drips.
- Even stacking every eligible drip is far below the 2.5 tBNB floor.

## Explorer verification

BscScan testnet API V1 deprecated; Etherscan API V2 returns
`Missing/Invalid API Key` without a key. Sourcify API v2 supports
keyless verification (`POST /v2/verify/{chainId}/{address}`) — attempt
after deployment. Not done yet (nothing deployed).

## Tests

`node test/run-tests.mjs` 13/13, `node test/run-portal-tests.mjs` 4/4,
`node dashboard/test-dashboard.mjs` 14/14, `node test/fuzz-clearing.mjs`
5,000 model + 60 differential auctions, and
`FORK_BLOCK=149161960 node test/run-fork-portal-tests.mjs` 4/4 against
the real Portal (read-only RPC; evidence `FORK-EVIDENCE-2026-12-18.json`).
Funding options: `FUNDING-OPTIONS.md`.
