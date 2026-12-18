// SealedLaunch x Flap Portal wiring test: local simulation against the
// official Portal interface (MockFlapPortal). No network, no deployment.
// Run: node test/run-portal-tests.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let req;
for (const c of [join(root, 'package.json'),
  join(root, '..', 'projects', 'bnb-nym-integrity', 'package.json')]) {
  try { req = createRequire(c); req.resolve('@ethereumjs/vm'); break; }
  catch { req = undefined; }
}
if (!req) throw new Error('@ethereumjs/vm not found; run npm install');
const { createVM } = req('@ethereumjs/vm');
const { createBlock } = req('@ethereumjs/block');
const { Account, createAddressFromString } = req('@ethereumjs/util');
const { keccak_256 } = req('@noble/hashes/sha3.js');

const solc = process.env.SOLC
  || [join(process.env.HOME, '.solcx', 'solc-v0.8.26'), 'solc']
    .find((p) => p === 'solc' || existsSync(p));
execFileSync(solc, ['--bin', '--abi', '--optimize', '--optimize-runs', '200',
  join(root, 'contracts', 'SealedLaunchFactory.sol'),
  join(root, 'test', 'MockFlapPortal.sol'),
  join(root, 'test', 'SealedLaunchMock.sol'),
  '-o', join(root, 'test', 'out'), '--overwrite'], { stdio: 'inherit' });
const bin = (n) => readFileSync(join(root, 'test', 'out', n + '.bin'), 'utf8').trim();

const hex = (b) => Buffer.from(b).toString('hex');
const keccak = (buf) => Buffer.from(keccak_256(buf));
const selector = (sig) => keccak(Buffer.from(sig)).subarray(0, 4);
const word = (v) => Buffer.from(BigInt(v).toString(16).padStart(64, '0'), 'hex');
const addrWord = (a) => word(BigInt(a));
const bytes32 = (b) => Buffer.isBuffer(b) ? b : Buffer.from(b.replace(/^0x/, ''), 'hex');
const encode = (sig, args) => Buffer.concat([selector(sig), ...args]);
const decodeUint = (buf, i = 0) => BigInt('0x' + (hex(buf.subarray(i * 32, i * 32 + 32)) || '0'));
const decodeAddr = (buf, i = 0) => '0x' + hex(buf.subarray(i * 32 + 12, i * 32 + 32));
// Domain-separated commitment: chainId (local VM = 1) + launcher + bid +
// maxPrice + salt + bidder.
const commitment = (launcher, bid, maxPrice, salt, bidder) =>
  keccak(Buffer.concat([word(1), addrWord(launcher), word(bid),
    word(maxPrice), bytes32(salt), addrWord(bidder)]));
// abi.encode(bytes) tail for a bytes argument placed after `headWords` heads
const bytesTail = (data) => Buffer.concat([word(data.length), data,
  Buffer.alloc((32 - (data.length % 32)) % 32)]);
const stringTail = (s) => bytesTail(Buffer.from(s));

const vm = await createVM();
const ETH = 10n ** 18n;
let clock = 1_700_000_000n;
const block = () => createBlock({ header: { timestamp: clock, gasLimit: 100_000_000n, baseFeePerGas: 0n } });
const funded = new Set();
async function fund(addr) {
  if (funded.has(addr)) return;
  funded.add(addr);
  await vm.stateManager.putAccount(createAddressFromString(addr), new Account(0n, 1_000_000n * ETH));
}
async function call(from, to, data, value = 0n) {
  await fund(from);
  const res = await vm.evm.runCall({
    caller: createAddressFromString(from), origin: createAddressFromString(from),
    to: to ? createAddressFromString(to) : undefined,
    data, value, gasLimit: 50_000_000n, block: block(),
  });
  return { ok: !res.execResult.exceptionError, error: res.execResult.exceptionError?.error,
    returnValue: res.execResult.returnValue, created: res.createdAddress?.toString() };
}
const acct = (i) => '0x' + (0x2000 + i).toString(16).padStart(40, '0');
const CREATOR = acct(0), GUARDIAN = acct(1);
const salt = (i) => keccak(Buffer.from('portal-salt-' + i));

let passed = 0, failed = 0;
async function test(name, fn) {
  clock += 10_000n;
  try { await fn(); passed++; console.log('PASS', name); }
  catch (e) { failed++; console.log('FAIL', name, '-', e.message); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };
const assertEq = (a, b, m) => { if (a !== b) throw new Error(`${m}: ${a} != ${b}`); };

// SealedLaunchConfig tuple: 3 strings (dynamic) + 13 static words
function encodeConfig(c) {
  const heads = [], tails = [];
  let offset = 16 * 32;
  for (const s of [c.name, c.symbol, c.meta]) {
    const t = stringTail(s);
    heads.push(word(offset)); tails.push(t); offset += t.length;
  }
  heads.push(addrWord(c.quoteToken), bytes32(c.salt),
    word(c.auctionSupply), word(c.minimumRaise),
    word(c.ticket), word(c.reserve), word(c.cap), word(c.commitDur),
    word(c.revealDur), word(c.buyTax), word(c.sellTax),
    word(c.antiFarmerDuration), word(c.taxDuration));
  return Buffer.concat([...heads, ...tails]);
}

const TICKET = ETH / 50n, FEE = ETH / 1000n; // ticket 0.02, max bid 2
async function setup(overrides = {}) {
  const portal = (await call(CREATOR, null, Buffer.from(bin('MockFlapPortal'), 'hex'))).created;
  const implRes = await call(CREATOR, null, Buffer.from(bin('SealedLaunchFlap'), 'hex'));
  assert(implRes.ok, 'implementation deploy');
  const factoryRes = await call(CREATOR, null, Buffer.concat([
    Buffer.from(bin('SealedLaunchFactory'), 'hex'), addrWord(portal),
    addrWord(GUARDIAN), addrWord(implRes.created)]));
  assert(factoryRes.ok, 'factory deploy');
  const config = {
    name: 'Sealed Launch', symbol: 'SEAL', meta: 'ipfs://seal',
    quoteToken: '0x' + '0'.repeat(40),
    salt: salt(clock), auctionSupply: 1000n * ETH, minimumRaise: ETH / 10n,
    ticket: TICKET, reserve: ETH / 1000n, cap: 400n * ETH,
    commitDur: 100, revealDur: 100, buyTax: 300, sellTax: 500,
    antiFarmerDuration: 86400, taxDuration: 2592000, // 1 day / 30 days
    ...overrides,
  };
  const data = Buffer.concat([word(32), encodeConfig(config)]); // abi.encode(struct) offset
  // Portal.newLauncher(factory, data) with salt-lock fee
  const callData = Buffer.concat([
    selector('newLauncher(address,bytes)'), addrWord(factoryRes.created),
    word(64), bytesTail(data)]);
  const res = await call(CREATOR, portal, callData, FEE);
  if (overrides.expectFail) {
    assert(!res.ok, 'Portal.newLauncher must revert for out-of-bound config');
    return { portal, factory: factoryRes.created, implementation: implRes.created, launcher: null, config,
      commitEnd: clock + 100n, revealEnd: clock + 200n };
  }
  assert(res.ok, 'Portal.newLauncher: ' + res.error);
  return { portal, factory: factoryRes.created, implementation: implRes.created, launcher: decodeAddr(res.returnValue),
    config, commitEnd: clock + 100n, revealEnd: clock + 200n };
}
const view = async (from, to, sig, args = []) => {
  const r = await call(from, to, encode(sig, args));
  assert(r.ok, sig + ' view failed');
  return r.returnValue;
};
async function finalizeAll(launcher) {
  for (let i = 0; i < 20; i++) {
    const r = await call(acct(99), launcher, encode('finalizeBatch(uint256)', [word(50)]));
    assert(r.ok, 'finalizeBatch: ' + r.error);
    if (decodeUint(await view(CREATOR, launcher, 'finalized()')) === 1n) return;
  }
  throw new Error('finalizeBatch did not complete');
}

await test('factory via Portal: launcher created, salt locked by launcher, description valid', async () => {
  const { portal, factory, implementation, launcher, config } = await setup();
  const locker = decodeAddr(await view(CREATOR, portal, 'saltLocker(bytes32)', [bytes32(config.salt)]));
  assertEq(locker, launcher, 'salt locker == launcher');
  const record = decodeAddr(await view(CREATOR, portal, 'getLauncher(address)', [addrWord(launcher)]));
  assertEq(record, factory, 'portal record factory');
  const desc = await view(CREATOR, launcher, 'description()');
  const len = Number(decodeUint(desc, 1));
  const json = JSON.parse(Buffer.from(desc.subarray(64, 64 + len)).toString());
  assertEq(json.name, 'Sealed Launch', 'description name');
  assertEq(json.quoteToken, '0x' + '0'.repeat(40), 'description quoteToken native');
  // Planned pool share at targetRaise/reserve: pool = 0.1/0.001 = 100
  // tokens vs 1000 auction supply => 100/1100 of total.
  assertEq(json.poolTokenRatio, ((100n * ETH) / 1100n).toString(),
    'description poolTokenRatio planned share');
  assert(json.summaryEn.includes('Not anonymous'), 'privacy claim exact in description');
  // Implementation itself is locked against initialization.
  const implInit = await call(CREATOR, implementation,
    Buffer.concat([selector('initialize(address,address,(string,string,string,address,bytes32,uint256,uint256,uint256,uint256,uint256,uint64,uint64,uint16,uint16,uint32,uint32))'), word(0)]));
  assert(!implInit.ok, 'direct initialize on launcher/implementation reverts');
  // direct factory call (not via Portal) must revert
  const direct = await call(CREATOR, factory, Buffer.concat([
    selector('newLauncher(address,bytes)'), addrWord(CREATOR), word(64),
    bytesTail(Buffer.concat([word(32), encodeConfig(config)]))]), FEE);
  assert(!direct.ok, 'factory onlyHub');
});

await test('full flow: auction -> Portal launch -> distribution -> winner claims', async () => {
  const { portal, factory, launcher, commitEnd, revealEnd } = await setup();
  const bids = [
    { who: acct(11), bid: 2n * ETH, maxPrice: 4n * ETH / 1000n },
    { who: acct(12), bid: 1n * ETH, maxPrice: 2n * ETH / 1000n },
    { who: acct(13), bid: 1n * ETH, maxPrice: 1n * ETH / 1000n },
  ];
  for (const [i, b] of bids.entries()) {
    const r = await call(b.who, launcher,
      encode('commit(bytes32)', [commitment(launcher, b.bid, b.maxPrice, salt(i), b.who)]), TICKET);
    assert(r.ok, 'commit');
  }
  clock = commitEnd;
  for (const [i, b] of bids.entries()) {
    const r = await call(b.who, launcher,
      encode('reveal(uint256,uint256,bytes32)', [word(b.bid), word(b.maxPrice), bytes32(salt(i))]), b.bid);
    assert(r.ok, 'reveal');
  }
  clock = revealEnd;
  await finalizeAll(launcher);
  const proceeds = decodeUint(await view(CREATOR, launcher, 'proceeds()'));
  assert(proceeds > 0n, 'proceeds > 0');
  // non-creator cannot trigger launch
  assert(!(await call(acct(99), factory,
    encode('launchAuction(address)', [addrWord(launcher)]))).ok, 'launch creator-gated');
  const launch = await call(CREATOR, factory,
    encode('launchAuction(address)', [addrWord(launcher)]));
  assert(launch.ok, 'launchAuction: ' + launch.error);
  const token = decodeAddr(await view(CREATOR, launcher, 'token()'));
  assert(token !== '0x' + '0'.repeat(40), 'token set');
  assertEq(decodeUint(await view(CREATOR, portal, 'lastPoolQuote()')), proceeds,
    'poolQuote == proceeds');
  assertEq(decodeUint(await view(CREATOR, portal, 'lastCreatorBuyQuote()')), 0n,
    'creatorBuyQuote == 0');
  // Medium 6: declared tax/duration parameters reach the Portal verbatim.
  assertEq(decodeUint(await view(CREATOR, portal, 'lastBuyTaxRate()')), 300n, 'buy tax 300 bps');
  assertEq(decodeUint(await view(CREATOR, portal, 'lastSellTaxRate()')), 500n, 'sell tax 500 bps');
  assertEq(decodeUint(await view(CREATOR, portal, 'lastAntiFarmerDuration()')), 86400n,
    'anti-farmer 1 day');
  assertEq(decodeUint(await view(CREATOR, portal, 'lastTaxDuration()')), 2592000n,
    'tax duration 30 days');
  // REGRESSION (High 1): poolToken derived from proceeds/clearingPrice,
  // so pool opening price == clearing price within rounding tolerance.
  const clearing = decodeUint(await view(CREATOR, launcher, 'clearingPrice()'));
  const poolToken = decodeUint(await view(CREATOR, launcher, 'poolToken()'));
  assertEq(poolToken, (proceeds * ETH) / clearing,
    'poolToken == proceeds * 1e18 / clearingPrice (derived, not preset)');
  const opening = (proceeds * ETH) / poolToken; // wei per whole token
  const diff = opening > clearing ? opening - clearing : clearing - opening;
  // Declared tolerance: poolToken floored => opening >= clearing, gap
  // below 1 part in poolToken; assert relative gap < 1e-12.
  assert(opening >= clearing, 'opening >= clearing (floor rounding)');
  assert(diff * 10n ** 12n < clearing, 'opening == clearing within 1e-12 relative');
  console.log(`  clearing=${clearing} opening=${opening} poolToken=${poolToken}`);
  assertEq(decodeUint(await view(CREATOR, launcher, 'totalSupply()')),
    1000n * ETH + poolToken, 'totalSupply == auctionSupply + derived poolToken');
  // auction supply (1000 tokens) pulled into launcher
  assertEq(decodeUint(await view(CREATOR, token, 'balanceOf(address)', [addrWord(launcher)])),
    1000n * ETH, 'distribution pulled in full');
  // winners claim exactly allocation; double claim reverts
  for (const b of bids) {
    const p = await view(CREATOR, launcher, 'participantOf(address)', [addrWord(b.who)]);
    const alloc = decodeUint(p, 3);
    assert(alloc > 0n, 'allocation > 0');
    assert((await call(b.who, launcher, encode('claimTokens()', []))).ok, 'claimTokens');
    assertEq(decodeUint(await view(CREATOR, token, 'balanceOf(address)', [addrWord(b.who)])),
      alloc, 'claimed == allocation');
    assert(!(await call(b.who, launcher, encode('claimTokens()', []))).ok, 'double claim reverts');
    assert((await call(b.who, launcher, encode('claimRefund()', []))).ok, 'claimRefund');
  }
  // second launch reverts
  assert(!(await call(CREATOR, factory,
    encode('launchAuction(address)', [addrWord(launcher)]))).ok, 'second launch reverts');
});

await test('below minimum raise via Portal: cancelled, full refunds, launch reverts', async () => {
  const { factory, launcher, commitEnd, revealEnd } = await setup();
  // setup() minimumRaise is 0.1 ETH; use a tiny bid so proceeds < minimum.
  // (ticket 0.02 forfeited + payment capped by bid 0.01 at reserve demand)
  const who = acct(21), ghost = acct(22);
  const bid = ETH / 100n, maxPrice = ETH / 1000n;
  assert((await call(who, launcher,
    encode('commit(bytes32)', [commitment(launcher, bid, maxPrice, salt(21), who)]), TICKET)).ok, 'commit');
  assert((await call(ghost, launcher,
    encode('commit(bytes32)', [commitment(launcher, bid, maxPrice, salt(22), ghost)]), TICKET)).ok, 'commit ghost');
  clock = commitEnd;
  assert((await call(who, launcher,
    encode('reveal(uint256,uint256,bytes32)', [word(bid), word(maxPrice), bytes32(salt(21))]), bid)).ok, 'reveal');
  clock = revealEnd;
  await finalizeAll(launcher);
  const proceeds = decodeUint(await view(CREATOR, launcher, 'proceeds()'));
  assert(proceeds < ETH / 10n, 'proceeds below minimumRaise');
  assertEq(decodeUint(await view(CREATOR, launcher, 'cancelled()')), 1n, 'cancelled');
  assert(!(await call(CREATOR, factory,
    encode('launchAuction(address)', [addrWord(launcher)]))).ok, 'launch reverts when cancelled');
  const bal = async (a) =>
    (await vm.stateManager.getAccount(createAddressFromString(a)))?.balance ?? 0n;
  let before = await bal(who);
  assert((await call(who, launcher, encode('claimRefund()', []))).ok, 'full refund');
  assertEq((await bal(who)) - before, bid + TICKET, 'revealed refund = bid + ticket');
  before = await bal(ghost);
  assert((await call(ghost, launcher, encode('claimRefund()', []))).ok, 'ghost refund');
  assertEq((await bal(ghost)) - before, TICKET, 'non-revealed refund = ticket');
  assertEq(await bal(launcher), 0n, 'launcher drained; creator locked nothing');
});

await test('Medium 6: tax/duration config bounds enforced at creation', async () => {
  const bad = [
    ['buy tax 1001 bps', { buyTax: 1001 }],
    ['sell tax 1001 bps', { sellTax: 1001 }],
    ['anti-farmer 7 days + 1s', { antiFarmerDuration: 7 * 86400 + 1 }],
    ['tax duration 90 days + 1s', { taxDuration: 90 * 86400 + 1 }],
    ['tax set but duration zero', { taxDuration: 0 }],
    ['empty token name', { name: '' }],
    ['control character in symbol', { symbol: 'SE\x01AL' }],
  ];
  for (const [label, over] of bad) {
    await setup({ ...over, expectFail: true });
    console.log('  rejected:', label);
  }
  // Boundary values themselves are accepted.
  const okSetup = await setup({
    buyTax: 1000, sellTax: 1000,
    antiFarmerDuration: 7 * 86400, taxDuration: 90 * 86400,
  });
  assert(okSetup.launcher, 'boundary tax config accepted');
  assertEq(decodeUint(await view(CREATOR, okSetup.launcher, 'buyTaxRate()')), 1000n,
    'buy tax at bound stored');
  assertEq(decodeUint(await view(CREATOR, okSetup.launcher, 'taxDuration()')),
    BigInt(90 * 86400), 'tax duration at bound stored');
});

await test('ERC20 quote via Portal: full flow, allowance zero, description quote', async () => {
  // Deploy a plain 18-decimal quote token (MockToken) and enable it.
  const quoteRes = await call(CREATOR, null, Buffer.concat([
    Buffer.from(bin('MockToken'), 'hex'), word(1_000_000n * ETH)]));
  assert(quoteRes.ok, 'quote token deploy');
  const quote = quoteRes.created;
  // First setup with the quote NOT enabled must revert at creation.
  const { portal, factory, launcher, commitEnd, revealEnd } = await setup({
    quoteToken: quote, expectFail: true,
  });
  assertEq(launcher, null, 'disabled quote pair rejected at creation');
  // Enable on the same mock Portal/factory, then newLauncher.
  assert((await call(CREATOR, portal,
    encode('setQuoteEnabled(address,bool)', [addrWord(quote), word(1)]))).ok, 'enable quote');
  const config = {
    name: 'Sealed Launch', symbol: 'SEAL', meta: 'ipfs://seal',
    quoteToken: quote, salt: salt(clock + 7n),
    auctionSupply: 1000n * ETH, minimumRaise: ETH / 10n,
    ticket: TICKET, reserve: ETH / 1000n, cap: 400n * ETH,
    commitDur: 100, revealDur: 100, buyTax: 300, sellTax: 500,
    antiFarmerDuration: 86400, taxDuration: 2592000,
  };
  const data = Buffer.concat([word(32), encodeConfig(config)]);
  const nl = await call(CREATOR, portal, Buffer.concat([
    selector('newLauncher(address,bytes)'), addrWord(factory),
    word(64), bytesTail(data)]), FEE);
  assert(nl.ok, 'ERC20 newLauncher: ' + nl.error);
  const ercLauncher = decodeAddr(nl.returnValue);
  const desc = await view(CREATOR, ercLauncher, 'description()');
  const dlen = Number(decodeUint(desc, 1));
  const json = JSON.parse(Buffer.from(desc.subarray(64, 64 + dlen)).toString());
  assertEq(json.quoteToken, quote.toLowerCase(), 'description quoteToken actual');
  const cEnd = clock + 100n, rEnd = clock + 200n;
  void commitEnd; void revealEnd;
  const bids = [
    { who: acct(31), bid: 2n * ETH, maxPrice: 4n * ETH / 1000n },
    { who: acct(32), bid: 1n * ETH, maxPrice: 2n * ETH / 1000n },
    { who: acct(33), bid: 1n * ETH, maxPrice: 1n * ETH / 1000n },
  ];
  for (const [i, b] of bids.entries()) {
    assert((await call(CREATOR, quote,
      encode('transfer(address,uint256)', [addrWord(b.who), word(b.bid + TICKET)]))).ok, 'fund bidder');
    assert((await call(b.who, quote,
      encode('approve(address,uint256)', [addrWord(ercLauncher), word(TICKET)]))).ok, 'approve ticket');
    assert((await call(b.who, ercLauncher,
      encode('commit(bytes32)', [commitment(ercLauncher, b.bid, b.maxPrice, salt(i), b.who)]), 0n)).ok,
      'erc20 commit');
  }
  clock = cEnd;
  for (const [i, b] of bids.entries()) {
    assert((await call(b.who, quote,
      encode('approve(address,uint256)', [addrWord(ercLauncher), word(b.bid)]))).ok, 'approve bid');
    assert((await call(b.who, ercLauncher,
      encode('reveal(uint256,uint256,bytes32)', [word(b.bid), word(b.maxPrice), bytes32(salt(i))]), 0n)).ok,
      'erc20 reveal');
  }
  clock = rEnd;
  await finalizeAll(ercLauncher);
  const proceeds = decodeUint(await view(CREATOR, ercLauncher, 'proceeds()'));
  assert(proceeds > 0n, 'erc20 proceeds > 0');
  const launch = await call(CREATOR, factory,
    encode('launchAuction(address)', [addrWord(ercLauncher)]));
  assert(launch.ok, 'erc20 launchAuction: ' + launch.error);
  assertEq(decodeAddr(await view(CREATOR, portal, 'lastQuoteToken()')), quote,
    'Portal received ERC20 quoteToken');
  assertEq(decodeUint(await view(CREATOR, portal, 'lastPoolQuote()')), proceeds,
    'poolQuote == proceeds (ERC20)');
  assertEq(decodeUint(await view(CREATOR, portal, 'lastCreatorBuyQuote()')), 0n,
    'creatorBuyQuote == 0 (ERC20)');
  assertEq(decodeUint(await view(CREATOR, quote, 'balanceOf(address)', [addrWord(portal)])),
    proceeds, 'Portal pulled exactly proceeds');
  assertEq(decodeUint(await view(CREATOR, quote, 'allowance(address,address)',
    [addrWord(ercLauncher), addrWord(portal)])), 0n,
    'launcher->Portal allowance back to zero after launch');
  const clearing = decodeUint(await view(CREATOR, ercLauncher, 'clearingPrice()'));
  const poolToken = decodeUint(await view(CREATOR, ercLauncher, 'poolToken()'));
  assertEq(poolToken, (proceeds * ETH) / clearing, 'poolToken derived (ERC20)');
  const token = decodeAddr(await view(CREATOR, ercLauncher, 'token()'));
  assertEq(decodeUint(await view(CREATOR, token, 'balanceOf(address)', [addrWord(ercLauncher)])),
    1000n * ETH, 'distribution pulled in full (ERC20)');
  for (const b of bids) {
    const p = await view(CREATOR, ercLauncher, 'participantOf(address)', [addrWord(b.who)]);
    const alloc = decodeUint(p, 3);
    assert((await call(b.who, ercLauncher, encode('claimTokens()', []))).ok, 'claimTokens');
    assertEq(decodeUint(await view(CREATOR, token, 'balanceOf(address)', [addrWord(b.who)])),
      alloc, 'claimed == allocation (ERC20)');
    assert((await call(b.who, ercLauncher, encode('claimRefund()', []))).ok, 'erc20 claimRefund');
  }
  // Quote balance left in launcher: only unclaimed refunds are gone;
  // proceeds went to Portal, refunds to bidders.
  assertEq(decodeUint(await view(CREATOR, quote, 'balanceOf(address)', [addrWord(ercLauncher)])),
    0n, 'launcher quote drained after refunds + launch');
});

await test('ERC20 quote via Portal: creation-disabled and wrong decimals rejected', async () => {
  const quoteRes = await call(CREATOR, null, Buffer.concat([
    Buffer.from(bin('MockToken'), 'hex'), word(1_000_000n * ETH)]));
  const quote = quoteRes.created;
  const { portal, factory } = await setup({ quoteToken: quote, expectFail: true });
  assert((await call(CREATOR, portal,
    encode('setQuoteEnabled(address,bool)', [addrWord(quote), word(1)]))).ok, 'enable');
  assert((await call(CREATOR, portal,
    encode('setQuoteDisabled(address,bool)', [addrWord(quote), word(1)]))).ok, 'disable creation');
  const mkData = (quoteToken) => Buffer.concat([word(32), encodeConfig({
    name: 'Sealed Launch', symbol: 'SEAL', meta: 'ipfs://seal',
    quoteToken, salt: salt(clock + 11n),
    auctionSupply: 1000n * ETH, minimumRaise: ETH / 10n,
    ticket: TICKET, reserve: ETH / 1000n, cap: 400n * ETH,
    commitDur: 100, revealDur: 100, buyTax: 300, sellTax: 500,
    antiFarmerDuration: 86400, taxDuration: 2592000,
  })]);
  const disabledTry = await call(CREATOR, portal, Buffer.concat([
    selector('newLauncher(address,bytes)'), addrWord(factory),
    word(64), bytesTail(mkData(quote))]), FEE);
  assert(!disabledTry.ok, 'creation-disabled quote rejected even when pair enabled');
  // 6-decimal quote: enabled on Portal but rejected by the Launcher.
  const badRes = await call(CREATOR, null, Buffer.concat([
    Buffer.from(bin('MockQuoteToken'), 'hex'), word(6), word(0)]));
  assert(badRes.ok, 'bad-decimals token deploy');
  const badQuote = badRes.created;
  assert((await call(CREATOR, portal,
    encode('setQuoteEnabled(address,bool)', [addrWord(badQuote), word(1)]))).ok, 'enable bad');
  const badTry = await call(CREATOR, portal, Buffer.concat([
    selector('newLauncher(address,bytes)'), addrWord(factory),
    word(64), bytesTail(mkData(badQuote))]), FEE);
  assert(!badTry.ok, '6-decimal quote rejected at creation');
  console.log('  rejected: creation-disabled quote; 6-decimal quote');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
