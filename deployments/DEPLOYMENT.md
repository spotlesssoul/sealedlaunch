# SealedLaunch — BSC Testnet deployment (chain 97)

Status 2026-12-18: **DEPLOYED_DEMO_COMPLETE — project submitted to the BNB Privacy Hackathon Flap track.**
The dual-quote demo completed live on BSC testnet with Gabe's approval.
The former ~3.75 tBNB funding requirement belonged to the native-only demo
plan and was removed by the dual-quote pivot.

## Live evidence

- Implementation: [`0xa6b5b7fb39fb0b8193fce460091eab4cca1a247b`](https://testnet.bscscan.com/address/0xa6b5b7fb39fb0b8193fce460091eab4cca1a247b)
- Factory: [`0x34e2e9be4abfdc8eb10507f79bfb454f544938f1`](https://testnet.bscscan.com/address/0x34e2e9be4abfdc8eb10507f79bfb454f544938f1)
- Launcher: [`0xFF9EB3280590c9EA5e90405838Aa7F2c82769176`](https://testnet.bscscan.com/address/0xFF9EB3280590c9EA5e90405838Aa7F2c82769176)
- SEAL token: [`0xb50124B87c5C8B5475F22895670E8bEE962F7777`](https://testnet.bscscan.com/address/0xb50124B87c5C8B5475F22895670E8bEE962F7777)
- Pool: [`0x2f89AE665509D3773fce614345501e3a83F1E942`](https://testnet.bscscan.com/address/0x2f89AE665509D3773fce614345501e3a83F1E942)
- Launch transaction: [`0x25bb77124791256cb0a7bdb89bc7b2aa17a61319dcfac8dcbd8034d8d350acaf`](https://testnet.bscscan.com/tx/0x25bb77124791256cb0a7bdb89bc7b2aa17a61319dcfac8dcbd8034d8d350acaf)
- Quote: Flap BSC-testnet test USD/USDT
  `0x190C989D5665a0e404B444b53CAE9AbCfb600157` — mintable, **no real value**.
  Demo bids were not capital at risk; the run proves mechanism and Portal
  integration, not market demand.
- Clearing: **0.0125 test USD/SEAL**; proceeds: **3,000 test USD**;
  allocated: **240,000 SEAL**.
- Pool reserves: **3,000 test USD / 240,000 SEAL**. LP dead-address plus
  minimum-liquidity balances equal total LP supply (LP burned).
- Token claims, refunds, and leftover claim completed. All transaction
  hashes are recorded in `bsc-testnet.json`.
- Deployer `0x731b992182Cca7e7acD7Fa8fbcd19CfDD64117a1` retained
  **0.063860086 tBNB** after the independently verified live run.
- Portal: `0x000042108465206185A077Edc3F3fd2b49060000` (chain 97).
- Creation floor 1,500 test USD and graduation floor 3,000 test USD at 50%
  pool share were met. tBNB covered gas + 0.005 salt-lock fee only.
- Native mode remains supported, but still requires the full BNB/tBNB quote
  amount to meet Portal floors.
- ERC20 quote scope: plain Portal-enabled 18-decimal tokens only.
  Fee-on-transfer quotes are rejected by balance-delta checks; rebasing/paused/blacklist-capable tokens are not supported.
- Not tested live: post-launch trading, tax collection, and dividend
  distribution. Project submitted to the BNB Privacy Hackathon Flap track.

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
for the deployed contracts; source verification is not claimed here.

## Tests

`node test/run-tests.mjs` 16/16, `node test/run-portal-tests.mjs` 6/6,
`node dashboard/test-dashboard.mjs` 15/15, `node test/fuzz-clearing.mjs`
5,000 model + 60 differential auctions, and
`FORK_BLOCK=149161960 node test/run-fork-portal-tests.mjs` 7/7 against
the real Portal (read-only RPC; evidence
`FORK-EVIDENCE-DUAL-QUOTE-2026-12-18.json`).
Funding note: `FUNDING-OPTIONS.md`.
