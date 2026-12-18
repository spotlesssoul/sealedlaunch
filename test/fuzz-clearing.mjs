// SealedLaunch clearing fuzz / invariant campaign (Medium 4).
// Run: node test/fuzz-clearing.mjs
//
// Two layers, both seeded and reproducible:
//  1. Pure-model campaign: 5,000 randomized auctions through the
//     dashboard reference model (dashboard/app.js finalizeAuction),
//     asserting the clearing definition's invariants on every run.
//  2. Differential campaign: 60 randomized auctions executed on the
//     real contract in a local @ethereumjs/vm, asserting clearing
//     price, allocations, payments, proceeds and refunds match the
//     reference model exactly (same 0.1% tolerance search), plus the
//     accounting invariant refunds + proceeds == tickets + revealed bids.
//
// Clearing definition under test (DESIGN.md): demand_i(p) = 0 if
// maxPrice_i < p else min(cap, floor(bid_i * 1e18 / p)); clearing is
// the highest price >= reserve whose demand covers supply, located to
// within 0.1% relative tolerance; undersubscribed clears at reserve;
// oversubscription fills pro-rata to demand at clearing (no max-price
// priority tiers); payment = floor(allocation * clearing / 1e18);
// ticket is outside the bid (refunded on reveal, forfeited otherwise).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
await import('../dashboard/app.js');
const sim = globalThis.SealedLaunchSim;
const { finalizeAuction, parseUnits } = sim;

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

// Deterministic PRNG (mulberry32-style over BigInt-free numbers).
function makeRng(seed) {
  let s = seed >>> 0;
  return (m) => { // integer in [0, m)
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % m;
  };
}

const ETH = 10n ** 18n;
function randomAuction(rnd, maxParticipants) {
  const ticket = parseUnits('0.02');
  const supply = BigInt(100 + rnd(4901)) * ETH;          // 100..5000 tokens
  const reserve = BigInt(1 + rnd(100)) * 10n ** 13n;     // 0.00001..0.001
  const cap = supply * BigInt(10 + rnd(90)) / 100n;      // 10%..99% of supply
  const n = 1 + rnd(maxParticipants);
  const participants = [];
  for (let i = 0; i < n; i++) {
    // bid within the 100x ticket bound (max 2 ETH), maxPrice within
    // the 10000x reserve bound, ~20% never reveal.
    const bid = BigInt(1 + rnd(2000)) * 10n ** 15n;     // 0.001..2 ETH
    const maxPrice = reserve * BigInt(1 + rnd(10000)) / 10n + reserve / 10n;
    participants.push({
      address: '0x' + (0x4000 + i).toString(16).padStart(40, '0'),
      bid, maxPrice: maxPrice > reserve * 10000n ? reserve * 10000n : maxPrice,
      revealed: rnd(5) !== 0,
    });
  }
  return { params: { ticket, supply, reserve, cap }, participants };
}

function assertInvariants(result, params, participants, label) {
  const fail = (m) => { throw new Error(`${label}: ${m}`); };
  if (!result.invariantHolds) fail('accounting invariant violated');
  if (result.clearingPrice < params.reserve) fail('clearing below reserve');
  if (result.totalAllocated > params.supply) fail('allocated above supply');
  for (const r of result.results) {
    if (r.allocation > params.cap) fail('allocation above cap');
    if (r.payment > r.bid) fail('payment above bid');
    if (!r.revealed && (r.allocation !== 0n || r.payment !== 0n)) {
      fail('non-revealer allocated');
    }
    if (r.revealed && r.maxPrice < result.clearingPrice && r.allocation !== 0n) {
      fail('priced-out bidder allocated');
    }
    if (r.revealed && r.refund !== r.bid - r.payment + params.ticket) {
      fail('refund formula');
    }
  }
  // Demand at clearing covers supply, or clearing is the reserve
  // (undersubscribed), or tolerance stopped within 0.1% of exact.
  if (result.totalDemand < params.supply &&
      result.clearingPrice !== params.reserve) {
    fail('demand below supply above reserve');
  }
  const deposits = BigInt(participants.length) * params.ticket +
    participants.filter((p) => p.revealed).reduce((s, p) => s + p.bid, 0n);
  if (result.refunds + result.proceeds !== deposits) fail('funds invariant');
}

// ---- layer 1: pure-model campaign ----
const MODEL_RUNS = 5000;
{
  const rnd = makeRng(0x5ea1);
  let oversubscribed = 0, undersubscribed = 0, withForfeits = 0;
  for (let run = 0; run < MODEL_RUNS; run++) {
    const { params, participants } = randomAuction(rnd, 40);
    const result = finalizeAuction(participants, params);
    assertInvariants(result, params, participants, `model run ${run}`);
    if (result.totalDemand > params.supply) oversubscribed++;
    else undersubscribed++;
    if (result.forfeited > 0n) withForfeits++;
  }
  console.log(`PASS model fuzz: ${MODEL_RUNS} auctions ` +
    `(${oversubscribed} oversubscribed, ${undersubscribed} undersubscribed, ` +
    `${withForfeits} with forfeited tickets), invariants held on all`);
}

// ---- layer 2: differential contract campaign ----
const solc = process.env.SOLC
  || [join(process.env.HOME, '.solcx', 'solc-v0.8.26'), 'solc']
    .find((p) => p === 'solc' || existsSync(p));
execFileSync(solc, ['--bin', '--abi', '--optimize', '--optimize-runs', '200',
  join(root, 'test', 'SealedLaunchMock.sol'),
  '-o', join(root, 'test', 'out'), '--overwrite'], { stdio: 'inherit' });
const bytecode = readFileSync(join(root, 'test', 'out', 'SealedLaunchMock.bin'), 'utf8').trim();
const quoteBytecode = readFileSync(join(root, 'test', 'out', 'MockQuoteToken.bin'), 'utf8').trim();

const keccak = (buf) => Buffer.from(keccak_256(buf));
const selector = (sig) => keccak(Buffer.from(sig)).subarray(0, 4);
const word = (v) => Buffer.from(BigInt(v).toString(16).padStart(64, '0'), 'hex');
const addrWord = (a) => word(BigInt(a));
const encode = (sig, args) => Buffer.concat([selector(sig), ...args]);
const decodeUint = (buf, i = 0) =>
  BigInt('0x' + (Buffer.from(buf.subarray(i * 32, i * 32 + 32)).toString('hex') || '0'));
const commitment = (auction, bid, maxPrice, salt, bidder) =>
  keccak(Buffer.concat([word(1), addrWord(auction), word(bid),
    word(maxPrice), salt, addrWord(bidder)]));

const vm = await createVM();
let clock = 1_700_000_000n;
const block = () => createBlock({
  header: { timestamp: clock, gasLimit: 100_000_000n, baseFeePerGas: 0n },
});
const funded = new Set();
async function call(from, to, data, value = 0n) {
  if (!funded.has(from)) {
    funded.add(from);
    await vm.stateManager.putAccount(
      createAddressFromString(from), new Account(0n, 1_000_000n * ETH));
  }
  const res = await vm.evm.runCall({
    caller: createAddressFromString(from),
    origin: createAddressFromString(from),
    to: to ? createAddressFromString(to) : undefined,
    data, value, gasLimit: 50_000_000n, block: block(),
  });
  return { ok: !res.execResult.exceptionError,
    error: res.execResult.exceptionError?.error,
    returnValue: res.execResult.returnValue,
    created: res.createdAddress?.toString() };
}
const CREATOR = '0x' + (0x1000).toString(16).padStart(40, '0');
const salt = (i) => keccak(Buffer.from('fuzz-salt-' + i));

const CONTRACT_RUNS = 60;
{
  // One shared 18-decimal quote token for the ERC20-mode half of the
  // differential campaign (odd runs); even runs stay native.
  const qDep = await call(CREATOR, null, Buffer.concat([
    Buffer.from(quoteBytecode, 'hex'), word(18), word(0)]));
  if (!qDep.ok) throw new Error('quote token deploy failed');
  const quoteToken = qDep.created;
  const ZERO = '0x' + '0'.repeat(40);
  const rnd = makeRng(0xc1ea);
  for (let run = 0; run < CONTRACT_RUNS; run++) {
    clock += 100_000n;
    const { params, participants } = randomAuction(rnd, 30);
    const erc20Mode = run % 2 === 1;
    const args = Buffer.concat([
      addrWord(erc20Mode ? quoteToken : ZERO),
      word(params.ticket), word(params.supply), word(params.reserve),
      word(params.cap), word(0), word(100), word(100),
    ]);
    const dep = await call(CREATOR, null,
      Buffer.concat([Buffer.from(bytecode, 'hex'), args]));
    if (!dep.ok) throw new Error(`run ${run}: deploy failed`);
    const auction = dep.created;
    const commitEnd = clock + 100n, revealEnd = clock + 200n;
    for (const [i, p] of participants.entries()) {
      if (erc20Mode) {
        const mint = await call(CREATOR, quoteToken,
          encode('mint(address,uint256)', [addrWord(p.address), word(p.bid + params.ticket)]));
        if (!mint.ok) throw new Error(`run ${run} mint ${i}`);
        const appr = await call(p.address, quoteToken,
          encode('approve(address,uint256)', [addrWord(auction), word(params.ticket)]));
        if (!appr.ok) throw new Error(`run ${run} approve ticket ${i}`);
      }
      const r = await call(p.address, auction,
        encode('commit(bytes32)',
          [commitment(auction, p.bid, p.maxPrice, salt(run * 100 + i), p.address)]),
        erc20Mode ? 0n : params.ticket);
      if (!r.ok) throw new Error(`run ${run} commit ${i}: ${r.error}`);
    }
    clock = commitEnd;
    for (const [i, p] of participants.entries()) {
      if (!p.revealed) continue;
      if (erc20Mode) {
        const appr = await call(p.address, quoteToken,
          encode('approve(address,uint256)', [addrWord(auction), word(p.bid)]));
        if (!appr.ok) throw new Error(`run ${run} approve bid ${i}`);
      }
      const r = await call(p.address, auction,
        encode('reveal(uint256,uint256,bytes32)',
          [word(p.bid), word(p.maxPrice), salt(run * 100 + i)]),
        erc20Mode ? 0n : p.bid);
      if (!r.ok) throw new Error(`run ${run} reveal ${i}: ${r.error}`);
    }
    clock = revealEnd;
    for (let b = 0; b < 10; b++) {
      const r = await call(CREATOR, auction,
        encode('finalizeBatch(uint256)', [word(50)]));
      if (!r.ok) throw new Error(`run ${run} finalizeBatch: ${r.error}`);
      const fin = await call(CREATOR, auction, encode('finalized()', []));
      if (decodeUint(fin.returnValue) === 1n) break;
    }
    const model = finalizeAuction(participants, params);
    assertInvariants(model, params, participants, `contract run ${run}`);
    const view = async (sig, a = []) => {
      const r = await call(CREATOR, auction, encode(sig, a));
      if (!r.ok) throw new Error(`run ${run} view ${sig}`);
      return r.returnValue;
    };
    const eq = (a, b, m) => {
      if (a !== b) throw new Error(`run ${run} ${m}: contract ${a} != model ${b}`);
    };
    eq(decodeUint(await view('clearingPrice()')), model.clearingPrice, 'clearing');
    eq(decodeUint(await view('proceeds()')), model.proceeds, 'proceeds');
    eq(decodeUint(await view('totalAllocated()')), model.totalAllocated, 'allocated');
    eq(decodeUint(await view('totalDemandAtClearing()')), model.totalDemand, 'demand');
    for (const [i, p] of participants.entries()) {
      const st = await view('participantOf(address)', [addrWord(p.address)]);
      eq(decodeUint(st, 3), model.results[i].allocation, `allocation[${i}]`);
      eq(decodeUint(st, 4), model.results[i].payment, `payment[${i}]`);
    }
  }
  console.log(`PASS differential fuzz: ${CONTRACT_RUNS} contract auctions ` +
    '(30 native + 30 ERC20 quote) match the reference model exactly ' +
    '(clearing, allocations, payments, proceeds, demand)');
}
console.log('\nfuzz campaign complete: all invariants held');
