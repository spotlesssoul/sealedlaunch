// SealedLaunch BSC Testnet (chain 97) deploy + auction demo, end-to-end.
// Reads testnet-only keys from ../.env.testnet (gitignored, chmod 600).
// Secrets are never printed. Resumable: public state in
// ../deployments/bsc-testnet.json; each step checks onchain state first.
//
// Flow: deploy SealedLaunchFlap implementation + SealedLaunchFactory
// -> Portal.newLauncher (salt fee 0.005 tBNB) -> mint Flap test USD to
// 3 bidders + fund bidder gas -> approve/commit -> approve/reveal ->
// finalizeBatch xN -> factory.launchAuction -> claimTokens +
// claimRefund per bidder -> claimLeftover. Dual-quote demo: quote is
// Flap's BSC testnet test USD (mintable, no value); proceeds 3,000
// test USD meet the Portal creation floor ($1,500) and graduation
// floor ($3,000) at the derived 50% pool ratio. tBNB is gas + salt
// fee only. Native-BNB mode remains supported by the contracts but
// is not the demo path.
// Bidder salts are fresh 32-byte CSPRNG values persisted only in
// ../deployments/.salts.local.json (gitignored, chmod 600) so the run
// is resumable without ever publishing a salt before reveal.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let req;
for (const c of [join(root, 'package.json'),
  join(root, '..', 'projects', 'bnb-nym-integrity', 'package.json')]) {
  try { req = createRequire(c); req.resolve('viem'); break; }
  catch { req = undefined; }
}
if (!req) throw new Error('viem not found (local or sibling project)');
const viem = req('viem');
const { createPublicClient, createWalletClient, http, parseAbi, parseEther,
  formatEther, encodeAbiParameters, keccak256, toBytes, getContractAddress } = viem;
const { privateKeyToAccount } = req('viem/accounts');

const RPC = process.env.BSC_TESTNET_RPC || 'https://bsc-testnet-rpc.publicnode.com';
const chain = { id: 97, name: 'BNB Smart Chain Testnet',
  nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http() });

const PORTAL = '0x000042108465206185A077Edc3F3fd2b49060000';
const GUARDIAN = '0x00004d58290854c5E9880F4b5B1993c6Ad8b0000'; // per factory NatSpec (official LaunchVaultAddresses)
const TEST_USD = '0x190C989D5665a0e404B444b53CAE9AbCfb600157'; // Flap testnet USD, 18 decimals, mintable
// Vanity salt mined 2026-12-18. Prediction formula verified against 3 live
// FlapSaltLocked events: CREATE2(from=Portal, salt, EIP-1167 init code to
// FlapDirectTaxToken impl 0x7777c57ff7dc441c1715b2e36fa581c48b782222).
const SALT = '0xfab3e94ad57370fb83b03425758517fd61457ab21cc2ea61abdc1f6b74bbb5e4';
const TOKEN_IMPL = '0x7777c57ff7dc441c1715b2e36fa581c48b782222';
const predictedToken = getContractAddress({ from: PORTAL, salt: toBytes(SALT),
  bytecode: '0x3d602d80600a3d3981f3363d3d373d3d3d363d73' +
    TOKEN_IMPL.slice(2).toLowerCase() + '5af43d82803e903d91602b57fd5bf3',
  opcode: 'CREATE2' });

const CONFIG = {
  name: 'Sealed Launch', symbol: 'SEAL', meta: '', quoteToken: TEST_USD,
  salt: SALT,
  auctionSupply: parseEther('240000'), minimumRaise: parseEther('3000'),
  // Ticket 20 test USD: revealed bids capped at 100x ticket = 2,000
  // (last-revealer abort bound), so every demo bid is inside the bound.
  ticketDeposit: parseEther('20'), reservePrice: 12_500_000_000_000_000n, // 0.0125 USD/token
  capPerAddress: parseEther('80000'),
  commitDuration: 180n, revealDuration: 180n, buyTaxRate: 300, sellTaxRate: 500,
  antiFarmerDuration: 86400, taxDuration: 2592000, // 1 day / 30 days, declared
};
// Demand at the reserve is capped at 80k per bidder = 240k supply, so
// clearing is exactly the reserve 0.0125; payments = 3 x 1,000 =
// 3,000 test USD proceeds. poolToken derived = 240k, total supply
// 480k (50% pool), pool opens at the clearing price. Creation floor
// $1,500 and graduation floor $3,000 both met. Bids total 3,670 +
// tickets 60; refunds return 730 test USD.
const BIDS = [
  { role: 'BIDDER1', bid: parseEther('1470'), maxPrice: 20_000_000_000_000_000n },
  { role: 'BIDDER2', bid: parseEther('1200'), maxPrice: 18_000_000_000_000_000n },
  { role: 'BIDDER3', bid: parseEther('1000'), maxPrice: 15_000_000_000_000_000n },
];
// tBNB only: salt fee 0.005 + bidder gas 3 x 0.01 + deploy/launch gas.
const REQUIRED_DEPLOYER = parseEther('0.05');

// --- env (never log values) ---
const env = {};
for (const line of readFileSync(join(root, '.env.testnet'), 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.+)$/); if (m) env[m[1]] = m[2].trim();
}
const account = (role) => privateKeyToAccount(env[role + '_PRIVATE_KEY']);
const deployer = account('DEPLOYER');
const wallet = (acct) => createWalletClient({ account: acct, chain, transport: http() });

// --- state ---
const statePath = join(root, 'deployments', 'bsc-testnet.json');
mkdirSync(dirname(statePath), { recursive: true });
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
state.chainId = 97; state.portal = PORTAL; state.deployer = deployer.address;
state.quoteToken = TEST_USD; state.quoteMode = 'ERC20_TEST_USD';
state.salt = SALT; state.predictedToken = predictedToken;
state.bidders = BIDS.map((b) => account(b.role).address);
const save = () => writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n');
state.txs = state.txs || {};

async function send(label, acct, tx) {
  if (state.txs[label]) { console.log(label, 'already sent', state.txs[label]); return state.txs[label]; }
  const hash = await wallet(acct).sendTransaction(tx);
  console.log(label, 'tx', hash);
  const rcpt = await pub.waitForTransactionReceipt({ hash });
  if (rcpt.status !== 'success') throw new Error(label + ' reverted: ' + hash);
  state.txs[label] = hash; save();
  console.log(label, 'mined block', rcpt.blockNumber.toString(), 'gasUsed', rcpt.gasUsed.toString());
  return hash;
}
const read = (address, abi, functionName, args = []) =>
  pub.readContract({ address, abi, functionName, args });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(ts, what) {
  for (;;) {
    const blk = await pub.getBlock();
    if (blk.timestamp >= ts) return;
    console.log('waiting for', what, Number(ts - blk.timestamp), 's');
    await sleep(Math.min(30_000, Number(ts - blk.timestamp) * 1000 + 2000));
  }
}

// --- compile ---
const solc = process.env.SOLC
  || [join(process.env.HOME, '.solcx', 'solc-v0.8.26'), 'solc']
    .find((p) => p === 'solc' || existsSync(p));
execFileSync(solc, ['--bin', '--abi', '--optimize', '--optimize-runs', '200',
  join(root, 'contracts', 'SealedLaunchFactory.sol'),
  '-o', join(root, 'test', 'out'), '--overwrite'], { stdio: 'inherit' });
const factoryBin = '0x' + readFileSync(join(root, 'test', 'out', 'SealedLaunchFactory.bin'), 'utf8').trim();
const implBin = '0x' + readFileSync(join(root, 'test', 'out', 'SealedLaunchFlap.bin'), 'utf8').trim();
const factoryAbi = JSON.parse(readFileSync(join(root, 'test', 'out', 'SealedLaunchFactory.abi'), 'utf8'));
const launcherAbi = JSON.parse(readFileSync(join(root, 'test', 'out', 'SealedLaunchFlap.abi'), 'utf8'));
const portalAbi = parseAbi([
  'function SALT_LOCK_FEE() view returns (uint256)',
  'function newLauncher(address launcherFactory, bytes data) payable returns (address)',
  'function getSaltLock(bytes32) view returns (address,uint8,bool)',
  'function getLauncher(address) view returns ((address launcherFactory))',
  'function launchQuoteConfig(uint8,address) view returns (bool,uint256)',
  'function quoteTokenCreationDisabled(address) view returns (bool)',
  'event FlapNewLauncherCreated(address launcher, address launcherFactory, address creator, string description)',
]);
const quoteAbi = parseAbi([
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function mint(address,uint256)',
  'function approve(address,uint256) returns (bool)',
]);

// --- preflight ---
console.log('deployer', deployer.address);
console.log('predicted token', predictedToken);
const bal = await pub.getBalance({ address: deployer.address });
console.log('deployer balance', formatEther(bal), 'tBNB; required', formatEther(REQUIRED_DEPLOYER));
const fee = await read(PORTAL, portalAbi, 'SALT_LOCK_FEE');
console.log('SALT_LOCK_FEE', formatEther(fee), 'tBNB');
const lock = await read(PORTAL, portalAbi, 'getSaltLock', [SALT]);
console.log('salt lock locker', lock[0], 'used', lock[2]);
if (!state.launcher && lock[0] !== '0x0000000000000000000000000000000000000000') {
  throw new Error('salt already locked by ' + lock[0] + ' but no launcher in state; re-mine salt');
}
const quoteCfg = await read(PORTAL, portalAbi, 'launchQuoteConfig', [0, TEST_USD]);
const quoteDisabled = await read(PORTAL, portalAbi, 'quoteTokenCreationDisabled', [TEST_USD]);
const quoteDecimals = await read(TEST_USD, quoteAbi, 'decimals');
console.log('test USD quote enabled', quoteCfg[0], 'priceUsd', formatEther(quoteCfg[1]),
  'creationDisabled', quoteDisabled, 'decimals', quoteDecimals);
if (!quoteCfg[0] || quoteDisabled || quoteDecimals !== 18) {
  throw new Error('test USD quote pair not usable on Portal');
}
if (bal < REQUIRED_DEPLOYER && !state.factory) {
  state.status = 'BLOCKED_GAS';
  state.requiredDeployerTbnb = formatEther(REQUIRED_DEPLOYER);
  state.deployerBalanceTbnb = formatEther(bal);
  save();
  console.error('BLOCKED: fund deployer ' + deployer.address + ' with >= ' +
    formatEther(REQUIRED_DEPLOYER) + ' tBNB on BSC testnet (chain 97), then re-run.');
  process.exit(2);
}

// 1. implementation + factory (EIP-1167 clones per launcher)
if (!state.implementation) {
  const hash = await send('deployImplementation', deployer, { data: implBin });
  const rcpt = await pub.getTransactionReceipt({ hash });
  state.implementation = rcpt.contractAddress; save();
}
console.log('implementation', state.implementation);
if (!state.factory) {
  const data = factoryBin + encodeAbiParameters(
    [{ type: 'address' }, { type: 'address' }, { type: 'address' }],
    [PORTAL, GUARDIAN, state.implementation]).slice(2);
  const hash = await send('deployFactory', deployer, { data });
  const rcpt = await pub.getTransactionReceipt({ hash });
  state.factory = rcpt.contractAddress; save();
}
console.log('factory', state.factory);

// 2. launcher via Portal (forwards salt fee; launcher locks its own salt)
if (!state.launcher) {
  const configData = encodeAbiParameters([{
    type: 'tuple', components: [
      { name: 'name', type: 'string' }, { name: 'symbol', type: 'string' },
      { name: 'meta', type: 'string' }, { name: 'quoteToken', type: 'address' },
      { name: 'salt', type: 'bytes32' },
      { name: 'auctionSupply', type: 'uint256' }, { name: 'minimumRaise', type: 'uint256' },
      { name: 'ticketDeposit', type: 'uint256' }, { name: 'reservePrice', type: 'uint256' },
      { name: 'capPerAddress', type: 'uint256' }, { name: 'commitDuration', type: 'uint64' },
      { name: 'revealDuration', type: 'uint64' }, { name: 'buyTaxRate', type: 'uint16' },
      { name: 'sellTaxRate', type: 'uint16' },
      { name: 'antiFarmerDuration', type: 'uint32' },
      { name: 'taxDuration', type: 'uint32' }] }], [CONFIG]);
  const { request, result } = await pub.simulateContract({
    account: deployer, address: PORTAL, abi: portalAbi, functionName: 'newLauncher',
    args: [state.factory, configData], value: fee });
  state.launcher = result; save();
  console.log('launcher (simulated)', result);
  const hash = await wallet(deployer).writeContract(request);
  console.log('newLauncher tx', hash);
  const rcpt = await pub.waitForTransactionReceipt({ hash });
  if (rcpt.status !== 'success') throw new Error('newLauncher reverted');
  state.txs.newLauncher = hash; save();
}
const launcher = state.launcher;
console.log('launcher', launcher);
const commitEnd = await read(launcher, launcherAbi, 'commitEnd');
const revealEnd = await read(launcher, launcherAbi, 'revealEnd');
console.log('commitEnd', commitEnd.toString(), 'revealEnd', revealEnd.toString());

// Bidder salts: CSPRNG, persisted locally only (never in state JSON).
const saltsPath = join(root, 'deployments', '.salts.local.json');
const salts = existsSync(saltsPath) ? JSON.parse(readFileSync(saltsPath, 'utf8')) : {};
function bidderSalt(role) {
  if (!salts[role] && state.txs['commit-' + role]) {
    throw new Error('commit already sent for ' + role +
      ' but its salt file is missing; refusing to generate a new salt');
  }
  if (!salts[role]) {
    salts[role] = '0x' + randomBytes(32).toString('hex');
    writeFileSync(saltsPath, JSON.stringify(salts, null, 2) + '\n', { mode: 0o600 });
    chmodSync(saltsPath, 0o600);
  }
  return salts[role];
}

// 3. fund bidder gas + mint test USD + approve ticket + commit
for (const b of BIDS) {
  const acct = account(b.role);
  const gasNeed = parseEther('0.01');
  const bb = await pub.getBalance({ address: acct.address });
  const p = await read(launcher, launcherAbi, 'participantOf', [acct.address]);
  if (p[0] === '0x' + '0'.repeat(64) && bb < gasNeed) {
    await send('fundGas-' + b.role, deployer, { to: acct.address, value: gasNeed - bb });
  }
  if (p[0] === '0x' + '0'.repeat(64)) {
    const qbal = await read(TEST_USD, quoteAbi, 'balanceOf', [acct.address]);
    const qneed = b.bid + CONFIG.ticketDeposit;
    if (qbal < qneed) {
      const { request } = await pub.simulateContract({ account: acct, address: TEST_USD,
        abi: quoteAbi, functionName: 'mint', args: [acct.address, qneed - qbal] });
      const hash = await wallet(acct).writeContract(request);
      await pub.waitForTransactionReceipt({ hash });
      state.txs['mintQuote-' + b.role] = hash; save();
      console.log('mint test USD', b.role, hash);
    }
    const allow = await read(TEST_USD, quoteAbi, 'allowance', [acct.address, launcher]);
    if (allow < CONFIG.ticketDeposit) {
      const { request } = await pub.simulateContract({ account: acct, address: TEST_USD,
        abi: quoteAbi, functionName: 'approve', args: [launcher, CONFIG.ticketDeposit] });
      const hash = await wallet(acct).writeContract(request);
      await pub.waitForTransactionReceipt({ hash });
      state.txs['approveTicket-' + b.role] = hash; save();
      console.log('approve ticket', b.role, hash);
    }
  }
  if (p[0] === '0x' + '0'.repeat(64)) {
    const salt = bidderSalt(b.role);
    // Domain-separated: chainId + launcher + bid + maxPrice + salt + bidder.
    const commitment = keccak256(encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'address' }, { type: 'uint256' },
       { type: 'uint256' }, { type: 'bytes32' }, { type: 'address' }],
      [97n, launcher, b.bid, b.maxPrice, salt, acct.address]));
    const { request } = await pub.simulateContract({ account: acct, address: launcher,
      abi: launcherAbi, functionName: 'commit', args: [commitment] });
    const hash = await wallet(acct).writeContract(request);
    const rcpt = await pub.waitForTransactionReceipt({ hash });
    if (rcpt.status !== 'success') throw new Error('commit reverted ' + b.role);
    state.txs['commit-' + b.role] = hash; save();
    console.log('commit', b.role, hash);
  }
}

// 4. reveal
await waitUntil(commitEnd, 'commitEnd');
for (const b of BIDS) {
  const acct = account(b.role);
  const p = await read(launcher, launcherAbi, 'participantOf', [acct.address]);
  if (!p[5]) {
    const salt = bidderSalt(b.role);
    // Approve the bid only now (reveal phase) so the exact-bid
    // allowance cannot leak the bid during commit.
    const allow = await read(TEST_USD, quoteAbi, 'allowance', [acct.address, launcher]);
    if (allow < b.bid) {
      const { request: approveReq } = await pub.simulateContract({ account: acct,
        address: TEST_USD, abi: quoteAbi, functionName: 'approve',
        args: [launcher, b.bid] });
      const approveHash = await wallet(acct).writeContract(approveReq);
      await pub.waitForTransactionReceipt({ hash: approveHash });
      state.txs['approveBid-' + b.role] = approveHash; save();
      console.log('approve bid', b.role, approveHash);
    }
    const { request } = await pub.simulateContract({ account: acct, address: launcher,
      abi: launcherAbi, functionName: 'reveal', args: [b.bid, b.maxPrice, salt] });
    const hash = await wallet(acct).writeContract(request);
    const rcpt = await pub.waitForTransactionReceipt({ hash });
    if (rcpt.status !== 'success') throw new Error('reveal reverted ' + b.role);
    state.txs['reveal-' + b.role] = hash; save();
    console.log('reveal', b.role, hash);
  }
}

// 5. finalize in bounded batches (<= 50 participants per call)
await waitUntil(revealEnd, 'revealEnd');
for (let batch = 0; !(await read(launcher, launcherAbi, 'finalized')); batch++) {
  const { request } = await pub.simulateContract({ account: deployer, address: launcher,
    abi: launcherAbi, functionName: 'finalizeBatch', args: [50n] });
  const hash = await wallet(deployer).writeContract(request);
  const rcpt = await pub.waitForTransactionReceipt({ hash });
  if (rcpt.status !== 'success') throw new Error('finalizeBatch reverted');
  state.txs['finalizeBatch-' + batch] = hash; save();
  console.log('finalizeBatch', batch, hash, 'gasUsed', rcpt.gasUsed.toString());
}
state.clearingPrice = (await read(launcher, launcherAbi, 'clearingPrice')).toString();
state.proceeds = formatEther(await read(launcher, launcherAbi, 'proceeds'));
state.totalAllocated = formatEther(await read(launcher, launcherAbi, 'totalAllocated'));
console.log('clearingPrice', state.clearingPrice, 'proceeds', state.proceeds, 'test USD');
save();

// 6. launch via factory (creator-gated)
if (!(await read(launcher, launcherAbi, 'launched'))) {
  const { request } = await pub.simulateContract({ account: deployer, address: state.factory,
    abi: factoryAbi, functionName: 'launchAuction', args: [launcher] });
  const hash = await wallet(deployer).writeContract(request);
  const rcpt = await pub.waitForTransactionReceipt({ hash });
  if (rcpt.status !== 'success') throw new Error('launch reverted');
  state.txs.launch = hash; save();
  console.log('launch tx', hash);
}
state.token = await read(launcher, launcherAbi, 'token');
state.pool = await read(launcher, launcherAbi, 'pool');
console.log('token', state.token, 'pool', state.pool);
if (state.token.toLowerCase() !== predictedToken.toLowerCase()) {
  throw new Error('token != predicted');
}
save();

// 7. claims + refunds + leftover
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)',
  'function totalSupply() view returns (uint256)']);
for (const b of BIDS) {
  const acct = account(b.role);
  const p = await read(launcher, launcherAbi, 'participantOf', [acct.address]);
  console.log(b.role, 'allocation', formatEther(p[3]), 'payment', formatEther(p[4]));
  if ((await read(state.token, erc20, 'balanceOf', [acct.address])) === 0n && p[3] > 0n) {
    const { request } = await pub.simulateContract({ account: acct, address: launcher,
      abi: launcherAbi, functionName: 'claimTokens' });
    const hash = await wallet(acct).writeContract(request);
    await pub.waitForTransactionReceipt({ hash });
    state.txs['claimTokens-' + b.role] = hash; save();
    console.log('claimTokens', b.role, hash);
  }
  if (!p[6]) {
    const { request } = await pub.simulateContract({ account: acct, address: launcher,
      abi: launcherAbi, functionName: 'claimRefund' });
    const hash = await wallet(acct).writeContract(request);
    await pub.waitForTransactionReceipt({ hash });
    state.txs['claimRefund-' + b.role] = hash; save();
    console.log('claimRefund', b.role, hash);
  }
}
if (!(await read(launcher, launcherAbi, 'leftoverClaimed'))) {
  const { request } = await pub.simulateContract({ account: deployer, address: launcher,
    abi: launcherAbi, functionName: 'claimLeftover' });
  const hash = await wallet(deployer).writeContract(request);
  await pub.waitForTransactionReceipt({ hash });
  state.txs.claimLeftover = hash; save();
}

// 8. pool / LP record
const pairAbi = parseAbi(['function token0() view returns (address)',
  'function token1() view returns (address)',
  'function getReserves() view returns (uint112,uint112,uint32)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)']);
state.poolToken0 = await read(state.pool, pairAbi, 'token0');
state.poolToken1 = await read(state.pool, pairAbi, 'token1');
const reserves = await read(state.pool, pairAbi, 'getReserves');
state.poolReserves = [reserves[0].toString(), reserves[1].toString()];
state.lpTotalSupply = (await read(state.pool, pairAbi, 'totalSupply')).toString();
state.lpBalanceDead = (await read(state.pool, pairAbi, 'balanceOf',
  ['0x000000000000000000000000000000000000dEaD'])).toString();
state.lpBalanceZero = (await read(state.pool, pairAbi, 'balanceOf',
  ['0x0000000000000000000000000000000000000000'])).toString();
state.status = 'DEPLOYED_DEMO_COMPLETE';
save();
console.log(JSON.stringify(state, null, 2));
