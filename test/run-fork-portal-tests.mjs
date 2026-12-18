// SealedLaunch x REAL Flap Portal fork test (BSC Testnet, chain 97).
//
// Read-only against the chain: this script never sends a transaction,
// never deploys onchain, and never uses a private key. It pins one BSC
// testnet block, lazily loads account/code/storage state for the real
// Portal (and every contract it touches) from JSON-RPC read methods
// (eth_getBalance / eth_getTransactionCount / eth_getCode /
// eth_getStorageAt) at that block, and executes the full
// Portal.newLauncher -> commit/reveal/finalize -> launchTaxTokenV2 ->
// distribution -> claim flow in a local @ethereumjs/vm with synthetic
// fork balances. State changes exist only inside the local VM.
//
// This is a lazy-state fork, not a full archive fork: only accounts and
// storage slots actually touched are fetched, block context is
// synthesized (number/timestamp advanced locally), BSC consensus and
// system contracts are not modeled, and gas is ethereumjs Cancun gas,
// not BSC client gas. It proves interface/call-path compatibility with
// the real Portal bytecode at the pinned block; it does not prove a
// live deployment.
//
// Run:
//   node test/run-fork-portal-tests.mjs
//   FORK_BLOCK=149161960 node test/run-fork-portal-tests.mjs
//   FORK_EVIDENCE_OUT=deployments/FORK-EVIDENCE-2026-12-18.json \
//     FORK_BLOCK=149161960 node test/run-fork-portal-tests.mjs
// RPC override: BSC_TESTNET_RPC=<url> (default publicnode, as in
// scripts/deploy-testnet.mjs).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
const { SimpleStateManager, RPCBlockChain } = req('@ethereumjs/statemanager');
const { createCustomCommon, Mainnet } = req('@ethereumjs/common');
const { createBlock } = req('@ethereumjs/block');
const { Account, createAddressFromString } = req('@ethereumjs/util');
const { keccak_256 } = req('@noble/hashes/sha3.js');

const RPC = process.env.BSC_TESTNET_RPC || 'https://bsc-testnet-rpc.publicnode.com';
const PORTAL = '0x000042108465206185A077Edc3F3fd2b49060000';
const GUARDIAN = '0x00004d58290854c5E9880F4b5B1993c6Ad8b0000';
const TOKEN_IMPL = '0x7777c57ff7dc441c1715b2e36fa581c48b782222';
// Vanity salt mined 2026-12-18 (deployments/bsc-testnet.json). In the
// fork it is still unused at the pinned block; using it locally does
// not lock it onchain.
const SALT = '0xfab3e94ad57370fb83b03425758517fd61457ab21cc2ea61abdc1f6b74bbb5e4';
const PREDICTED = '0xb50124b87c5c8b5475f22895670e8bee962f7777';
const TEST_USD = '0x190c989d5665a0e404b444b53cae9abcfb600157';
const ETH = 10n ** 18n;

let rpcId = 1;
async function rpc(method, params = []) {
  const r = await fetch(RPC, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(method + ' ' + JSON.stringify(j.error));
  return j.result;
}

const pinnedHex = process.env.FORK_BLOCK
  ? '0x' + BigInt(process.env.FORK_BLOCK).toString(16)
  : await rpc('eth_blockNumber');
const pinned = BigInt(pinnedHex);
const baseBlock = await rpc('eth_getBlockByNumber', [pinnedHex, false]);
const baseTs = BigInt(baseBlock.timestamp);
const baseGas = BigInt(baseBlock.gasLimit);
const coinbase = baseBlock.miner;

const hex = (b) => Buffer.from(b).toString('hex');
const keccak = (b) => Buffer.from(keccak_256(b));
const keccakHex = (b) => '0x' + hex(keccak(b));
const selector = (s) => keccak(Buffer.from(s)).subarray(0, 4);
const word = (v) => Buffer.from(BigInt(v).toString(16).padStart(64, '0'), 'hex');
const addrWord = (a) => word(BigInt(a));
const bytes32 = (b) => Buffer.isBuffer(b) ? b : Buffer.from(b.replace(/^0x/, ''), 'hex');
const encode = (sig, args = []) => Buffer.concat([selector(sig), ...args]);
const du = (buf, i = 0) =>
  buf.length >= (i + 1) * 32 ? BigInt('0x' + (hex(buf.subarray(i * 32, i * 32 + 32)) || '0')) : 0n;
const da = (buf, i = 0) => '0x' + hex(buf.subarray(i * 32 + 12, i * 32 + 32));
const dstr = (buf) => {
  const off = Number(du(buf, 0));
  const len = Number(du(buf, off / 32));
  return Buffer.from(buf.subarray(off + 32, off + 32 + len)).toString();
};
const bytesTail = (d) => Buffer.concat(
  [word(d.length), d, Buffer.alloc((32 - (d.length % 32)) % 32)]);
const stringTail = (s) => bytesTail(Buffer.from(s));
function revertInfo(buf) {
  if (!buf || buf.length === 0) return 'empty revert data';
  const s = hex(buf.subarray(0, 4));
  if (s === '08c379a0') { try { return 'Error: ' + dstr(buf.subarray(4)); } catch { /* fall through */ } }
  if (s === '4e487b71') return 'Panic ' + du(buf.subarray(4)).toString();
  return 'custom selector 0x' + s + ' data 0x' + hex(buf);
}
const revertSelector = (buf) => buf && buf.length >= 4 ? '0x' + hex(buf.subarray(0, 4)) : null;

// --- compile the factory (same solc route as the other test suites) ---
const solc = process.env.SOLC
  || [join(process.env.HOME, '.solcx', 'solc-v0.8.26'), 'solc']
    .find((p) => p === 'solc' || existsSync(p));
execFileSync(solc, ['--bin', '--abi', '--optimize', '--optimize-runs', '200',
  join(root, 'contracts', 'SealedLaunchFactory.sol'),
  '-o', join(root, 'test', 'out'), '--overwrite'], { stdio: 'inherit' });
const factoryBin = readFileSync(join(root, 'test', 'out', 'SealedLaunchFactory.bin'), 'utf8').trim();

// --- lazy fork state manager ---
// @ethereumjs/statemanager's RPCStateManager reads accounts via
// eth_getProof, which the public BSC testnet RPC rejects for blocks
// outside its proof window ("distance to target block exceeds maximum
// proof window", observed 2026-12-18). This manager instead loads
// balance/nonce/code/storage per touched account/slot via plain read
// methods at the pinned block, on top of SimpleStateManager
// checkpointing. Loaded-set snapshots ride the checkpoint stack so a
// reverted nested call cannot leave an account marked loaded but absent.
class LazyForkStateManager {
  constructor(common) {
    this.common = common;
    this.inner = new SimpleStateManager({ common });
    this.loaded = new Set();
    this.slots = new Map();
    this.cleared = new Set();
    this.stack = [];
    this.rpcReads = { account: 0, storage: 0 };
    this.fetched = new Map(); // address -> {balance, nonce, codeBytes, codeHash}
    const self = this;
    const cache = new Map();
    this.originalStorageCache = {
      async get(address, key) {
        const k = address.toString() + '_' + hex(key);
        if (!cache.has(k)) cache.set(k, await self.getStorage(address, key));
        return cache.get(k);
      },
      clear() { cache.clear(); },
    };
  }
  snapshot() {
    return {
      loaded: new Set(this.loaded),
      slots: new Map([...this.slots].map(([k, v]) => [k, new Set(v)])),
      cleared: new Set(this.cleared),
    };
  }
  restore(s) { this.loaded = s.loaded; this.slots = s.slots; this.cleared = s.cleared; }
  async ensureAccount(address) {
    const a = address.toString().toLowerCase();
    if (this.loaded.has(a)) return;
    this.loaded.add(a);
    this.rpcReads.account++;
    const [bal, nonce, code] = await Promise.all([
      rpc('eth_getBalance', [a, pinnedHex]),
      rpc('eth_getTransactionCount', [a, pinnedHex]),
      rpc('eth_getCode', [a, pinnedHex]),
    ]);
    const codeBytes = (code.length - 2) / 2;
    this.fetched.set(a, {
      balance: BigInt(bal).toString(), nonce: BigInt(nonce).toString(),
      codeBytes, codeHash: keccakHex(Buffer.from(code.slice(2), 'hex')),
    });
    if (BigInt(bal) === 0n && BigInt(nonce) === 0n && code === '0x') return;
    await this.inner.putAccount(address, new Account(BigInt(nonce), BigInt(bal)));
    if (code !== '0x') await this.inner.putCode(address, Buffer.from(code.slice(2), 'hex'));
  }
  async getAccount(address) {
    await this.ensureAccount(address);
    return this.inner.getAccount(address);
  }
  async putAccount(address, account) {
    this.loaded.add(address.toString().toLowerCase());
    return this.inner.putAccount(address, account);
  }
  async deleteAccount(address) {
    const a = address.toString().toLowerCase();
    this.loaded.add(a); this.cleared.add(a);
    return this.inner.deleteAccount(address);
  }
  async modifyAccountFields(address, fields) {
    await this.ensureAccount(address);
    return this.inner.modifyAccountFields(address, fields);
  }
  async getCode(address) {
    await this.ensureAccount(address);
    return this.inner.getCode(address);
  }
  async putCode(address, value) {
    this.loaded.add(address.toString().toLowerCase());
    return this.inner.putCode(address, value);
  }
  async getCodeSize(address) {
    await this.ensureAccount(address);
    return this.inner.getCodeSize(address);
  }
  async getStorage(address, key) {
    const a = address.toString().toLowerCase();
    await this.ensureAccount(address);
    const k = hex(key);
    let set = this.slots.get(a);
    if (!set) { set = new Set(); this.slots.set(a, set); }
    if (!set.has(k) && !this.cleared.has(a)) {
      set.add(k);
      this.rpcReads.storage++;
      const v = await rpc('eth_getStorageAt', [a, '0x' + k, pinnedHex]);
      let b = Buffer.from(v.slice(2), 'hex');
      let i = 0;
      while (i < b.length && b[i] === 0) i++;
      await this.inner.putStorage(address, key, b.subarray(i));
    }
    return this.inner.getStorage(address, key);
  }
  async putStorage(address, key, value) {
    const a = address.toString().toLowerCase();
    this.loaded.add(a);
    let set = this.slots.get(a);
    if (!set) { set = new Set(); this.slots.set(a, set); }
    set.add(hex(key));
    return this.inner.putStorage(address, key, value);
  }
  async clearStorage(address) {
    const a = address.toString().toLowerCase();
    this.loaded.add(a); this.cleared.add(a);
    return this.inner.clearStorage(address);
  }
  async checkpoint() { this.stack.push(this.snapshot()); return this.inner.checkpoint(); }
  async commit() { this.stack.pop(); return this.inner.commit(); }
  async revert() {
    const s = this.stack.pop();
    if (s) this.restore(s);
    return this.inner.revert();
  }
  async flush() { return this.inner.flush(); }
  clearCaches() { this.originalStorageCache.clear(); }
  shallowCopy() { throw new Error('shallowCopy not supported in fork harness'); }
  async getStateRoot() { return new Uint8Array(32); }
  async setStateRoot() { }
  async hasStateRoot() { return false; }
}

const acct = (i) => '0x' + (0x2000 + i).toString(16).padStart(40, '0');
const CREATOR = acct(0);
const commitment = (launcher, bid, maxPrice, salt, bidder) =>
  keccak(Buffer.concat([word(97), addrWord(launcher), word(bid),
    word(maxPrice), bytes32(salt), addrWord(bidder)]));
const bidderSalt = (i) => keccak(Buffer.from('fork-bidder-salt-' + i));

function encodeConfig(c) {
  const heads = [], tails = [];
  let off = 16 * 32;
  for (const s of [c.name, c.symbol, c.meta]) {
    const t = stringTail(s);
    heads.push(word(off)); tails.push(t); off += t.length;
  }
  heads.push(addrWord(c.quoteToken || '0x' + '0'.repeat(40)),
    bytes32(c.salt), word(c.auctionSupply), word(c.minimumRaise),
    word(c.ticket), word(c.reserve), word(c.cap), word(c.commitDur),
    word(c.revealDur), word(c.buyTax), word(c.sellTax),
    word(c.antiFarmerDuration), word(c.taxDuration));
  return Buffer.concat([...heads, ...tails]);
}
// Demo config identical to scripts/deploy-testnet.mjs.
function baseConfig(over = {}) {
  return {
    name: 'Sealed Launch', symbol: 'SEAL', meta: '', salt: SALT,
    auctionSupply: 200000n * ETH, minimumRaise: 26n * ETH / 10n,
    ticket: ETH / 50n, reserve: 5000000000000n, cap: 100000n * ETH,
    commitDur: 180, revealDur: 180, buyTax: 300, sellTax: 500,
    antiFarmerDuration: 86400, taxDuration: 2592000, ...over,
  };
}
const demoBids = [
  { who: acct(11), bid: 147n * ETH / 100n, maxPrice: 20000000000000n },
  { who: acct(12), bid: 12n * ETH / 10n, maxPrice: 18000000000000n },
  { who: acct(13), bid: 9n * ETH / 10n, maxPrice: 15000000000000n },
];

async function freshVM() {
  const common = createCustomCommon(
    { chainId: 97, name: 'BNB Smart Chain Testnet' }, Mainnet, { hardfork: 'cancun' });
  const sm = new LazyForkStateManager(common);
  const vm = await createVM({
    common, stateManager: sm,
    blockchain: new RPCBlockChain(RPC), activatePrecompiles: true,
  });
  let n = 0;
  const blockAt = (ts) => createBlock({
    header: {
      number: pinned + 1n + BigInt(n++), timestamp: ts, gasLimit: baseGas,
      baseFeePerGas: 0n, coinbase: createAddressFromString(coinbase),
      prevRandao: bytes32(baseBlock.mixHash || ('0x' + '00'.repeat(32))),
    },
  }, { common });
  // Synthetic fork balances for local actors only. The guardian address
  // is also funded locally so its factory gate can be exercised; that
  // impersonation proves nothing about the real guardian's identity.
  for (let i = 0; i < 30; i++) {
    await sm.putAccount(createAddressFromString(acct(i)), new Account(0n, 1000n * ETH));
  }
  await sm.putAccount(createAddressFromString(GUARDIAN), new Account(0n, 1000n * ETH));
  async function call(from, to, data, value = 0n, ts = baseTs + 1n) {
    sm.originalStorageCache.clear();
    const res = await vm.evm.runCall({
      caller: createAddressFromString(from), origin: createAddressFromString(from),
      to: to ? createAddressFromString(to) : undefined,
      data, value, gasLimit: 50_000_000n, gasPrice: 0n, block: blockAt(ts),
    });
    return {
      ok: !res.execResult.exceptionError,
      error: res.execResult.exceptionError?.error,
      gas: res.execResult.executionGasUsed,
      returnValue: res.execResult.returnValue,
      created: res.createdAddress?.toString(),
      logs: res.execResult.logs || [],
    };
  }
  async function view(to, sig, args = [], from = CREATOR) {
    const r = await call(from, to, encode(sig, args));
    if (!r.ok) throw new Error(sig + ' view reverted: ' + revertInfo(r.returnValue));
    return r.returnValue;
  }
  return { vm, sm, call, view };
}

let passed = 0, failed = 0;
const evidence = {
  rpc: RPC, chainId: 97, pinnedBlock: pinned.toString(),
  pinnedBlockHash: baseBlock.hash, pinnedTimestamp: baseTs.toString(),
  portal: PORTAL, scenarios: [],
};
async function scenario(name, fn) {
  const rec = { name, assertions: [], measured: {} };
  evidence.scenarios.push(rec);
  const assert = (cond, label) => {
    rec.assertions.push({ label, ok: !!cond });
    if (!cond) throw new Error('assert failed: ' + label);
  };
  const assertEq = (a, b, label) =>
    assert(a === b, `${label} (${a} == ${b})`);
  try {
    await fn(rec, assert, assertEq);
    passed++;
    console.log('PASS', name);
  } catch (e) {
    failed++;
    rec.error = e.message;
    console.log('FAIL', name, '-', e.message);
  }
}

const implBin = readFileSync(join(root, 'test', 'out', 'SealedLaunchFlap.bin'), 'utf8').trim();
async function deployFactory(env) {
  const impl = await env.call(CREATOR, null, Buffer.from(implBin, 'hex'));
  if (!impl.ok) throw new Error('implementation deploy failed: ' + revertInfo(impl.returnValue));
  const r = await env.call(CREATOR, null, Buffer.concat([
    Buffer.from(factoryBin, 'hex'), addrWord(PORTAL), addrWord(GUARDIAN),
    addrWord(impl.created)]));
  if (!r.ok) throw new Error('factory deploy failed: ' + revertInfo(r.returnValue));
  return { factory: r.created, implementation: impl.created, gas: r.gas, implGas: impl.gas };
}
async function newLauncher(env, factory, config, fee = 5n * ETH / 1000n) {
  const data = Buffer.concat([word(32), encodeConfig(config)]);
  return env.call(CREATOR, PORTAL, Buffer.concat([
    selector('newLauncher(address,bytes)'), addrWord(factory),
    word(64), bytesTail(data)]), fee, baseTs + 1n);
}
async function runAuction(env, launcher, bids, opts = {}) {
  const ticket = opts.ticket ?? (ETH / 50n);
  const quote = opts.quoteToken || null;
  const commitEnd = du(await env.view(launcher, 'commitEnd()'));
  const revealEnd = du(await env.view(launcher, 'revealEnd()'));
  for (const [i, b] of bids.entries()) {
    if (quote) {
      // Local fork only: mint test USD to the synthetic bidder and
      // approve the fixed ticket. No live mint/transaction.
      let r = await env.call(b.who, quote,
        encode('mint(address,uint256)', [addrWord(b.who), word(b.bid + ticket)]),
        0n, baseTs + 2n);
      if (!r.ok) throw new Error('fork mint failed: ' + revertInfo(r.returnValue));
      r = await env.call(b.who, quote,
        encode('approve(address,uint256)', [addrWord(launcher), word(ticket)]),
        0n, baseTs + 2n);
      if (!r.ok) throw new Error('approve ticket failed: ' + revertInfo(r.returnValue));
    }
    const r = await env.call(b.who, launcher,
      encode('commit(bytes32)', [commitment(launcher, b.bid, b.maxPrice, bidderSalt(i), b.who)]),
      quote ? 0n : ticket, baseTs + 2n);
    if (!r.ok) throw new Error('commit failed: ' + revertInfo(r.returnValue));
  }
  for (const [i, b] of bids.entries()) {
    if (quote) {
      const r = await env.call(b.who, quote,
        encode('approve(address,uint256)', [addrWord(launcher), word(b.bid)]),
        0n, commitEnd);
      if (!r.ok) throw new Error('approve bid failed: ' + revertInfo(r.returnValue));
    }
    const r = await env.call(b.who, launcher,
      encode('reveal(uint256,uint256,bytes32)', [word(b.bid), word(b.maxPrice), bidderSalt(i)]),
      quote ? 0n : b.bid, commitEnd);
    if (!r.ok) throw new Error('reveal failed: ' + revertInfo(r.returnValue));
  }
  for (let i = 0; i < 5; i++) {
    const r = await env.call(CREATOR, launcher,
      encode('finalizeBatch(uint256)', [word(50)]), 0n, revealEnd);
    if (!r.ok) throw new Error('finalize failed: ' + revertInfo(r.returnValue));
    if (du(await env.view(launcher, 'finalized()')) === 1n) break;
  }
  return {
    clearingPrice: du(await env.view(launcher, 'clearingPrice()')),
    proceeds: du(await env.view(launcher, 'proceeds()')),
    totalAllocated: du(await env.view(launcher, 'totalAllocated()')),
    cancelled: du(await env.view(launcher, 'cancelled()')),
  };
}
const balanceOf = async (env, token, who) =>
  du(await env.view(token, 'balanceOf(address)', [addrWord(who)]));

async function fullLaunch(rec, assert, assertEq, configOver, expect) {
  const env = await freshVM();
  const fee = du(await env.view(PORTAL, 'SALT_LOCK_FEE()'));
  assertEq(fee, 5n * ETH / 1000n, 'SALT_LOCK_FEE == 0.005');
  assertEq(du(await env.view(PORTAL, 'featureFlags()')), 0n, 'featureFlags == 0 (creation not paused)');
  const lq = await env.view(PORTAL, 'launchQuoteConfig(uint8,address)',
    [word(0), addrWord('0x0000000000000000000000000000000000000000')]);
  assertEq(du(lq, 0), 1n, 'native quote config enabled');
  rec.measured.quotePriceUsd = (du(lq, 1) / ETH).toString();

  const { factory, gas: factoryGas } = await deployFactory(env);
  rec.measured.factory = factory;
  rec.measured.factoryDeployGas = factoryGas.toString();
  const mult = await env.view(PORTAL, 'launcherFactoryMultiplier(address)', [addrWord(factory)]);
  // Testnet: an un-enabled factory may still create launchers.
  assertEq(du(mult, 0), 0n, 'factory not enabled (testnet)');
  assertEq(du(mult, 1), 10000n, 'factory multiplier 10000 bps');
  assertEq(dstr(await env.view(factory, 'factorySpecVersion()')), 'lf-v1', 'factorySpecVersion');

  const nl = await newLauncher(env, factory, baseConfig(configOver), fee);
  assert(nl.ok, 'Portal.newLauncher succeeds: ' + revertInfo(nl.returnValue));
  const launcher = da(nl.returnValue);
  rec.measured.launcher = launcher;
  rec.measured.newLauncherGas = nl.gas.toString();
  assertEq(da(await env.view(PORTAL, 'getLauncher(address)', [addrWord(launcher)])),
    factory, 'Portal record points at factory');
  let lock = await env.view(PORTAL, 'getSaltLock(bytes32)', [bytes32(SALT)]);
  assertEq(da(lock, 0), launcher, 'salt locker == launcher');
  assertEq(du(lock, 2), 0n, 'salt not yet used');
  const desc = JSON.parse(dstr(await env.view(launcher, 'description()')));
  assertEq(desc.name, 'Sealed Launch', 'description name');
  rec.measured.descriptionPoolTokenRatio = desc.poolTokenRatio;

  const vals = await runAuction(env, launcher, demoBids);
  rec.measured.clearingPrice = vals.clearingPrice.toString();
  rec.measured.proceeds = vals.proceeds.toString();
  rec.measured.totalAllocated = vals.totalAllocated.toString();
  assertEq(vals.cancelled, 0n, 'auction not cancelled');
  assert(vals.proceeds >= 26n * ETH / 10n, 'proceeds >= minimumRaise');

  const launch = await env.call(CREATOR, factory,
    encode('launchAuction(address)', [addrWord(launcher)]), 0n, baseTs + 400n);
  assert(launch.ok, 'launchTaxTokenV2 via factory.launchAuction: ' + revertInfo(launch.returnValue));
  rec.measured.launchGas = launch.gas.toString();
  rec.measured.launchLogs = launch.logs.length;

  const token = da(await env.view(launcher, 'token()'));
  const pool = da(await env.view(launcher, 'pool()'));
  const poolToken = du(await env.view(launcher, 'poolToken()'));
  const totalSupply = du(await env.view(launcher, 'totalSupply()'));
  rec.measured.token = token;
  rec.measured.pool = pool;
  rec.measured.poolToken = poolToken.toString();
  rec.measured.totalSupply = totalSupply.toString();
  assertEq(token, PREDICTED, 'token == CREATE2 prediction (ends 7777)');
  assertEq(poolToken, vals.proceeds * ETH / vals.clearingPrice,
    'poolToken == proceeds*1e18/clearingPrice');
  assertEq(totalSupply, 200000n * ETH + poolToken, 'totalSupply == auctionSupply + poolToken');
  const opening = vals.proceeds * ETH / poolToken;
  rec.measured.openingPrice = opening.toString();
  assert(opening >= vals.clearingPrice &&
    (opening - vals.clearingPrice) * 10n ** 12n < vals.clearingPrice,
    'pool opening price == clearing price within 1e-12 relative');

  assertEq(dstr(await env.view(token, 'name()')), 'Sealed Launch', 'token name');
  assertEq(dstr(await env.view(token, 'symbol()')), 'SEAL', 'token symbol');
  assertEq(du(await env.view(token, 'totalSupply()')), totalSupply, 'token totalSupply');
  assertEq(du(await env.view(token, 'buyTaxRate()')), BigInt(expect.buyTax), 'token buyTaxRate readback');
  assertEq(du(await env.view(token, 'sellTaxRate()')), BigInt(expect.sellTax), 'token sellTaxRate readback');
  assertEq(du(await env.view(token, 'antiFarmerDuration()')),
    BigInt(expect.antiFarmerDuration), 'token antiFarmerDuration readback');
  const quoteToken = da(await env.view(token, 'quoteToken()'));
  rec.measured.quoteToken = quoteToken;
  assertEq(da(await env.view(token, 'mainPool()')), pool, 'token mainPool == pool');
  assertEq(da(await env.view(token, 'owner()')), PORTAL.toLowerCase(), 'token owner == Portal');
  // No taxDuration() getter exists on the token implementation
  // (selector absent from its bytecode). The duration is nevertheless
  // stored: packed slot 6 holds antiFarmerEnd (bits 112..143) and
  // taxEnd (bits 48..79) alongside the tax rates; both diffs against
  // launchTime() must equal the configured durations exactly. Slot
  // semantics are inferred from those exact diffs, not from an ABI.
  const launchTime = du(await env.view(token, 'launchTime()'));
  const slot6Bytes = await env.sm.getStorage(
    createAddressFromString(token), word(6));
  let slot6 = 0n;
  for (const b of slot6Bytes) slot6 = (slot6 << 8n) + BigInt(b);
  const taxEnd = (slot6 >> 48n) & 0xffffffffn;
  const antiFarmerEnd = (slot6 >> 112n) & 0xffffffffn;
  rec.measured.launchTime = launchTime.toString();
  rec.measured.tokenSlot6 = '0x' + slot6.toString(16);
  assertEq(taxEnd - launchTime, BigInt(expect.taxDuration),
    'packed taxEnd - launchTime == taxDuration');
  assertEq(antiFarmerEnd - launchTime, BigInt(expect.antiFarmerDuration),
    'packed antiFarmerEnd - launchTime == antiFarmerDuration');

  assertEq(await balanceOf(env, token, launcher), 200000n * ETH,
    'distribution pulled in full (auction supply in launcher)');
  assertEq(await balanceOf(env, token, pool), poolToken, 'pool holds poolToken');
  assertEq(await balanceOf(env, token, PORTAL), 0n, 'Portal holds no token');
  assertEq(await balanceOf(env, token, CREATOR), 0n,
    'creator holds no token before leftover (creatorBuyQuote == 0)');
  assertEq(du(await env.view(token, 'allowance(address,address)',
    [addrWord(PORTAL), addrWord(launcher)])), 0n, 'distribution allowance fully pulled');

  const t0 = da(await env.view(pool, 'token0()'));
  const t1 = da(await env.view(pool, 'token1()'));
  const res = await env.view(pool, 'getReserves()');
  const quoteReserve = t0 === quoteToken ? du(res, 0) : du(res, 1);
  const tokenReserve = t0 === quoteToken ? du(res, 1) : du(res, 0);
  assertEq(t1 === token || t0 === token, true, 'pair contains launched token');
  assertEq(quoteReserve, vals.proceeds, 'pair quote reserve == proceeds');
  assertEq(tokenReserve, poolToken, 'pair token reserve == poolToken');
  const lpTotal = du(await env.view(pool, 'totalSupply()'));
  const lpDead = await balanceOf(env, pool, '0x000000000000000000000000000000000000dEaD');
  const lpZero = await balanceOf(env, pool, '0x0000000000000000000000000000000000000000');
  rec.measured.lpTotalSupply = lpTotal.toString();
  rec.measured.lpBurnedDead = lpDead.toString();
  rec.measured.lpMinimumLiquidity = lpZero.toString();
  assertEq(lpDead + lpZero, lpTotal, 'all LP burned (dead + minimum liquidity)');
  assertEq(await balanceOf(env, pool, CREATOR), 0n, 'creator holds no LP');

  lock = await env.view(PORTAL, 'getSaltLock(bytes32)', [bytes32(SALT)]);
  assertEq(du(lock, 2), 1n, 'salt marked used after launch');

  for (const [i, b] of demoBids.entries()) {
    const p = await env.view(launcher, 'participantOf(address)', [addrWord(b.who)]);
    const alloc = du(p, 3);
    const ct = await env.call(b.who, launcher, encode('claimTokens()'), 0n, baseTs + 401n);
    assert(ct.ok, 'claimTokens bidder ' + i);
    assertEq(await balanceOf(env, token, b.who), alloc, 'claimed == allocation bidder ' + i);
    const cr = await env.call(b.who, launcher, encode('claimRefund()'), 0n, baseTs + 402n);
    assert(cr.ok, 'claimRefund bidder ' + i);
  }
  const left = await env.call(CREATOR, launcher, encode('claimLeftover()'), 0n, baseTs + 403n);
  assert(left.ok, 'claimLeftover');
  rec.measured.creatorLeftover = (await balanceOf(env, token, CREATOR)).toString();
  assertEq(await balanceOf(env, token, launcher), 0n, 'launcher token balance drained');
  const again = await env.call(CREATOR, factory,
    encode('launchAuction(address)', [addrWord(launcher)]), 0n, baseTs + 404n);
  assert(!again.ok, 'second launch reverts');
  rec.measured.secondLaunchRevert = revertInfo(again.returnValue);

  rec.rpcReads = env.sm.rpcReads;
  rec.fetchedContracts = [...env.sm.fetched.entries()]
    .filter(([, v]) => v.codeBytes > 0)
    .map(([address, v]) => ({ address, ...v }))
    .sort((a, b) => a.address.localeCompare(b.address));
  return env;
}

// --- Portal identity at the pinned block (read-only RPC) ---
{
  const implSlot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
  const implWord = await rpc('eth_getStorageAt', [PORTAL, implSlot, pinnedHex]);
  const impl = '0x' + implWord.slice(-40);
  const portalCode = await rpc('eth_getCode', [PORTAL, pinnedHex]);
  const implCode = await rpc('eth_getCode', [impl, pinnedHex]);
  const tokenImplCode = await rpc('eth_getCode', [TOKEN_IMPL, pinnedHex]);
  const guardianCode = await rpc('eth_getCode', [GUARDIAN, pinnedHex]);
  const predictedCode = await rpc('eth_getCode', [PREDICTED, pinnedHex]);
  evidence.portalProxy = {
    codeBytes: (portalCode.length - 2) / 2,
    codeHash: keccakHex(Buffer.from(portalCode.slice(2), 'hex')),
    implementation: impl,
    implementationCodeBytes: (implCode.length - 2) / 2,
    implementationCodeHash: keccakHex(Buffer.from(implCode.slice(2), 'hex')),
  };
  evidence.tokenImplementation = {
    address: TOKEN_IMPL,
    codeBytes: (tokenImplCode.length - 2) / 2,
    codeHash: keccakHex(Buffer.from(tokenImplCode.slice(2), 'hex')),
  };
  evidence.guardianCodeBytes = (guardianCode.length - 2) / 2;
  evidence.predictedTokenCodeBytesBefore = (predictedCode.length - 2) / 2;
  console.log('RPC', RPC, 'pinnedBlock', pinned.toString(), 'hash', baseBlock.hash);
  console.log('Portal proxy', evidence.portalProxy.codeBytes, 'bytes, impl', impl,
    evidence.portalProxy.implementationCodeBytes, 'bytes');
}

await scenario('happy path: demo config vs real Portal', async (rec, assert, assertEq) => {
  await fullLaunch(rec, assert, assertEq, {},
    { buyTax: 300, sellTax: 500, antiFarmerDuration: 86400, taxDuration: 2592000 });
});

await scenario('tax boundary: 1000/1000 bps, anti-farmer 7d, tax 90d vs real Portal',
  async (rec, assert, assertEq) => {
    await fullLaunch(rec, assert, assertEq,
      { buyTax: 1000, sellTax: 1000, antiFarmerDuration: 7 * 86400, taxDuration: 90 * 86400 },
      { buyTax: 1000, sellTax: 1000, antiFarmerDuration: 7 * 86400, taxDuration: 90 * 86400 });
  });

await scenario('below creation floor: Portal launch reverts, expiry cancel refunds in full',
  async (rec, assert, assertEq) => {
    const env = await freshVM();
    const { factory } = await deployFactory(env);
    const nl = await newLauncher(env, factory, baseConfig({ minimumRaise: ETH / 10n }));
    assert(nl.ok, 'newLauncher below-floor config: ' + revertInfo(nl.returnValue));
    const launcher = da(nl.returnValue);
    const bids = [
      { who: acct(11), bid: ETH / 2n, maxPrice: 20000000000000n },
      { who: acct(12), bid: 2n * ETH / 5n, maxPrice: 18000000000000n },
      { who: acct(13), bid: 3n * ETH / 10n, maxPrice: 15000000000000n },
    ];
    const vals = await runAuction(env, launcher, bids);
    rec.measured.proceeds = vals.proceeds.toString();
    rec.measured.clearingPrice = vals.clearingPrice.toString();
    const launch = await env.call(CREATOR, factory,
      encode('launchAuction(address)', [addrWord(launcher)]), 0n, baseTs + 400n);
    assert(!launch.ok, 'launch below Portal creation floor reverts');
    rec.measured.launchRevert = revertInfo(launch.returnValue);
    rec.measured.launchRevertSelector = revertSelector(launch.returnValue);
    if (launch.returnValue.length >= 68) {
      // Observed args are USD-scaled: pool value vs required floor.
      rec.measured.floorArgPoolValueUsd = (du(launch.returnValue.subarray(4), 0) / ETH).toString();
      rec.measured.floorArgRequiredUsd = (du(launch.returnValue.subarray(4), 1) / ETH).toString();
    }
    const deadline = du(await env.view(launcher, 'launchDeadline()'));
    const cancel = await env.call(acct(99), launcher,
      encode('cancelExpiredLaunch()'), 0n, deadline + 1n);
    assert(cancel.ok, 'third-party cancelExpiredLaunch after failed launch');
    for (const [i, b] of bids.entries()) {
      const before = (await env.sm.getAccount(createAddressFromString(b.who))).balance;
      const r = await env.call(b.who, launcher, encode('claimRefund()'), 0n, deadline + 2n);
      assert(r.ok, 'full refund bidder ' + i);
      const after = (await env.sm.getAccount(createAddressFromString(b.who))).balance;
      assertEq(after - before, b.bid + ETH / 50n, 'refund == bid + ticket bidder ' + i);
    }
    const bal = (await env.sm.getAccount(createAddressFromString(launcher))).balance;
    assertEq(bal, 0n, 'launcher drained after refunds');
    rec.rpcReads = env.sm.rpcReads;
  });

await scenario('creation failures: wrong fee, out-of-bound config, direct factory, guardian gate',
  async (rec, assert, assertEq) => {
    const env = await freshVM();
    const { factory } = await deployFactory(env);
    let r = await newLauncher(env, factory, baseConfig(), ETH / 1000n);
    assert(!r.ok, 'wrong salt-lock fee reverts');
    rec.measured.wrongFeeRevert = revertInfo(r.returnValue);
    r = await newLauncher(env, factory, baseConfig({ buyTax: 1001 }));
    assert(!r.ok, 'buyTax 1001 bps reverts at creation');
    rec.measured.buyTax1001Revert = revertInfo(r.returnValue);
    r = await newLauncher(env, factory, baseConfig({ taxDuration: 0 }));
    assert(!r.ok, 'tax with zero duration reverts at creation');
    rec.measured.taxDuration0Revert = revertInfo(r.returnValue);
    const data = Buffer.concat([word(32), encodeConfig(baseConfig())]);
    r = await env.call(CREATOR, factory, Buffer.concat([
      selector('newLauncher(address,bytes)'), addrWord(CREATOR),
      word(64), bytesTail(data)]), 5n * ETH / 1000n, baseTs + 1n);
    assert(!r.ok, 'direct factory.newLauncher (bypassing Portal) reverts');
    rec.measured.directFactoryRevert = revertInfo(r.returnValue);
    r = await env.call(CREATOR, factory,
      encode('upgradeVaultImplementation(address)', [addrWord(acct(7))]));
    assert(!r.ok, 'upgradeVaultImplementation from non-guardian reverts');
    rec.measured.upgradeNonGuardianRevert = revertInfo(r.returnValue);
    r = await env.call(GUARDIAN, factory,
      encode('upgradeVaultImplementation(address)', [addrWord(acct(7))]));
    assert(!r.ok, 'upgradeVaultImplementation from guardian reverts (immutable)');
    rec.measured.upgradeGuardianRevert = revertInfo(r.returnValue);
    rec.rpcReads = env.sm.rpcReads;
  });

// --- Dual-quote ERC20 scenarios: real SealedLaunch contract, real Portal
// bytecode/state, Flap test USD quote. Local fork only. ---
function erc20Config(over = {}) {
  return baseConfig({
    quoteToken: TEST_USD,
    auctionSupply: 240000n * ETH, minimumRaise: 3000n * ETH,
    ticket: 20n * ETH, reserve: 12500000000000000n, // 0.0125 test USD
    cap: 80000n * ETH, ...over,
  });
}
const erc20Bids = [
  { who: acct(11), bid: 1470n * ETH, maxPrice: 20000000000000000n },
  { who: acct(12), bid: 1200n * ETH, maxPrice: 18000000000000000n },
  { who: acct(13), bid: 1000n * ETH, maxPrice: 15000000000000000n },
];
async function erc20Launch(rec, assert, assertEq, config, bids, expect) {
  const env = await freshVM();
  const fee = du(await env.view(PORTAL, 'SALT_LOCK_FEE()'));
  assertEq(fee, 5n * ETH / 1000n, 'SALT_LOCK_FEE == 0.005 tBNB (native, ERC20 mode)');
  const lq = await env.view(PORTAL, 'launchQuoteConfig(uint8,address)',
    [word(0), addrWord(TEST_USD)]);
  assertEq(du(lq, 0), 1n, 'test USD quote pair enabled on Portal');
  rec.measured.quotePriceUsd = (du(lq, 1) / ETH).toString();
  assertEq(du(await env.view(PORTAL, 'quoteTokenCreationDisabled(address)',
    [addrWord(TEST_USD)])), 0n, 'test USD creation not disabled');
  assertEq(du(await env.view(TEST_USD, 'decimals()')), 18n, 'test USD decimals == 18');
  const { factory, implementation, gas, implGas } = await deployFactory(env);
  rec.measured.factory = factory;
  rec.measured.implementation = implementation;
  rec.measured.factoryDeployGas = gas.toString();
  rec.measured.implementationDeployGas = implGas.toString();
  const nl = await newLauncher(env, factory, config, fee);
  assert(nl.ok, 'Portal.newLauncher ERC20: ' + revertInfo(nl.returnValue));
  const launcher = da(nl.returnValue);
  rec.measured.launcher = launcher;
  rec.measured.newLauncherGas = nl.gas.toString();
  assertEq(da(await env.view(launcher, 'quoteToken()')), TEST_USD,
    'launcher quoteToken == test USD');
  const desc = JSON.parse(dstr(await env.view(launcher, 'description()')));
  assertEq(desc.quoteToken, TEST_USD, 'description quoteToken == test USD');
  rec.measured.descriptionPoolTokenRatio = desc.poolTokenRatio;
  const vals = await runAuction(env, launcher, bids,
    { quoteToken: TEST_USD, ticket: config.ticket });
  rec.measured.clearingPrice = vals.clearingPrice.toString();
  rec.measured.proceeds = vals.proceeds.toString();
  rec.measured.totalAllocated = vals.totalAllocated.toString();
  assertEq(vals.cancelled, 0n, 'ERC20 auction not cancelled');
  if (expect.proceedsExact === false) {
    assert(vals.proceeds < expect.proceeds &&
      vals.proceeds > expect.proceeds - 2n * ETH,
      'ERC20 proceeds just below floor (rounding dust only)');
  } else {
    assertEq(vals.proceeds, expect.proceeds, 'ERC20 proceeds exact');
  }
  assertEq(vals.clearingPrice, expect.clearing, 'ERC20 clearing exact');
  const launch = await env.call(CREATOR, factory,
    encode('launchAuction(address)', [addrWord(launcher)]), 0n, baseTs + 400n);
  rec.measured.launchGas = launch.gas.toString();
  if (!expect.launchOk) {
    assert(!launch.ok, 'launch below creation floor reverts (ERC20)');
    rec.measured.launchRevert = revertInfo(launch.returnValue);
    rec.measured.launchRevertSelector = revertSelector(launch.returnValue);
    if (launch.returnValue.length >= 68) {
      rec.measured.floorArgPoolValueUsd =
        (du(launch.returnValue.subarray(4), 0) / ETH).toString();
      rec.measured.floorArgRequiredUsd =
        (du(launch.returnValue.subarray(4), 1) / ETH).toString();
    }
    const deadline = du(await env.view(launcher, 'launchDeadline()'));
    const cancel = await env.call(acct(99), launcher,
      encode('cancelExpiredLaunch()'), 0n, deadline + 1n);
    assert(cancel.ok, 'third-party cancel after floor rejection (ERC20)');
    for (const [i, b] of bids.entries()) {
      const before = await balanceOf(env, TEST_USD, b.who);
      const r = await env.call(b.who, launcher, encode('claimRefund()'),
        0n, deadline + 2n);
      assert(r.ok, 'full ERC20 refund bidder ' + i);
      assertEq((await balanceOf(env, TEST_USD, b.who)) - before,
        b.bid + config.ticket, 'refund == bid + ticket bidder ' + i);
    }
    assertEq(await balanceOf(env, TEST_USD, launcher), 0n,
      'launcher quote drained after cancel refunds');
    rec.rpcReads = env.sm.rpcReads;
    return env;
  }
  assert(launch.ok, 'ERC20 launchTaxTokenV2: ' + revertInfo(launch.returnValue));
  rec.measured.launchLogs = launch.logs.length;
  const gradTopic = '0x' + hex(keccak(Buffer.from(
    'FlapTokenGraduated(address)')));
  const gradTopicAlt = '0x' + hex(keccak(Buffer.from(
    'FlapTokenGraduated(address,address)')));
  const logTopic0 = (l) => {
    const topics = Array.isArray(l) ? l[1] : l.topics;
    return topics && topics[0] ? '0x' + hex(topics[0]) : '';
  };
  const graduated = launch.logs.some((l) => {
    const t = logTopic0(l);
    return t === gradTopic || t === gradTopicAlt;
  });
  rec.measured.graduatedEventSeen = graduated;
  rec.measured.launchLogTopics = launch.logs.map(logTopic0);
  if (expect.graduated) assert(graduated, 'FlapTokenGraduated event emitted');
  const token = da(await env.view(launcher, 'token()'));
  const pool = da(await env.view(launcher, 'pool()'));
  const poolToken = du(await env.view(launcher, 'poolToken()'));
  const totalSupply = du(await env.view(launcher, 'totalSupply()'));
  rec.measured.token = token;
  rec.measured.pool = pool;
  rec.measured.poolToken = poolToken.toString();
  rec.measured.totalSupply = totalSupply.toString();
  assertEq(token, PREDICTED, 'token == CREATE2 prediction (ERC20)');
  assertEq(da(await env.view(token, 'quoteToken()')), TEST_USD,
    'token quoteToken == test USD');
  assertEq(poolToken, vals.proceeds * ETH / vals.clearingPrice,
    'poolToken == proceeds*1e18/clearing (ERC20)');
  assertEq(totalSupply, config.auctionSupply + poolToken,
    'totalSupply == auctionSupply + poolToken (ERC20)');
  const opening = vals.proceeds * ETH / poolToken;
  rec.measured.openingPrice = opening.toString();
  assertEq(opening, vals.clearingPrice, 'pool opening == clearing exactly (ERC20)');
  assertEq(await balanceOf(env, token, launcher), config.auctionSupply,
    'distribution pulled in full (ERC20)');
  assertEq(du(await env.view(TEST_USD, 'allowance(address,address)',
    [addrWord(launcher), addrWord(PORTAL)])), 0n,
    'launcher->Portal quote allowance zero after launch');
  const t0 = da(await env.view(pool, 'token0()'));
  const res = await env.view(pool, 'getReserves()');
  const quoteReserve = t0 === TEST_USD ? du(res, 0) : du(res, 1);
  const tokenReserve = t0 === TEST_USD ? du(res, 1) : du(res, 0);
  assertEq(quoteReserve, vals.proceeds, 'pair quote reserve == proceeds (ERC20)');
  assertEq(tokenReserve, poolToken, 'pair token reserve == poolToken (ERC20)');
  const lpTotal = du(await env.view(pool, 'totalSupply()'));
  const lpDead = await balanceOf(env, pool, '0x000000000000000000000000000000000000dEaD');
  const lpZero = await balanceOf(env, pool, '0x0000000000000000000000000000000000000000');
  rec.measured.lpTotalSupply = lpTotal.toString();
  assertEq(lpDead + lpZero, lpTotal, 'all LP burned (ERC20)');
  for (const [i, b] of bids.entries()) {
    const p = await env.view(launcher, 'participantOf(address)', [addrWord(b.who)]);
    const alloc = du(p, 3);
    const ct = await env.call(b.who, launcher, encode('claimTokens()'), 0n, baseTs + 401n);
    assert(ct.ok, 'claimTokens bidder ' + i + ' (ERC20)');
    assertEq(await balanceOf(env, token, b.who), alloc,
      'claimed == allocation bidder ' + i + ' (ERC20)');
    const before = await balanceOf(env, TEST_USD, b.who);
    const cr = await env.call(b.who, launcher, encode('claimRefund()'), 0n, baseTs + 402n);
    assert(cr.ok, 'claimRefund bidder ' + i + ' (ERC20)');
    assertEq((await balanceOf(env, TEST_USD, b.who)) - before,
      b.bid - du(p, 4) + config.ticket, 'refund exact bidder ' + i + ' (ERC20)');
  }
  assertEq(await balanceOf(env, TEST_USD, launcher), 0n,
    'launcher quote drained after launch + refunds');
  const again = await env.call(CREATOR, factory,
    encode('launchAuction(address)', [addrWord(launcher)]), 0n, baseTs + 404n);
  assert(!again.ok, 'second launch reverts (ERC20)');
  rec.rpcReads = env.sm.rpcReads;
  rec.fetchedContracts = [...env.sm.fetched.entries()]
    .filter(([, v]) => v.codeBytes > 0)
    .map(([address, v]) => ({ address, ...v }))
    .sort((a, b) => a.address.localeCompare(b.address));
  return env;
}

await scenario('ERC20 demo: 3000 test USD proceeds vs real Portal (graduation floor)',
  async (rec, assert, assertEq) => {
    await erc20Launch(rec, assert, assertEq, erc20Config(), erc20Bids,
      { proceeds: 3000n * ETH, clearing: 12500000000000000n,
        launchOk: true, graduated: true });
  });

await scenario('ERC20 boundary: exactly 1500 test USD creation floor vs real Portal',
  async (rec, assert, assertEq) => {
    const config = erc20Config({
      auctionSupply: 120000n * ETH, minimumRaise: 1500n * ETH,
      cap: 40000n * ETH,
    });
    const bids = [
      { who: acct(11), bid: 735n * ETH, maxPrice: 20000000000000000n },
      { who: acct(12), bid: 600n * ETH, maxPrice: 18000000000000000n },
      { who: acct(13), bid: 500n * ETH, maxPrice: 15000000000000000n },
    ];
    await erc20Launch(rec, assert, assertEq, config, bids,
      { proceeds: 1500n * ETH, clearing: 12500000000000000n,
        launchOk: true, graduated: false });
  });

await scenario('ERC20 below floor: 1499 test USD launch reverts, cancel refunds in full',
  async (rec, assert, assertEq) => {
    const config = erc20Config({
      auctionSupply: 119920n * ETH, minimumRaise: 1498n * ETH,
      cap: 119920n * ETH / 3n,
    });
    const bids = [
      { who: acct(11), bid: 73451n * ETH / 100n, maxPrice: 20000000000000000n },
      { who: acct(12), bid: 5996n * ETH / 10n, maxPrice: 18000000000000000n },
      { who: acct(13), bid: 500n * ETH, maxPrice: 15000000000000000n },
    ];
    await erc20Launch(rec, assert, assertEq, config, bids,
      { proceeds: 1500n * ETH, proceedsExact: false,
        clearing: 12500000000000000n, launchOk: false, graduated: false });
  });


evidence.passed = passed;
evidence.failed = failed;
if (process.env.FORK_EVIDENCE_OUT) {
  writeFileSync(join(root, process.env.FORK_EVIDENCE_OUT),
    JSON.stringify(evidence, null, 2) + '\n');
  console.log('evidence written to', process.env.FORK_EVIDENCE_OUT);
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
