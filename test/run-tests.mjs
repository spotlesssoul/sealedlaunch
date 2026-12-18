// SealedLaunch local test harness: solc + @ethereumjs/vm (no network,
// no deployment). Run: node test/run-tests.mjs
//
// Dependency resolution: tries this project's node_modules first, then the
// sibling workspace project that already vendors @ethereumjs/* and
// @noble/hashes, so the suite runs offline. `npm install` (see
// package.json) makes it self-contained.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const candidates = [
  join(root, 'package.json'),
  join(root, '..', 'projects', 'bnb-nym-integrity', 'package.json'),
];
let req;
for (const c of candidates) {
  try {
    req = createRequire(c);
    req.resolve('@ethereumjs/vm');
    break;
  } catch { req = undefined; }
}
if (!req) throw new Error('@ethereumjs/vm not found; run npm install');
const { createVM } = req('@ethereumjs/vm');
const { createBlock } = req('@ethereumjs/block');
const { Account, createAddressFromString } = req('@ethereumjs/util');
const { keccak_256 } = req('@noble/hashes/sha3.js');

// ---------- compile ----------
const solc = process.env.SOLC
  || [join(process.env.HOME, '.solcx', 'solc-v0.8.26'), 'solc']
    .find((p) => p === 'solc' || existsSync(p));
execFileSync(solc, [
  '--bin', '--abi', '--optimize', '--optimize-runs', '200',
  join(root, 'test', 'SealedLaunchMock.sol'),
  '-o', join(root, 'test', 'out'), '--overwrite',
], { stdio: 'inherit' });
const bytecode = readFileSync(join(root, 'test', 'out', 'SealedLaunchMock.bin'), 'utf8').trim();
const receiverBytecode = readFileSync(join(root, 'test', 'out', 'RefundReceiver.bin'), 'utf8').trim();
const quoteBytecode = readFileSync(join(root, 'test', 'out', 'MockQuoteToken.bin'), 'utf8').trim();

// ---------- tiny ABI helpers ----------
const hex = (b) => Buffer.from(b).toString('hex');
const keccak = (buf) => Buffer.from(keccak_256(buf));
const selector = (sig) => keccak(Buffer.from(sig)).subarray(0, 4);
const word = (v) => Buffer.from(BigInt(v).toString(16).padStart(64, '0'), 'hex');
const addrWord = (a) => word(BigInt(a));
const bytes32 = (b) => (Buffer.isBuffer(b) ? b : Buffer.from(b.replace(/^0x/, ''), 'hex'));
const encode = (sig, args) => Buffer.concat([selector(sig), ...args]);
const decodeUint = (buf, i = 0) => BigInt('0x' + (hex(buf.subarray(i * 32, i * 32 + 32)) || '0'));
// Domain-separated commitment (Medium 5): chainId + launcher + bid +
// maxPrice + salt + bidder. The local VM chainId is 1.
const CHAIN_ID = 1n;
const commitment = (auction, bid, maxPrice, salt, bidder) =>
  keccak(Buffer.concat([word(CHAIN_ID), addrWord(auction), word(bid),
    word(maxPrice), bytes32(salt), addrWord(bidder)]));

// ---------- VM ----------
const vm = await createVM();
const ETH = 10n ** 18n;
let clock = 1_700_000_000n;
const block = () => createBlock({
  header: { timestamp: clock, gasLimit: 100_000_000n, baseFeePerGas: 0n },
});
const funded = new Set();
async function fund(addr) {
  if (funded.has(addr)) return;
  funded.add(addr);
  await vm.stateManager.putAccount(
    createAddressFromString(addr), new Account(0n, 1_000_000n * ETH));
}
async function call(from, to, data, value = 0n) {
  await fund(from);
  const res = await vm.evm.runCall({
    caller: createAddressFromString(from),
    origin: createAddressFromString(from),
    to: to ? createAddressFromString(to) : undefined,
    data, value, gasLimit: 50_000_000n, block: block(),
  });
  return {
    ok: !res.execResult.exceptionError,
    error: res.execResult.exceptionError?.error,
    returnValue: res.execResult.returnValue,
    gasUsed: res.execResult.executionGasUsed,
    created: res.createdAddress?.toString(),
  };
}
const balance = async (addr) =>
  (await vm.stateManager.getAccount(createAddressFromString(addr)))?.balance ?? 0n;

const acct = (i) => '0x' + (0x1000 + i).toString(16).padStart(40, '0');
const CREATOR = acct(0);
const salt = (i) => keccak(Buffer.from('salt-' + i));

// ticket 0.02 => max bid = 100x ticket = 2 ETH
async function deploy({ ticket = ETH / 50n, supply = 1000n * ETH, reserve = ETH / 1000n,
  cap = 400n * ETH, minRaise = 0n, commitDur = 100, revealDur = 100,
  quote = '0x' + '0'.repeat(40) } = {}) {
  const args = Buffer.concat([
    addrWord(quote), word(ticket), word(supply), word(reserve), word(cap),
    word(minRaise), word(commitDur), word(revealDur),
  ]);
  const res = await call(CREATOR, null,
    Buffer.concat([Buffer.from(bytecode, 'hex'), args]));
  if (!res.ok) throw new Error('deploy failed: ' + res.error);
  return { addr: res.created, ticket, supply, reserve, cap,
    commitEnd: clock + BigInt(commitDur), revealEnd: clock + BigInt(commitDur + revealDur) };
}
const doCommit = (a, who, bid, maxPrice, s) =>
  call(who, a.addr, encode('commit(bytes32)', [commitment(a.addr, bid, maxPrice, s, who)]), a.ticket);
// Batched finalize (<=50/call): loop until finalized, report gas shape.
async function finalizeAll(a, from = CREATOR) {
  const gases = [];
  for (let i = 0; i < 20; i++) {
    const r = await call(from, a.addr, encode('finalizeBatch(uint256)', [word(50)]));
    assert(r.ok, 'finalizeBatch: ' + r.error);
    gases.push(r.gasUsed);
    if (decodeUint(await view(a, 'finalized()')) === 1n) {
      return { gases, total: gases.reduce((x, y) => x + y, 0n),
        max: gases.reduce((x, y) => (y > x ? y : x), 0n) };
    }
  }
  throw new Error('finalizeBatch did not complete');
}
const doReveal = (a, who, bid, maxPrice, s, value = bid) =>
  call(who, a.addr, encode('reveal(uint256,uint256,bytes32)',
    [word(bid), word(maxPrice), bytes32(s)]), value);
const view = async (a, sig, args = []) => {
  const r = await call(CREATOR, a.addr, encode(sig, args));
  if (!r.ok) throw new Error(sig + ' failed');
  return r.returnValue;
};
const participant = async (a, who) => {
  const rv = await view(a, 'participantOf(address)', [addrWord(who)]);
  return { bid: decodeUint(rv, 1), maxPrice: decodeUint(rv, 2),
    allocation: decodeUint(rv, 3), payment: decodeUint(rv, 4) };
};

// ---------- ERC20 quote helpers ----------
async function deployQuote({ decimals = 18, feeBps = 0 } = {}) {
  const r = await call(CREATOR, null, Buffer.concat([
    Buffer.from(quoteBytecode, 'hex'), word(decimals), word(feeBps)]));
  assert(r.ok, 'quote deploy');
  return r.created;
}
const qCall = (from, token, sig, args) => call(from, token, encode(sig, args));
const qMint = async (token, who, amount) =>
  assert((await qCall(CREATOR, token, 'mint(address,uint256)',
    [addrWord(who), word(amount)])).ok, 'mint');
const qApprove = async (token, who, spender, amount) =>
  assert((await qCall(who, token, 'approve(address,uint256)',
    [addrWord(spender), word(amount)])).ok, 'approve');
const qBalance = async (token, who) => {
  const r = await qCall(CREATOR, token, 'balanceOf(address)', [addrWord(who)]);
  assert(r.ok, 'balanceOf');
  return decodeUint(r.returnValue);
};
const commitERC20 = async (a, token, who, bid, maxPrice, s) => {
  await qApprove(token, who, a.addr, a.ticket);
  return call(who, a.addr,
    encode('commit(bytes32)', [commitment(a.addr, bid, maxPrice, s, who)]), 0n);
};
const revealERC20 = async (a, token, who, bid, maxPrice, s) => {
  await qApprove(token, who, a.addr, bid);
  return call(who, a.addr, encode('reveal(uint256,uint256,bytes32)',
    [word(bid), word(maxPrice), bytes32(s)]), 0n);
};

// ---------- test runner ----------
let passed = 0, failed = 0;
async function test(name, fn) {
  clock += 10_000n; // isolate auctions in time
  try { await fn(); passed++; console.log('PASS', name); }
  catch (e) { failed++; console.log('FAIL', name, '-', e.message); }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const assertEq = (a, b, msg) => {
  if (a !== b) throw new Error(`${msg}: ${a} != ${b}`);
};

// Standard oversubscribed auction used by several tests.
// supply 1000 tokens, reserve 0.001 ETH/token, cap 400 tokens.
const BIDS = [
  { who: acct(1), bid: 2n * ETH, maxPrice: 4n * ETH / 1000n },
  { who: acct(2), bid: 1n * ETH, maxPrice: 2n * ETH / 1000n },
  { who: acct(3), bid: 1n * ETH, maxPrice: 1n * ETH / 1000n },
];
async function runAuction(order) {
  const a = await deploy();
  for (const i of order) {
    const b = BIDS[i];
    assert((await doCommit(a, b.who, b.bid, b.maxPrice, salt(i))).ok, 'commit');
  }
  clock = a.commitEnd;
  for (const i of order) {
    const b = BIDS[i];
    assert((await doReveal(a, b.who, b.bid, b.maxPrice, salt(i))).ok, 'reveal');
  }
  clock = a.revealEnd;
  await finalizeAll(a, acct(99));
  const out = { a, clearing: decodeUint(await view(a, 'clearingPrice()')) };
  for (const b of BIDS) out[b.who] = await participant(a, b.who);
  return out;
}

await test('happy path: uniform clearing, pro-rata, refunds, launch hook', async () => {
  const { a, clearing } = await runAuction([0, 1, 2]);
  // Demand at reserve 0.001: each bidder capped at 400 tokens = 1200 > 1000
  // supply. Any price above reserve drops bidder 3 (maxPrice = reserve),
  // leaving demand 800 < 1000, so clearing stays at the reserve and the
  // 1200-token demand is filled pro-rata: 1000/3 each.
  assertEq(clearing, ETH / 1000n, 'clearing = reserve');
  let payments = 0n, refunds = 0n, allocated = 0n;
  for (const b of BIDS) {
    const p = await participant(a, b.who);
    allocated += p.allocation; payments += p.payment;
    assert(p.allocation <= a.cap, 'cap respected');
    assertEq(p.allocation, (1000n * ETH) / 3n, 'pro-rata allocation 1000/3');
    assert(p.payment <= b.bid, 'payment <= bid');
    const before = await balance(b.who);
    assert((await call(b.who, a.addr, encode('claimRefund()', []))).ok, 'claim');
    const got = (await balance(b.who)) - before;
    assertEq(got, b.bid - p.payment + a.ticket, 'refund amount');
    refunds += got;
  }
  assert(allocated <= a.supply, 'allocated <= supply');
  assert(allocated > a.supply - 3n, 'supply (nearly) fully allocated, dust only');
  const proceeds = decodeUint(await view(a, 'proceeds()'));
  assertEq(proceeds, payments, 'proceeds = payments (no forfeits)');
  // invariant: payments + refunds == bids + tickets
  const deposits = BIDS.reduce((s, b) => s + b.bid + a.ticket, 0n);
  assertEq(payments + refunds, deposits, 'invariant payments+refunds=deposits');
  const creatorBefore = await balance(CREATOR);
  assert((await call(CREATOR, a.addr, encode('launch()', []))).ok, 'launch');
  assertEq(decodeUint(await view(a, 'hookAmount()')), proceeds, 'hook got proceeds');
  assertEq((await balance(CREATOR)) - creatorBefore, proceeds, 'creator received proceeds');
  assertEq(await balance(a.addr), 0n, 'contract drained');
});

await test('underfunded reveal reverts; unfunded giant commit cannot distort', async () => {
  const a = await deploy();
  const whale = acct(10), honest = acct(11);
  assert((await doCommit(a, whale, 1_000_000n * ETH, ETH, salt(10))).ok, 'whale commit');
  assert((await doCommit(a, honest, ETH, 2n * ETH / 1000n, salt(11))).ok, 'honest commit');
  clock = a.commitEnd;
  const under = await doReveal(a, whale, 1_000_000n * ETH, ETH, salt(10), ETH);
  assert(!under.ok, 'reveal paying less than bid must revert');
  assert((await doReveal(a, honest, ETH, 2n * ETH / 1000n, salt(11))).ok, 'honest reveal');
  clock = a.revealEnd;
  await finalizeAll(a);
  const p = await participant(a, honest);
  // Only honest bid counts: demand at reserve = min(400, 1000) = 400 tokens.
  assertEq(p.allocation, 400n * ETH, 'honest allocation unaffected by whale');
  assertEq(decodeUint(await view(a, 'clearingPrice()')), a.reserve, 'clearing = reserve');
  // Whale ticket forfeited into proceeds.
  assertEq(decodeUint(await view(a, 'proceeds()')), p.payment + a.ticket,
    'forfeited ticket in proceeds');
});

await test('sniper: order/front-running cannot change allocations', async () => {
  const first = await runAuction([0, 1, 2]);
  const second = await runAuction([2, 1, 0]); // reversed commit+reveal order
  assertEq(first.clearing, second.clearing, 'same clearing price');
  for (const b of BIDS) {
    assertEq(first[b.who].allocation, second[b.who].allocation,
      'same allocation regardless of order');
    assertEq(first[b.who].payment, second[b.who].payment, 'same payment');
  }
  // Sniper cannot commit after seeing reveals (commit phase closed),
  // cannot finalize early, and a second finalize reverts.
  const a = await deploy();
  const sniper = acct(20);
  assert((await doCommit(a, BIDS[0].who, BIDS[0].bid, BIDS[0].maxPrice, salt(0))).ok, 'commit');
  clock = a.commitEnd;
  const late = await doCommit(a, sniper, 100n * ETH, ETH, salt(20));
  assert(!late.ok, 'commit during reveal phase must revert');
  assert((await doReveal(a, BIDS[0].who, BIDS[0].bid, BIDS[0].maxPrice, salt(0))).ok, 'reveal');
  const early = await call(sniper, a.addr, encode('finalizeBatch(uint256)', [word(50)]));
  assert(!early.ok, 'finalize before revealEnd must revert');
  clock = a.revealEnd;
  await finalizeAll(a, sniper);
  const again = await call(sniper, a.addr, encode('finalizeBatch(uint256)', [word(50)]));
  assert(!again.ok, 'finalizeBatch after finalized must revert');
  const p = await participant(a, BIDS[0].who);
  assertEq(p.allocation, 400n * ETH, 'sniper gained nothing; cap allocation stands');
});

await test('copycat: copied commitment and front-run reveal both fail', async () => {
  const a = await deploy();
  const victim = acct(30), attacker = acct(31);
  const bid = ETH, maxPrice = 2n * ETH / 1000n, s = salt(30);
  assert((await doCommit(a, victim, bid, maxPrice, s)).ok, 'victim commit');
  // Attacker copies the victim's commitment hash verbatim.
  const copied = commitment(a.addr, bid, maxPrice, s, victim);
  assert((await call(attacker, a.addr, encode('commit(bytes32)', [copied]), a.ticket)).ok,
    'attacker commit (hash is public)');
  clock = a.commitEnd;
  // Attacker front-runs the victim's reveal with the victim's parameters.
  const front = await doReveal(a, attacker, bid, maxPrice, s);
  assert(!front.ok, 'copycat reveal must revert (bidder bound in hash)');
  assert((await doReveal(a, victim, bid, maxPrice, s)).ok, 'victim reveal');
  clock = a.revealEnd;
  await finalizeAll(a);
  const pv = await participant(a, victim);
  const pa = await participant(a, attacker);
  assertEq(pv.allocation, 400n * ETH, 'victim allocation intact');
  assertEq(pa.allocation, 0n, 'attacker allocation zero');
  assertEq(decodeUint(await view(a, 'proceeds()')), pv.payment + a.ticket,
    'attacker ticket forfeited');
});

await test('gas: clearing with 200 participants + 201st commit reverts', async () => {
  const a = await deploy({ cap: 1000n * ETH });
  for (let i = 0; i < 200; i++) {
    const who = acct(1000 + i);
    const bid = BigInt(1 + (i % 7)) * ETH / 10n;
    const maxPrice = BigInt(1 + (i % 13)) * ETH / 1000n;
    assert((await doCommit(a, who, bid, maxPrice, salt(1000 + i))).ok, 'commit ' + i);
  }
  const extra = await doCommit(a, acct(9999), ETH, ETH / 1000n, salt(9999));
  assert(!extra.ok, '201st commit must revert');
  clock = a.commitEnd;
  let deposits = 200n * a.ticket;
  for (let i = 0; i < 200; i++) {
    const who = acct(1000 + i);
    const bid = BigInt(1 + (i % 7)) * ETH / 10n;
    const maxPrice = BigInt(1 + (i % 13)) * ETH / 1000n;
    assert((await doReveal(a, who, bid, maxPrice, salt(1000 + i))).ok, 'reveal ' + i);
    deposits += bid;
  }
  clock = a.revealEnd;
  // Invalid batch sizes revert before any state is written.
  assert(!(await call(CREATOR, a.addr, encode('finalizeBatch(uint256)', [word(0)]))).ok,
    'batch 0 reverts');
  assert(!(await call(CREATOR, a.addr, encode('finalizeBatch(uint256)', [word(51)]))).ok,
    'batch 51 reverts (MAX_FINALIZE_BATCH = 50)');
  const fin = await finalizeAll(a);
  console.log('  finalizeBatch gas (200 participants, 4 batches of 50):',
    fin.gases.map(String).join(' + '), '=', fin.total.toString(),
    'max per tx', fin.max.toString());
  assertEq(fin.gases.length, 4, 'four batches of 50');
  assert(fin.max < 2_500_000n, 'per-batch gas bounded < 2.5M');
  // Invariant at scale: payments + refunds == deposits.
  let payments = 0n, refunds = 0n, allocated = 0n;
  for (let i = 0; i < 200; i++) {
    const who = acct(1000 + i);
    const p = await participant(a, who);
    payments += p.payment; allocated += p.allocation;
    const before = await balance(who);
    assert((await call(who, a.addr, encode('claimRefund()', []))).ok, 'claim ' + i);
    refunds += (await balance(who)) - before;
  }
  assert(allocated <= a.supply, 'allocated <= supply at scale');
  assertEq(payments + refunds, deposits, 'invariant at 200 participants');
  assertEq(decodeUint(await view(a, 'proceeds()')), payments, 'proceeds = payments');
});

await test('phase and ticket guards', async () => {
  const a = await deploy();
  const who = acct(40);
  const wrongTicket = await call(who, a.addr,
    encode('commit(bytes32)', [commitment(a.addr, ETH, ETH / 1000n, salt(40), who)]), a.ticket - 1n);
  assert(!wrongTicket.ok, 'wrong ticket reverts');
  assert((await doCommit(a, who, ETH, ETH / 1000n, salt(40))).ok, 'commit');
  const dup = await doCommit(a, who, ETH, ETH / 1000n, salt(41));
  assert(!dup.ok, 'second commit same address reverts');
  const earlyReveal = await doReveal(a, who, ETH, ETH / 1000n, salt(40));
  assert(!earlyReveal.ok, 'reveal during commit phase reverts');
  const earlyClaim = await call(who, a.addr, encode('claimRefund()', []));
  assert(!earlyClaim.ok, 'claim before finalize reverts');
});


await test('invariant: randomized bids incl. non-reveals (seeded)', async () => {
  let seed = 42n;
  const rnd = (m) => { seed = (seed * 6364136223846793005n + 1442695040888963407n) % (2n ** 64n); return seed % m; };
  const a = await deploy({ cap: 250n * ETH });
  const parts = [];
  let deposits = 0n;
  for (let i = 0; i < 60; i++) {
    const who = acct(5000 + i);
    const bid = (1n + rnd(20n)) * ETH / 10n; // <= 2 ETH = 100x ticket
    const maxPrice = (1n + rnd(20n)) * ETH / 1000n;
    const reveals = rnd(4n) !== 0n; // ~25% never reveal
    assert((await doCommit(a, who, bid, maxPrice, salt(5000 + i))).ok, 'commit');
    parts.push({ who, bid, maxPrice, reveals, i });
    deposits += a.ticket;
  }
  clock = a.commitEnd;
  for (const p of parts) if (p.reveals) {
    assert((await doReveal(a, p.who, p.bid, p.maxPrice, salt(5000 + p.i))).ok, 'reveal');
    deposits += p.bid;
  }
  clock = a.revealEnd;
  await finalizeAll(a);
  let payments = 0n, refunds = 0n, allocated = 0n;
  const clearing = decodeUint(await view(a, 'clearingPrice()'));
  assert(clearing >= a.reserve, 'clearing >= reserve');
  for (const p of parts) {
    const st = await participant(a, p.who);
    allocated += st.allocation; payments += st.payment;
    assert(st.allocation <= a.cap, 'cap');
    if (p.reveals) {
      assert(st.payment <= p.bid, 'payment <= bid');
      if (p.maxPrice < clearing) assertEq(st.allocation, 0n, 'below clearing: no alloc');
      const before = await balance(p.who);
      assert((await call(p.who, a.addr, encode('claimRefund()', []))).ok, 'claim');
      refunds += (await balance(p.who)) - before;
    } else {
      assertEq(st.allocation, 0n, 'non-reveal: no alloc');
    }
  }
  const proceeds = decodeUint(await view(a, 'proceeds()'));
  // payments + refunds + (proceeds - payments = forfeited tickets) == deposits
  assertEq(refunds + proceeds, deposits, 'invariant refunds+proceeds=deposits');
  assert(allocated <= a.supply, 'allocated <= supply');
  assert((await call(CREATOR, a.addr, encode('launch()', []))).ok, 'launch');
  assertEq(await balance(a.addr), 0n, 'contract drained');
});

await test('minimum raise: below-minimum cancels, full refunds, no launch', async () => {
  // Proceeds will be ~1 ETH (1000 tokens at reserve) + forfeited ticket;
  // minimumRaise 5 ETH forces cancellation at finalize.
  const a = await deploy({ minRaise: 5n * ETH });
  const rev = acct(60), ghost = acct(61);
  assert((await doCommit(a, rev, 2n * ETH, ETH / 1000n, salt(60))).ok, 'commit rev');
  assert((await doCommit(a, ghost, 2n * ETH, ETH / 1000n, salt(61))).ok, 'commit ghost');
  clock = a.commitEnd;
  assert((await doReveal(a, rev, 2n * ETH, ETH / 1000n, salt(60))).ok, 'reveal');
  clock = a.revealEnd;
  await finalizeAll(a, acct(99));
  assertEq(decodeUint(await view(a, 'cancelled()')), 1n, 'cancelled below minimum');
  // creator cannot launch or touch the funds
  assert(!(await call(CREATOR, a.addr, encode('launch()', []))).ok, 'launch reverts when cancelled');
  // revealed: full bid + ticket back
  let before = await balance(rev);
  assert((await call(rev, a.addr, encode('claimRefund()', []))).ok, 'rev full refund');
  assertEq((await balance(rev)) - before, 2n * ETH + a.ticket, 'revealed refund = bid + ticket');
  // non-revealed: ticket back too (forfeit waived on cancel)
  before = await balance(ghost);
  assert((await call(ghost, a.addr, encode('claimRefund()', []))).ok, 'ghost refund');
  assertEq((await balance(ghost)) - before, a.ticket, 'non-revealed refund = ticket');
  // double claim reverts; contract fully drained, creator got nothing
  assert(!(await call(rev, a.addr, encode('claimRefund()', []))).ok, 'double cancel refund reverts');
  assertEq(await balance(a.addr), 0n, 'contract drained after cancel refunds');
});

await test('expired launch window: anyone cancels, remaining funds refund in full', async () => {
  const a = await deploy({ minRaise: ETH / 10n });
  const rev = acct(62), ghost = acct(63);
  assert((await doCommit(a, rev, 2n * ETH, ETH / 1000n, salt(62))).ok, 'commit rev');
  assert((await doCommit(a, ghost, 2n * ETH, ETH / 1000n, salt(63))).ok, 'commit ghost');
  clock = a.commitEnd;
  assert((await doReveal(a, rev, 2n * ETH, ETH / 1000n, salt(62))).ok, 'reveal');
  clock = a.revealEnd;
  await finalizeAll(a, acct(99));
  assertEq(decodeUint(await view(a, 'cancelled()')), 0n, 'not cancelled: minimum met');
  // too early to cancel while launch window is open
  assert(!(await call(acct(99), a.addr, encode('cancelExpiredLaunch()', []))).ok,
    'cancel during launch window reverts');
  // partial refund claimed before expiry: bid - payment + ticket
  const st = await participant(a, rev);
  let before = await balance(rev);
  assert((await call(rev, a.addr, encode('claimRefund()', []))).ok, 'partial refund');
  assertEq((await balance(rev)) - before, 2n * ETH - st.payment + a.ticket, 'partial amount');
  // creator never launches; window expires; a third party cancels
  clock = a.revealEnd + 30n * 24n * 3600n + 1n;
  assert(!(await call(CREATOR, a.addr, encode('launch()', []))).ok, 'launch after deadline reverts');
  assert((await call(acct(99), a.addr, encode('cancelExpiredLaunch()', []))).ok, 'anyone cancels');
  // revealed participant now recovers the payment portion too
  before = await balance(rev);
  assert((await call(rev, a.addr, encode('claimRefund()', []))).ok, 'cancel top-up refund');
  assertEq((await balance(rev)) - before, st.payment, 'top-up = payment (full bid+ticket total)');
  before = await balance(ghost);
  assert((await call(ghost, a.addr, encode('claimRefund()', []))).ok, 'ghost ticket refund');
  assertEq((await balance(ghost)) - before, a.ticket, 'ghost refund = ticket');
  assertEq(await balance(a.addr), 0n, 'contract drained; creator locked nothing');
});

await test('Medium 3: bid bound 100x ticket; last-revealer abort cost bounded', async () => {
  const a = await deploy(); // ticket 0.02, max bid exactly 2 ETH
  assertEq(decodeUint(await view(a, 'maxBid()')), 100n * a.ticket, 'maxBid = 100x ticket');
  const atBound = acct(70), overBound = acct(71);
  assert((await doCommit(a, atBound, 2n * ETH, ETH / 1000n, salt(70))).ok, 'commit at bound');
  assert((await doCommit(a, overBound, 2n * ETH + 1n, ETH / 1000n, salt(71))).ok, 'commit over bound');
  clock = a.commitEnd;
  assert((await doReveal(a, atBound, 2n * ETH, ETH / 1000n, salt(70))).ok,
    'reveal at exactly 100x ticket passes');
  const over = await doReveal(a, overBound, 2n * ETH + 1n, ETH / 1000n, salt(71));
  assert(!over.ok, 'reveal above 100x ticket reverts (BidExceedsTicketBound)');
  // The over-bound / abstaining participant forfeits exactly the ticket:
  // abort cost is >= 1% of the largest position anyone may enter.
  clock = a.revealEnd;
  await finalizeAll(a);
  const p = await participant(a, atBound);
  assertEq(decodeUint(await view(a, 'proceeds()')), p.payment + a.ticket,
    'abstainer ticket forfeited into proceeds');
  assert(a.ticket * 100n === 2n * ETH, 'abort cost = 1% of max position');
});

await test('Medium 5: commitment replay across auctions rejected', async () => {
  const a = await deploy();
  const b = await deploy();
  const who = acct(72);
  const bid = ETH, maxPrice = 2n * ETH / 1000n, s = salt(72);
  const hashA = commitment(a.addr, bid, maxPrice, s, who);
  const hashB = commitment(b.addr, bid, maxPrice, s, who);
  assert(hashA.toString('hex') !== hashB.toString('hex'),
    'same bid/salt/bidder hashes differ per launcher (domain separation)');
  // On-chain commitmentFor agrees with the local domain-separated hash.
  const onchain = await view(a, 'commitmentFor(uint256,uint256,bytes32,address)',
    [word(bid), word(maxPrice), bytes32(s), addrWord(who)]);
  assertEq(hex(onchain), hex(hashA), 'commitmentFor == local domain hash');
  assert((await doCommit(a, who, bid, maxPrice, s)).ok, 'commit A');
  // Replay the exact auction-A commitment bytes into auction B.
  assert((await call(who, b.addr, encode('commit(bytes32)', [hashA]), b.ticket)).ok,
    'replayed bytes accepted as opaque hash in B');
  clock = a.commitEnd > b.commitEnd ? a.commitEnd : b.commitEnd;
  assert((await doReveal(a, who, bid, maxPrice, s)).ok, 'reveal in A works');
  const replay = await doReveal(b, who, bid, maxPrice, s);
  assert(!replay.ok, 'reveal of replayed commitment in B reverts (BadReveal)');
});

await test('refund receiver: rejecting ETH, reentrancy, third-party cancel not DoS-able', async () => {
  const deployReceiver = async (accept, reenter) => {
    const args = Buffer.concat([word(accept ? 1 : 0), word(reenter ? 1 : 0)]);
    const r = await call(CREATOR, null,
      Buffer.concat([Buffer.from(receiverBytecode, 'hex'), args]), 10n * ETH);
    assert(r.ok, 'receiver deploy');
    return r.created;
  };
  const receiverView = async (addr, sig) => {
    const r = await call(CREATOR, addr, encode(sig, []));
    assert(r.ok, sig);
    return decodeUint(r.returnValue);
  };

  // --- rejecting receiver + expired-launch cancel by a third party ---
  const a = await deploy({ minRaise: ETH / 10n });
  const rejecting = await deployReceiver(false, false);
  const honest = acct(80), rescue = acct(81);
  const bid = 2n * ETH, maxPrice = ETH / 1000n;
  const rc = await call(CREATOR, rejecting,
    encode('commitTo(address,bytes32,uint256)',
      [addrWord(a.addr), commitment(a.addr, bid, maxPrice, salt(80), rejecting), word(a.ticket)]));
  assert(rc.ok, 'rejecting contract commits: ' + rc.error);
  assert((await doCommit(a, honest, bid, maxPrice, salt(81))).ok, 'honest commits');
  clock = a.commitEnd;
  assert((await call(CREATOR, rejecting,
    encode('revealOn(address,uint256,uint256,bytes32)',
      [addrWord(a.addr), word(bid), word(maxPrice), bytes32(salt(80))]))).ok,
    'rejecting contract reveals');
  assert((await doReveal(a, honest, bid, maxPrice, salt(81))).ok, 'honest reveals');
  clock = a.revealEnd;
  await finalizeAll(a);
  // Creator never launches; window expires. A third party cancels even
  // though one refund recipient rejects ETH: cancel moves no funds.
  clock = a.revealEnd + 30n * 24n * 3600n + 1n;
  assert((await call(acct(99), a.addr, encode('cancelExpiredLaunch()', []))).ok,
    'third-party cancel succeeds despite rejecting recipient');
  // Honest participant is not blocked by the rejecting one.
  let before = await balance(honest);
  assert((await call(honest, a.addr, encode('claimRefund()', []))).ok, 'honest full refund');
  assertEq((await balance(honest)) - before, bid + a.ticket, 'honest refund = bid + ticket');
  // Rejecting contract's own claim reverts and loses nothing (rollback).
  assert(!(await call(CREATOR, rejecting, encode('claim(address)', [addrWord(a.addr)]))).ok,
    'claim to rejecting self reverts TransferFailed');
  // Recovery: direct the refund to an accepting address.
  before = await balance(rescue);
  assert((await call(CREATOR, rejecting,
    encode('claimTo(address,address)', [addrWord(a.addr), addrWord(rescue)]))).ok,
    'claimRefundTo rescue address succeeds');
  assertEq((await balance(rescue)) - before, bid + a.ticket,
    'rescued refund = full bid + ticket');
  assert(!(await call(CREATOR, rejecting,
    encode('claimTo(address,address)', [addrWord(a.addr), addrWord(rescue)]))).ok,
    'double refund reverts');
  assertEq(await balance(a.addr), 0n, 'contract drained; nobody DoS-ed');

  // --- reentrant receiver: paid exactly once ---
  const b = await deploy();
  const reentrant = await deployReceiver(true, true);
  assert((await call(CREATOR, reentrant,
    encode('commitTo(address,bytes32,uint256)',
      [addrWord(b.addr), commitment(b.addr, bid, maxPrice, salt(82), reentrant), word(b.ticket)]))).ok,
    'reentrant commits');
  clock = b.commitEnd;
  assert((await call(CREATOR, reentrant,
    encode('revealOn(address,uint256,uint256,bytes32)',
      [addrWord(b.addr), word(bid), word(maxPrice), bytes32(salt(82))]))).ok,
    'reentrant reveals');
  clock = b.revealEnd;
  await finalizeAll(b);
  const st = await participant(b, reentrant);
  const expected = bid - st.payment + b.ticket;
  assert((await call(CREATOR, reentrant, encode('claim(address)', [addrWord(b.addr)]))).ok,
    'reentrant claim succeeds once');
  assertEq(await receiverView(reentrant, 'received()'), expected,
    'received exactly the refund, no double-pay');
  assertEq(await receiverView(reentrant, 'reentryAttempts()'), 1n, 'reentry attempted');
  assertEq(await receiverView(reentrant, 'reentrySucceeded()'), 0n,
    'reentry blocked (nonReentrant + CEI)');
  assert(!(await call(CREATOR, reentrant, encode('claim(address)', [addrWord(b.addr)]))).ok,
    'second claim reverts');
});

await test('finalize batching: partial state locked, worst-case search gas bounded', async () => {
  // Worst case for the price search: maxPrice at the 10000x reserve bound
  // for all 200 participants, demand above supply at every price.
  const a = await deploy({ cap: 1000n * ETH });
  const maxPrice = a.reserve * 10_000n;
  for (let i = 0; i < 200; i++) {
    const who = acct(2000 + i);
    assert((await doCommit(a, who, 2n * ETH, maxPrice, salt(2000 + i))).ok, 'commit ' + i);
  }
  clock = a.commitEnd;
  for (let i = 0; i < 200; i++) {
    const who = acct(2000 + i);
    assert((await doReveal(a, who, 2n * ETH, maxPrice, salt(2000 + i))).ok, 'reveal ' + i);
  }
  // maxPrice above the 1e6 x reserve bound reverts at reveal.
  const c = await deploy();
  const greedy = acct(90);
  assert((await doCommit(c, greedy, ETH, c.reserve * 10_001n, salt(90))).ok, 'commit greedy');
  const savedClock = clock;
  clock = c.commitEnd;
  assert(!(await doReveal(c, greedy, ETH, c.reserve * 10_001n, salt(90))).ok,
    'maxPrice > reserve x 10000 reverts');
  clock = savedClock > a.revealEnd ? savedClock : a.revealEnd;
  // First batch fixes clearing; refunds/launch stay locked mid-finalize.
  const first = await call(CREATOR, a.addr, encode('finalizeBatch(uint256)', [word(50)]));
  assert(first.ok, 'first batch');
  console.log('  worst-case first finalizeBatch gas:', first.gasUsed.toString());
  assert(first.gasUsed < 3_000_000n, 'worst-case first batch < 3M gas');
  assertEq(decodeUint(await view(a, 'finalizing()')), 1n, 'finalizing');
  assertEq(decodeUint(await view(a, 'finalized()')), 0n, 'not yet finalized');
  assertEq(decodeUint(await view(a, 'finalizeCursor()')), 50n, 'cursor 50');
  assert(!(await call(acct(2000), a.addr, encode('claimRefund()', []))).ok,
    'refund locked during finalizing');
  assert(!(await call(CREATOR, a.addr, encode('launch()', []))).ok,
    'launch locked during finalizing');
  const rest = await finalizeAll(a, acct(99)); // anyone may finish batches
  console.log('  remaining batches gas:', rest.gases.map(String).join(' + '));
  assert(rest.max < 2_500_000n, 'later batches < 2.5M gas');
  assertEq(decodeUint(await view(a, 'finalizeCursor()')), 200n, 'cursor complete');
  // Exact covering price here is 0.4 ETH/token (200 bids x 2 ETH /
  // 1000 tokens); declared 0.1% tolerance puts clearing just below it,
  // and each participant gets ~5 tokens pro-rata.
  const clearing = decodeUint(await view(a, 'clearingPrice()'));
  assert(clearing <= 4n * ETH / 10n && clearing > 4n * ETH / 10n * 999n / 1000n,
    'clearing within 0.1% below exact covering price');
  const p = await participant(a, acct(2000));
  assert(p.allocation <= 5n * ETH && p.allocation > 5n * ETH * 999n / 1000n,
    'pro-rata allocation ~5 tokens at bound');
});


await test('ERC20 quote: happy path, refunds, launch hook, invariant', async () => {
  const token = await deployQuote();
  const a = await deploy({ quote: token });
  assertEq(decodeUint(await view(a, 'quoteToken()')), BigInt(token), 'quoteToken stored');
  for (const [i, b] of BIDS.entries()) {
    await qMint(token, b.who, b.bid + a.ticket);
    // Native value in ERC20 mode reverts.
    const nativeTry = await call(b.who, a.addr,
      encode('commit(bytes32)', [commitment(a.addr, b.bid, b.maxPrice, salt(i), b.who)]), a.ticket);
    assert(!nativeTry.ok, 'native value commit in ERC20 mode reverts');
    assert((await commitERC20(a, token, b.who, b.bid, b.maxPrice, salt(i))).ok, 'erc20 commit');
    assertEq(await qBalance(token, b.who), b.bid, 'ticket pulled exactly');
  }
  clock = a.commitEnd;
  for (const [i, b] of BIDS.entries()) {
    const nativeTry = await doReveal(a, b.who, b.bid, b.maxPrice, salt(i), b.bid);
    assert(!nativeTry.ok, 'native value reveal in ERC20 mode reverts');
    assert((await revealERC20(a, token, b.who, b.bid, b.maxPrice, salt(i))).ok, 'erc20 reveal');
    assertEq(await qBalance(token, b.who), 0n, 'bid pulled exactly');
  }
  clock = a.revealEnd;
  await finalizeAll(a, acct(99));
  assertEq(decodeUint(await view(a, 'clearingPrice()')), ETH / 1000n,
    'same clearing as native mode');
  let payments = 0n, refunds = 0n;
  for (const b of BIDS) {
    const p = await participant(a, b.who);
    payments += p.payment;
    assert((await call(b.who, a.addr, encode('claimRefund()', []))).ok, 'erc20 refund');
    const got = await qBalance(token, b.who);
    assertEq(got, b.bid - p.payment + a.ticket, 'erc20 refund amount');
    refunds += got;
  }
  const proceeds = decodeUint(await view(a, 'proceeds()'));
  assertEq(proceeds, payments, 'proceeds = payments');
  assertEq(payments + refunds,
    BIDS.reduce((sum, b) => sum + b.bid + a.ticket, 0n), 'erc20 invariant');
  assertEq(await qBalance(token, a.addr), proceeds, 'launcher holds proceeds');
  assert((await call(CREATOR, a.addr, encode('launch()', []))).ok, 'erc20 launch hook');
  assertEq(await qBalance(token, CREATOR), proceeds, 'hook moved proceeds in quote');
  assertEq(await qBalance(token, a.addr), 0n, 'launcher quote drained');
});

await test('ERC20 quote: decimals, fee-on-transfer, false-return, allowance/balance guards', async () => {
  // decimals != 18 rejected at creation
  const badDecimals = await deployQuote({ decimals: 6 });
  let threw = false;
  try { await deploy({ quote: badDecimals }); } catch { threw = true; }
  assert(threw, '6-decimal quote rejected');
  // non-contract quote rejected
  threw = false;
  try { await deploy({ quote: acct(12345) }); } catch { threw = true; }
  assert(threw, 'EOA quote rejected');

  const who = acct(300);
  // fee-on-transfer: balance delta short -> commit reverts, nothing recorded
  const feeToken = await deployQuote({ feeBps: 100 });
  const fa = await deploy({ quote: feeToken });
  await qMint(feeToken, who, 10n * ETH);
  const feeCommit = await commitERC20(fa, feeToken, who, ETH, ETH / 1000n, salt(300));
  assert(!feeCommit.ok, 'fee-on-transfer commit reverts (exact delta)');
  assertEq(await qBalance(feeToken, who), 10n * ETH, 'fee commit rolled back');
  assertEq(decodeUint(await view(fa, 'participantCount()')), 0n, 'no participant recorded');

  // false-return token: commit reverts
  const falseToken = await deployQuote();
  const la = await deploy({ quote: falseToken });
  await qMint(falseToken, who, 10n * ETH);
  await qApprove(falseToken, who, la.addr, la.ticket);
  assert((await qCall(CREATOR, falseToken, 'setFalseReturn(bool)', [word(1)])).ok, 'set false');
  const falseCommit = await call(who, la.addr,
    encode('commit(bytes32)', [commitment(la.addr, ETH, ETH / 1000n, salt(301), who)]), 0n);
  assert(!falseCommit.ok, 'false-return commit reverts');
  assert((await qCall(CREATOR, falseToken, 'setFalseReturn(bool)', [word(0)])).ok, 'unset false');

  // insufficient allowance, then insufficient balance
  const noAllow = await call(who, la.addr,
    encode('commit(bytes32)', [commitment(la.addr, ETH, ETH / 1000n, salt(302), who)]), 0n);
  // allowance from the false-return attempt was rolled back? approve was
  // separate and succeeded, so spend it down via a successful commit first
  // is wrong here; instead use a fresh bidder with no approval.
  const fresh = acct(301);
  await qMint(falseToken, fresh, 10n * ETH);
  const noAllow2 = await call(fresh, la.addr,
    encode('commit(bytes32)', [commitment(la.addr, ETH, ETH / 1000n, salt(303), fresh)]), 0n);
  assert(!noAllow2.ok, 'commit without allowance reverts');
  const poor = acct(302);
  await qApprove(falseToken, poor, la.addr, la.ticket);
  const poorCommit = await call(poor, la.addr,
    encode('commit(bytes32)', [commitment(la.addr, ETH, ETH / 1000n, salt(304), poor)]), 0n);
  assert(!poorCommit.ok, 'commit without balance reverts');
  void noAllow;
});

await test('ERC20 quote: cancel refunds, claimRefundTo, token reentry blocked', async () => {
  const token = await deployQuote();
  const a = await deploy({ quote: token, minRaise: 5n * ETH });
  const rev = acct(310), ghost = acct(311), rescue = acct(312);
  for (const [who, i] of [[rev, 310], [ghost, 311]]) {
    await qMint(token, who, 2n * ETH + a.ticket);
    assert((await commitERC20(a, token, who, 2n * ETH, ETH / 1000n, salt(i))).ok, 'commit');
  }
  clock = a.commitEnd;
  assert((await revealERC20(a, token, rev, 2n * ETH, ETH / 1000n, salt(310))).ok, 'reveal');
  clock = a.revealEnd;
  await finalizeAll(a, acct(99));
  assertEq(decodeUint(await view(a, 'cancelled()')), 1n, 'cancelled below minimum');
  // Arm the token reentry hook: refund transfer tries claimRefund again.
  assert((await qCall(CREATOR, token, 'setReenterAuction(address)',
    [addrWord(a.addr)])).ok, 'arm reentry');
  assert((await call(rev, a.addr,
    encode('claimRefundTo(address)', [addrWord(rescue)]))).ok, 'claimRefundTo rescue');
  assertEq(await qBalance(token, rescue), 2n * ETH + a.ticket,
    'full ERC20 cancel refund to rescue');
  const attempts = await qCall(CREATOR, token, 'reentryAttempts()', []);
  assertEq(decodeUint(attempts.returnValue), 1n, 'token reentry attempted');
  const succeeded = await qCall(CREATOR, token, 'reentrySucceeded()', []);
  assertEq(decodeUint(succeeded.returnValue), 0n, 'token reentry blocked');
  assert(!(await call(rev, a.addr, encode('claimRefund()', []))).ok, 'double refund reverts');
  assert((await call(ghost, a.addr, encode('claimRefund()', []))).ok, 'ghost refund');
  assertEq(await qBalance(token, ghost), 2n * ETH + a.ticket,
    'ghost: unrevealed bid funds returned + ticket (bid never pulled)');
  assertEq(await qBalance(token, a.addr), 0n, 'launcher quote drained after cancel');
});


console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
