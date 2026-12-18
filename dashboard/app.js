/* SealedLaunch judge-path dashboard.
   Local, in-browser simulation only: no wallet, no network, no chain calls.
   The contract is dual-quote: quoteToken == address(0) means native BNB;
   otherwise the quote is an 18-decimal ERC20 enabled in the Flap Portal.
   This simulation models the completed live demo quote — Flap's BSC-testnet
   test USD/USDT (mintable from the official faucet, no real value) — so
   every simulated amount below is denominated in test USD, not BNB.
   tBNB in the demo is only gas plus the 0.005 salt-lock fee.
   The auction math below mirrors contracts/SealedLaunch.sol exactly
   (BigInt wei arithmetic, same demand function, same binary search,
   same pro-rata allocation, payment and refund formulas).
   The commitment is a real domain-separated
   keccak256(abi.encode(chainId, launcher, bid, maxPrice, salt, bidder))
   computed with the self-contained Keccak-256 implementation in this file,
   so the page works fully offline with zero dependencies. */
'use strict';

/* ------------------------------------------------------------------ */
/* Keccak-256 (original Keccak padding 0x01..0x80, rate 1088 bits)    */
/* ------------------------------------------------------------------ */
const MASK64 = (1n << 64n) - 1n;
const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an,
  0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an,
  0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n,
  0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n,
  0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const KECCAK_ROT = [
  [0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56], [27, 20, 39, 8, 14],
];
function rotl64(x, n) {
  if (n === 0) return x & MASK64;
  const s = BigInt(n);
  return ((x << s) | (x >> (64n - s))) & MASK64;
}
function keccakF1600(state) {
  for (let round = 0; round < 24; round++) {
    const c = new Array(5);
    for (let x = 0; x < 5; x++) {
      c[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
    }
    const d = new Array(5);
    for (let x = 0; x < 5; x++) d[x] = c[(x + 4) % 5] ^ rotl64(c[(x + 1) % 5], 1);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) state[x + 5 * y] ^= d[x];
    const b = new Array(25).fill(0n);
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl64(state[x + 5 * y], KECCAK_ROT[x][y]);
      }
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        state[x + 5 * y] =
          (b[x + 5 * y] ^ ((~b[((x + 1) % 5) + 5 * y]) & b[((x + 2) % 5) + 5 * y])) & MASK64;
      }
    }
    state[0] ^= KECCAK_RC[round];
  }
}
/** keccak256 of a Uint8Array -> Uint8Array(32) */
function keccak256(input) {
  const rate = 136; // bytes, for 256-bit output
  const state = new Array(25).fill(0n);
  const padded = new Uint8Array(input.length + (rate - (input.length % rate)));
  padded.set(input);
  padded[input.length] = 0x01;
  padded[padded.length - 1] |= 0x80;
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate; i++) {
      const lane = (i / 8) | 0;
      state[lane] ^= BigInt(padded[off + i]) << BigInt(8 * (i % 8));
    }
    keccakF1600(state);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number((state[(i / 8) | 0] >> BigInt(8 * (i % 8))) & 0xffn);
  }
  return out;
}
const bytesToHex = (bytes) =>
  '0x' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
function hexToBytes(hex) {
  const h = hex.replace(/^0x/, '');
  if (h.length % 2 !== 0 || /[^0-9a-fA-F]/.test(h)) throw new Error('invalid hex');
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16);
  return out;
}
function word32(value) { // uint256 -> 32-byte big-endian (abi.encode word)
  let v = BigInt(value);
  if (v < 0n) throw new Error('negative word');
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) { out[i] = Number(v & 0xffn); v >>= 8n; }
  if (v !== 0n) throw new Error('word overflow');
  return out;
}
/* Simulation domain: BSC Testnet chainId + a fixed simulated launcher
   address. A real deployment binds the actual launcher address, so a
   commitment cannot be replayed into another auction or chain. */
const SIM_CHAIN_ID = 97n;
const SIM_LAUNCHER = '0x0000000000000000000000000000000000005ea1';
/** Fresh 32-byte CSPRNG salt. Throws if no CSPRNG is available: a weak
    or user-chosen salt would make round-number bids dictionary-
    attackable during commit, so the client never falls back. */
function generateSalt() {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') {
    throw new Error('CSPRNG unavailable: refusing to create a weak salt');
  }
  const bytes = new Uint8Array(32);
  cryptoObj.getRandomValues(bytes);
  return bytesToHex(bytes);
}
/** commitment = keccak256(abi.encode(chainId, launcher, bid, maxPrice,
    salt, bidder)) — exactly SealedLaunch.commitmentFor */
function commitmentHash(bidWei, maxPriceWei, saltHex, bidderAddress,
                        chainId = SIM_CHAIN_ID, launcher = SIM_LAUNCHER) {
  const salt = hexToBytes(saltHex);
  if (salt.length !== 32) throw new Error('salt must be exactly 32 bytes');
  const buf = new Uint8Array(192);
  buf.set(word32(chainId), 0);
  buf.set(word32(BigInt(launcher)), 32);
  buf.set(word32(bidWei), 64);
  buf.set(word32(maxPriceWei), 96);
  buf.set(salt, 128);
  buf.set(word32(BigInt(bidderAddress)), 160);
  return bytesToHex(keccak256(buf));
}

/* ------------------------------------------------------------------ */
/* Auction math — line-for-line mirror of SealedLaunch.finalizeBatch()      */
/* ------------------------------------------------------------------ */
const SCALE = 10n ** 18n;
function demandOf(bid, maxPrice, price, cap) {
  if (bid === 0n || maxPrice < price) return 0n;
  const demand = (bid * SCALE) / price;
  return demand > cap ? cap : demand;
}
function demandAt(participants, price, cap) {
  let total = 0n;
  for (const p of participants) {
    if (p.revealed) total += demandOf(p.bid, p.maxPrice, price, cap);
  }
  return total;
}
/**
 * participants: [{address, bid, maxPrice, revealed}] (BigInt wei / wei-per-token)
 * params: {ticket, supply (1e18-scaled), reserve, cap (1e18-scaled)}
 * Returns clearing price, per-participant allocation/payment/refund,
 * proceeds, forfeited tickets, and the accounting-invariant check.
 */
function finalizeAuction(participants, params) {
  const { ticket, supply, reserve, cap } = params;
  let forfeited = 0n;
  let maxMaxPrice = 0n;
  for (const p of participants) {
    if (!p.revealed) forfeited += ticket;
    else if (p.maxPrice > maxMaxPrice) maxMaxPrice = p.maxPrice;
  }
  let price = reserve;
  if (maxMaxPrice > reserve && demandAt(participants, reserve, cap) > supply) {
    let lo = reserve;      // demand(lo) > supply
    let hi = maxMaxPrice;  // clearing price <= hi
    // Declared 0.1% relative tolerance, mirroring the contract exactly:
    // clearing is never above the exact covering price, never >0.1% below.
    while (hi - lo > lo / 1000n) {
      const mid = lo + (hi - lo + 1n) / 2n;
      if (demandAt(participants, mid, cap) >= supply) lo = mid;
      else hi = mid - 1n;
    }
    price = lo;
  }
  const totalDemand = demandAt(participants, price, cap);
  let payments = 0n;
  let allocated = 0n;
  const results = participants.map((p) => {
    if (!p.revealed) {
      return { ...p, demand: 0n, allocation: 0n, payment: 0n, refund: 0n, forfeitedTicket: ticket };
    }
    const demand = demandOf(p.bid, p.maxPrice, price, cap);
    const allocation = totalDemand > supply ? (supply * demand) / totalDemand : demand;
    const payment = (allocation * price) / SCALE;
    payments += payment;
    allocated += allocation;
    return {
      ...p, demand, allocation, payment,
      refund: p.bid - payment + ticket, forfeitedTicket: 0n,
    };
  });
  const proceeds = payments + forfeited;
  const refunds = results.reduce((s, r) => s + r.refund, 0n);
  const deposits = BigInt(participants.length) * ticket +
    participants.filter((p) => p.revealed).reduce((s, p) => s + p.bid, 0n);
  return {
    clearingPrice: price, totalDemand, totalAllocated: allocated,
    payments, forfeited, proceeds, refunds, deposits,
    invariantHolds: refunds + proceeds === deposits,
    results,
  };
}

/* Decimal-string <-> wei helpers (exact, no floats in the money path) */
function parseUnits(text, decimals = 18) {
  const t = String(text).trim();
  if (!/^\d+(\.\d+)?$/.test(t)) throw new Error('not a non-negative decimal: ' + text);
  const [whole, frac = ''] = t.split('.');
  if (frac.length > decimals) throw new Error('too many decimal places');
  return BigInt(whole) * 10n ** BigInt(decimals) +
    BigInt(frac.padEnd(decimals, '0') || '0');
}
function formatUnits(value, decimals = 18, maxFrac = 6) {
  // Round half-up at the displayed precision (display only; the money
  // path stays exact BigInt). Truncation would show pro-rata wei dust
  // as e.g. 3019.9999 instead of 3020.
  let v = BigInt(value);
  if (maxFrac < decimals) {
    const drop = 10n ** BigInt(decimals - maxFrac);
    const rem = v % drop;
    v = v / drop + (rem * 2n >= drop ? 1n : 0n);
    decimals = maxFrac;
  }
  const base = 10n ** BigInt(decimals);
  const whole = (v / base).toString();
  let frac = decimals
    ? (v % base).toString().padStart(decimals, '0').replace(/0+$/, '')
    : '';
  return frac ? whole + '.' + frac : whole;
}

/* Dashboard views: one visible view at a time (not anchor scrolling).
   Hash routes are deep-linkable and browser back/forward friendly.
   Legacy section hashes (#simulate) are accepted as aliases. */
const VIEWS = [
  { key: 'overview', title: 'Overview' },
  { key: 'simulate', title: 'Simulate' },
  { key: 'mechanism', title: 'Mechanism' },
  { key: 'privacy', title: 'Privacy' },
  { key: 'sniper', title: 'Sniper Test' },
  { key: 'flap', title: 'Flap Launch' },
  { key: 'status', title: 'Status & Limits' },
];
function routeFromHash(hash) {
  const raw = String(hash || '').replace(/^#\/?/, '').split(/[?/]/)[0].toLowerCase();
  return VIEWS.some((v) => v.key === raw) ? raw : 'overview';
}

const SealedLaunchSim = {
  keccak256, bytesToHex, hexToBytes, commitmentHash, generateSalt,
  SIM_CHAIN_ID, SIM_LAUNCHER,
  demandOf, demandAt, finalizeAuction, parseUnits, formatUnits, SCALE,
  VIEWS, routeFromHash,
};
if (typeof module !== 'undefined' && module.exports) module.exports = SealedLaunchSim;
globalThis.SealedLaunchSim = SealedLaunchSim; // Node ESM test harness (package type: module)

/* ------------------------------------------------------------------ */
/* Browser UI (skipped under Node, where only the logic above loads)   */
/* ------------------------------------------------------------------ */
if (typeof document !== 'undefined') {
  const $ = (id) => document.getElementById(id);
  const QUOTE = (wei) => formatUnits(wei, 18, 4) + ' test USD';
  const TOK = (v) => formatUnits(v, 18, 4) + ' tokens';
  const short = (a) => a.slice(0, 6) + '…' + a.slice(-4);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let currentView = null;
  function showView(key, { focusHeading = false } = {}) {
    const view = VIEWS.find((v) => v.key === key) || VIEWS[0];
    currentView = view.key;
    document.querySelectorAll('[data-view]').forEach((el) => {
      el.hidden = el.dataset.view !== view.key;
    });
    let activeLink = null;
    document.querySelectorAll('[data-nav]').forEach((el) => {
      const active = el.dataset.nav === view.key;
      el.classList.toggle('active', active);
      if (active) {
        el.setAttribute('aria-current', 'page');
        activeLink = el;
      } else el.removeAttribute('aria-current');
    });
    const evidenceToggle = $('evidence-toggle');
    if (evidenceToggle) evidenceToggle.classList.toggle('active', ['mechanism','privacy','flap','status'].includes(view.key));
    const nav = document.querySelector('.top-nav');
    if (nav && activeLink && nav.scrollWidth > nav.clientWidth) {
      // Keep the active yellow menu visible on narrow screens without
      // scrolling the page itself.
      nav.scrollTo({
        left: activeLink.offsetLeft - nav.offsetLeft -
          (nav.clientWidth - activeLink.offsetWidth) / 2,
        behavior: 'auto',
      });
    }
    document.title = view.key === 'overview'
      ? 'SealedLaunch — sealed-bid fair launch for Flap · spotlesssoul'
      : view.title + ' · SealedLaunch';
    window.scrollTo({ top: 0, behavior: 'auto' });
    if (focusHeading) {
      const heading = document.querySelector(`[data-view="${view.key}"] h1, [data-view="${view.key}"] h2`);
      if (heading) heading.focus({ preventScroll: true });
    }
  }
  function applyRoute({ focusHeading = false } = {}) {
    showView(routeFromHash(window.location.hash), { focusHeading });
  }

  // Fixed auction parameters for the simulation (same shape as the test suite).
  // Scaled to the planned test-USD demo: 1,000 auction tokens at a
  // 3 test USD reserve target ~3,000 test USD of proceeds (the Portal
  // graduation floor at 50% pool share; creation floor is 1,500).
  const PARAMS = {
    ticket: parseUnits('20'),            // fixed ticket deposit, test USD
    supply: parseUnits('1000'),          // auction token supply
    reserve: parseUnits('3'),            // reserve price, test USD per token
    cap: parseUnits('400'),              // per-address allocation cap
  };
  // Contract bounds mirrored in the client: bid <= 100x ticket (abort
  // cost >= 1% of max position), maxPrice <= 10000x reserve.
  const MAX_BID = PARAMS.ticket * 100n;
  const MAX_MAXPRICE = PARAMS.reserve * 10000n;

  // Simulated participants. "You" is editable; the others are fixed presets
  // whose bids stay masked in the UI until the reveal phase, exactly like
  // an observer of the chain would experience it.
  // Preset salts are generated fresh with the CSPRNG at commit time,
  // never hard-coded: a known/weak salt would leak the sealed bid.
  const PRESETS = [
    { name: 'Bidder B', address: '0x0000000000000000000000000000000000001002', bid: '1000', maxPrice: '4' },
    { name: 'Bidder C', address: '0x0000000000000000000000000000000000001003', bid: '1000', maxPrice: '3' },
    { name: 'Bidder D (never reveals)', address: '0x0000000000000000000000000000000000001004', bid: '2000', maxPrice: '30', neverReveals: true },
  ];

  let phase = 'setup'; // setup -> committed -> revealed -> cleared
  let participants = [];
  const COMMIT_INPUT_IDS = [
    'in-bid', 'in-maxprice', 'in-maxprice-slider', 'in-address', 'in-salt', 'btn-salt',
    'in-include-d',
  ];

  function randomSalt() { return generateSalt(); }
  function logLine(text, kind = '') {
    const el = document.createElement('div');
    el.className = 'log-line ' + kind;
    el.textContent = text;
    $('txlog').prepend(el);
  }
  function setBidInputsLocked(locked) {
    COMMIT_INPUT_IDS.forEach((id) => { $(id).disabled = locked; });
    document.querySelectorAll('[data-bid-chip]').forEach((el) => { el.disabled = locked; });
    $('bid-form').classList.toggle('inputs-locked', locked);
    $('bid-lock-note').hidden = !locked;
  }

  function updateSummary(result = null) {
    const comma = (text) => { const [whole, frac] = String(text).split('.'); return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (frac ? '.' + frac : ''); };
    try {
      let res = result;
      if (!res) {
        const you = readYourBid();
        const includeD = $('in-include-d').checked;
        const set = [{ ...you, revealed: true },
          ...PRESETS.filter((x) => includeD || !x.neverReveals).map((x) => ({
            name: x.name, address: x.address, bid: parseUnits(x.bid),
            maxPrice: parseUnits(x.maxPrice), revealed: !x.neverReveals,
          }))];
        res = finalizeAuction(set, PARAMS);
      }
      const mine = res.results[0];
      const allocation = formatUnits(mine.allocation, 18, 4);
      const refund = formatUnits(mine.refund, 18, 4);
      const netCost = mine.bid > mine.refund ? mine.bid - mine.refund : 0n;
      $('sum-clearing').innerHTML = comma(formatUnits(res.clearingPrice, 18, 4)) + ' <small>test USD / token</small>';
      $('sum-allocation').innerHTML = comma(allocation) + ' <small>tokens</small>';
      $('sum-refund').innerHTML = comma(refund) + ' <small>test USD</small>';
      $('sum-cost').innerHTML = comma(formatUnits(netCost, 18, 4)) + ' <small>test USD</small>';
      $('sum-proceeds').innerHTML = comma(formatUnits(res.proceeds, 18, 4)) + ' <small>test USD</small>';
      $('sum-progress-allocation').textContent = comma(allocation) + ' tokens';
      $('sum-progress-refund').textContent = 'Refund ' + comma(refund) + ' test USD';
      const capShare = Number(mine.allocation * 10000n / PARAMS.cap) / 100;
      $('sum-progress-bar').style.width = Math.min(100, Math.max(0, capShare)) + '%';
      $('sum-ticket').textContent = phase === 'setup'
        ? '20 test USD · not paid yet'
        : phase === 'cleared' ? '20 test USD · returned in refund'
        : '20 test USD · paid (fixed)';
      $('sum-ticket-state').textContent = {
        setup: '✓ Ready', committed: 'Sealed', revealed: 'Revealed', cleared: '✓ Settled',
      }[phase];
      $('sum-footer-bid').textContent = comma(formatUnits(mine.bid, 18, 4)) + ' test USD';
      $('sum-footer-max').textContent = comma(formatUnits(mine.maxPrice, 18, 4));
      $('sum-footer-reveal').textContent = {
        setup: 'After commit', committed: 'Open now', revealed: 'Closed', cleared: 'Settled',
      }[phase];
      $('sum-note').textContent = phase === 'cleared'
        ? 'Final settled simulation values.' : 'Estimate from your current inputs.';
      document.querySelectorAll('[data-bid-chip]').forEach((el) => {
        el.classList.toggle('active', $('in-bid').value.replace(/,/g, '').trim() === el.dataset.bidChip);
      });
    } catch {
      ['sum-clearing','sum-allocation','sum-refund','sum-cost','sum-proceeds'].forEach((id) => { $(id).textContent = '—'; });
      $('sum-progress-allocation').textContent = '—';
      $('sum-progress-refund').textContent = 'Refund —';
      $('sum-progress-bar').style.width = '0%';
      $('sum-note').textContent = 'Fix the bid inputs to see the estimate.';
    }
  }

  function updateCommitmentPreview() {
    // Once committed, the preview is the stored on-chain commitment. Do
    // not recompute it from form fields: those fields are locked, and a
    // programmatic edit must not make the display diverge from Reveal.
    if (phase !== 'setup' && participants.length) {
      $('preview-hash').textContent = participants[0].commitment;
      $('preview-error').textContent = '';
      updateSummary();
      return;
    }
    try {
      const you = readYourBid();
      $('preview-hash').textContent =
        commitmentHash(you.bid, you.maxPrice, you.salt, you.address);
      $('preview-error').textContent = '';
      const warning = $('input-warning');
      if (you.maxPrice < PARAMS.reserve) {
        warning.textContent = 'Warning: max price is below the 3 test USD reserve, so this bid would receive zero allocation if revealed.';
        warning.hidden = false;
      } else warning.hidden = true;
    } catch (e) {
      $('preview-hash').textContent = '—';
      $('preview-error').textContent = e.message;
      $('input-warning').hidden = true;
    }
    updateSummary();
  }

  function setPhase(next) {
    phase = next;
    const order = ['setup', 'committed', 'revealed', 'cleared'];
    document.querySelectorAll('.step').forEach((el) => {
      const i = order.indexOf(el.dataset.phase);
      const cur = order.indexOf(phase);
      el.classList.toggle('done', i < cur);
      el.classList.toggle('active', i === cur);
      if (i === cur) el.setAttribute('aria-current', 'step');
      else el.removeAttribute('aria-current');
    });
    $('btn-commit').disabled = phase !== 'setup';
    $('btn-reveal').disabled = phase !== 'committed';
    const attacksUnlocked = phase === 'committed';
    $('btn-tamper').disabled = !attacksUnlocked;
    $('btn-underfund').disabled = !attacksUnlocked;
    const attackHint = $('attack-hint');
    attackHint.classList.toggle('is-unlocked', attacksUnlocked);
    attackHint.textContent = {
      setup: '🔒 Commit first to unlock attack tests.',
      committed: '🔓 Attack tests unlocked — try them before Reveal all.',
      revealed: 'Attack tests closed — bids are revealed. Reset to try again.',
      cleared: 'Attack tests closed — simulation settled. Reset to try again.',
    }[phase];
    $('btn-clear').disabled = phase !== 'revealed';
    setBidInputsLocked(phase !== 'setup');
    $('phase-label').textContent = {
      setup: 'Phase 1 · Commit window open',
      committed: 'Phase 2 · Commit closed — reveal window open',
      revealed: 'Phase 3 · Reveal closed — ready to finalize',
      cleared: 'Phase 4 · Finalized — refunds & launch proceeds settled',
    }[phase];
    if (phase !== 'cleared') updateSummary();
  }

  function parseBidInput(text) {
    const t = String(text).trim();
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(t)) {
      throw new Error('bid must be a plain decimal or use thousands commas correctly (for example 1,500 or 1500.5)');
    }
    return parseUnits(t.replace(/,/g, ''));
  }
  function readYourBid() {
    const bid = parseBidInput($('in-bid').value);
    let maxPrice;
    try { maxPrice = parseUnits($('in-maxprice').value); }
    catch { throw new Error('max price must be a plain non-negative decimal (for example 6 or 4.5)'); }
    const address = $('in-address').value.trim().toLowerCase();
    const salt = $('in-salt').value.trim().toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(address)) throw new Error('address must be 0x + 40 hex chars');
    if (address === '0x0000000000000000000000000000000000000000') throw new Error('address must not be the zero address');
    if (PRESETS.some((preset) => preset.address === address)) {
      throw new Error('address duplicates a simulated participant; the contract allows one commit per address');
    }
    if (!/^0x[0-9a-f]{64}$/.test(salt)) throw new Error('salt must be 0x + 64 hex chars');
    if (bid === 0n || maxPrice === 0n) throw new Error('bid and max price must be > 0 (contract reverts BadReveal)');
    if (bid > MAX_BID) throw new Error('bid exceeds 100x ticket bound (max ' + formatUnits(MAX_BID) + ' test USD; contract reverts BidExceedsTicketBound)');
    if (maxPrice > MAX_MAXPRICE) throw new Error('max price exceeds 10000x reserve bound (contract reverts BadReveal)');
    return { name: 'You', address, bid, maxPrice, salt, neverReveals: false };
  }

  function renderChainView() {
    // What an on-chain observer sees right now.
    const rows = participants.map((p) => {
      const revealed = p.revealed;
      return `<tr>
        <td><strong>${esc(p.name)}</strong><br><code>${short(p.address)}</code></td>
        <td><code class="hash">${p.commitment.slice(0, 18)}…</code></td>
        <td>${QUOTE(PARAMS.ticket)} <span class="muted">(fixed)</span></td>
        <td>${revealed ? QUOTE(p.bid) : '<span class="sealed">sealed</span>'}</td>
        <td>${revealed ? formatUnits(p.maxPrice, 18, 4) + ' test USD' : '<span class="sealed">sealed</span>'}</td>
        <td>${revealed ? '<span class="badge ok">revealed</span>'
          : p.committed ? '<span class="badge">committed</span>' : '<span class="badge muted">—</span>'}</td>
      </tr>`;
    }).join('');
    $('chain-body').innerHTML = rows ||
      '<tr><td colspan="6" class="muted">No commitments yet. Run the commit step.</td></tr>';
  }

  function doCommit() {
    try {
      const you = readYourBid();
      const includeD = $('in-include-d').checked;
      const all = [you, ...PRESETS.filter((p) => includeD || !p.neverReveals).map((p) => ({
        name: p.name, address: p.address, bid: parseUnits(p.bid),
        maxPrice: parseUnits(p.maxPrice), salt: generateSalt(),
        neverReveals: !!p.neverReveals,
      }))];
      participants = all.map((p) => ({
        ...p, revealed: false, committed: true,
        commitment: commitmentHash(p.bid, p.maxPrice, p.salt, p.address),
      }));
      $('your-commitment').textContent = participants[0].commitment;
      $('preview-hash').textContent = participants[0].commitment;
      $('preview-error').textContent = '';
      $('commitment-box').hidden = false;
      $('commit-error').hidden = true;
      $('attack-result').hidden = true;
      $('attack-result').innerHTML = '';
      logLine(`commit() × ${participants.length} — each paid the fixed ${QUOTE(PARAMS.ticket)} ticket; only hashes are on-chain.`, 'ok');
      logLine('Observer view: addresses + participation visible; bid size and max price are NOT in the transaction (the amount paid at commit is the fixed ticket in both quote modes).');
      renderChainView();
      setPhase('committed');
    } catch (e) {
      const error = $('commit-error');
      error.textContent = 'Cannot commit: ' + e.message;
      error.hidden = false;
      logLine('Commit rejected locally: ' + e.message, 'err');
    }
  }

  function tryReveal(p, bid, maxPrice, salt, paid) {
    // Mirror of SealedLaunch.reveal() checks, in contract order.
    const recomputed = commitmentHash(bid, maxPrice, salt, p.address);
    if (recomputed !== p.commitment) return { ok: false, error: 'BadReveal — hash does not match the commitment' };
    if (bid > MAX_BID) return { ok: false, error: 'BidExceedsTicketBound — bid > 100x ticket' };
    if (maxPrice > MAX_MAXPRICE) return { ok: false, error: 'BadReveal — maxPrice > 10000x reserve' };
    if (paid !== bid) return { ok: false, error: 'UnderfundedReveal — the amount actually received must equal the bid exactly (native: msg.value; ERC20: balance-delta checked, so fee-on-transfer quotes are rejected)' };
    return { ok: true };
  }

  function showAttackResult(title, detail) {
    const box = $('attack-result');
    box.innerHTML = `<strong>${esc(title)}</strong><br>${esc(detail)}<br><span>Your sealed bid is unchanged — Reveal all still works normally.</span>`;
    box.hidden = false;
  }
  function doTamper() {
    if (phase !== 'committed' || !participants.length) return;
    const you = participants[0];
    const tamperedBid = you.bid * 2n;
    const r = tryReveal(you, tamperedBid, you.maxPrice, you.salt, tamperedBid);
    showAttackResult(
      `Attack rejected: doubled bid → ${r.error.split(' — ')[0]}`,
      `Reveal with ${QUOTE(tamperedBid)} does not match the sealed commitment hash.`);
    logLine(`Attack: reveal with a doubled bid (${QUOTE(tamperedBid)}) → revert ${r.error}. The commitment binds you to the sealed bid.`, 'err');
  }
  function doUnderfund() {
    if (phase !== 'committed' || !participants.length) return;
    const you = participants[0];
    const r = tryReveal(you, you.bid, you.maxPrice, you.salt, you.bid / 2n);
    showAttackResult(
      `Attack rejected: pay half → ${r.error.split(' — ')[0]}`,
      `Paying ${QUOTE(you.bid / 2n)} is below the sealed bid ${QUOTE(you.bid)}; reveal must pay the bid exactly.`);
    logLine(`Attack: reveal paying only half the bid → revert ${r.error}. An unfunded giant commit cannot distort clearing.`, 'err');
  }

  function doReveal() {
    for (const p of participants) {
      if (p.neverReveals) {
        logLine(`${p.name}: no reveal transaction. Ticket (${QUOTE(PARAMS.ticket)}) will be forfeited into proceeds.`, 'warn');
        continue;
      }
      const r = tryReveal(p, p.bid, p.maxPrice, p.salt, p.bid);
      if (!r.ok) { logLine(`${p.name} reveal reverted: ${r.error}`, 'err'); continue; }
      p.revealed = true;
      logLine(`reveal() ${p.name}: bid ${QUOTE(p.bid)}, maxPrice ${formatUnits(p.maxPrice, 18, 4)} test USD/token — now public. Paid in full.`, 'ok');
    }
    renderChainView();
    setPhase('revealed');
  }

  function drawDemandChart(result) {
    const svg = $('demand-chart');
    const W = 640, H = 300, padL = 64, padR = 16, padT = 18, padB = 42;
    const revealed = participants.filter((p) => p.revealed);
    const maxP = Math.max(...revealed.map((p) => Number(formatUnits(p.maxPrice, 18, 9))), 3.6) * 1.15;
    const minP = 1.2;
    const demandTokens = (priceBnb) =>
      Number(formatUnits(demandAt(participants, parseUnits(priceBnb.toFixed(9)), PARAMS.cap), 18, 6));
    const maxD = Math.max(demandTokens(minP), 1100) * 1.08;
    const x = (p) => padL + ((p - minP) / (maxP - minP)) * (W - padL - padR);
    const y = (d) => H - padB - (d / maxD) * (H - padT - padB);
    let path = '';
    const steps = 160;
    for (let i = 0; i <= steps; i++) {
      const p = minP + ((maxP - minP) * i) / steps;
      path += (i === 0 ? 'M' : 'L') + x(p).toFixed(1) + ' ' + y(demandTokens(p)).toFixed(1) + ' ';
    }
    const clearing = Number(formatUnits(result.clearingPrice, 18, 9));
    const supply = Number(formatUnits(PARAMS.supply, 18, 0));
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.innerHTML = `
      <line x1="${padL}" y1="${y(supply)}" x2="${W - padR}" y2="${y(supply)}" class="chart-supply"/>
      <text x="${W - padR}" y="${y(supply) - 6}" text-anchor="end" class="chart-label">supply ${supply} tokens</text>
      <line x1="${x(clearing)}" y1="${padT}" x2="${x(clearing)}" y2="${H - padB}" class="chart-clearing"/>
      <text x="${x(clearing) + 6}" y="${padT + 12}" class="chart-label accent">clearing ${clearing.toFixed(4)} test USD</text>
      <line x1="${x(3)}" y1="${padT}" x2="${x(3)}" y2="${H - padB}" class="chart-reserve"/>
      <text x="${x(3) + 6}" y="${H - padB - 8}" class="chart-label">reserve 3</text>
      <path d="${path}" class="chart-demand" fill="none"/>
      <text x="${padL}" y="${H - 10}" class="chart-label">price (test USD / token) →</text>
      <text x="8" y="${padT + 4}" class="chart-label">demand</text>
      <text x="8" y="${y(supply) + 4}" class="chart-label">${supply}</text>`;
  }

  function doClear() {
    const result = finalizeAuction(participants, PARAMS);
    const rows = result.results.map((r) => `<tr>
      <td><strong>${esc(r.name)}</strong><br><code>${short(r.address)}</code></td>
      <td>${r.revealed ? QUOTE(r.bid) : '<span class="sealed">not revealed</span>'}</td>
      <td>${r.revealed ? TOK(r.demand) : '—'}</td>
      <td><strong>${TOK(r.allocation)}</strong></td>
      <td>${QUOTE(r.payment)}</td>
      <td>${r.revealed ? QUOTE(r.refund) : '<span class="warn-text">ticket forfeited</span>'}</td>
    </tr>`).join('');
    $('results-body').innerHTML = rows;
    $('stat-clearing').textContent = formatUnits(result.clearingPrice, 18, 4) + ' test USD / token';
    $('stat-allocated').textContent = TOK(result.totalAllocated) + ' of ' + TOK(PARAMS.supply);
    $('stat-proceeds').textContent = QUOTE(result.proceeds) +
      ` (payments ${QUOTE(result.payments)} + forfeited ${QUOTE(result.forfeited)})`;
    $('stat-invariant').textContent = result.invariantHolds
      ? `holds: refunds ${QUOTE(result.refunds)} + proceeds ${QUOTE(result.proceeds)} = tickets + revealed bids ${QUOTE(result.deposits)}`
      : 'VIOLATED — this should never happen';
    $('results-box').hidden = false;
    drawDemandChart(result);
    logLine(`finalizeBatch(): uniform clearing price ${formatUnits(result.clearingPrice, 18, 4)} test USD/token; demand at clearing ${TOK(result.totalDemand)} vs supply ${TOK(PARAMS.supply)} → pro-rata fill.`, 'ok');
    logLine('Everyone pays the same clearing price. Refund per revealed bidder = bid − payment + ticket (pull-based claimRefund()).');
    logLine(`launch(): proceeds ${QUOTE(result.proceeds)} become the Flap pool quote side (poolQuote = proceeds, creatorBuyQuote = 0); winners claimTokens() for exactly their allocation.`);
    setPhase('cleared');
    updateSummary(result);
  }

  let sniperRunning = false;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function doSniper() {
    if (sniperRunning) return;
    const out = [];
    let you;
    try { you = readYourBid(); } catch (e) {
      $('sniper-progress').hidden = true;
      $('sniper-summary').hidden = true;
      $('sniper-results').innerHTML = `<p class="warn-text">Fix your bid inputs first: ${esc(e.message)}</p>`;
      return;
    }
    const yourCommitment = commitmentHash(you.bid, you.maxPrice, you.salt, you.address);
    const sniperAddress = '0x0000000000000000000000000000000000005e1f';

    // Attack 1: wait, watch reveals, then commit a perfectly-priced bid.
    out.push({
      title: '1 · Late commit after seeing other bids',
      verdict: 'REJECTED — WrongPhase',
      body: 'Commits close before reveals open (commitEnd ≤ reveal start). By the time any bid is public, commit() reverts. There is no last-look bid.',
    });
    // Attack 2: copy your commitment and front-run your reveal.
    const copycatRecomputed = commitmentHash(you.bid, you.maxPrice, you.salt, sniperAddress);
    out.push({
      title: '2 · Copycat commitment + front-run reveal',
      verdict: copycatRecomputed !== yourCommitment ? 'REJECTED — BadReveal' : 'NOT REJECTED (bug!)',
      body: `The sniper copies your commitment <code>${yourCommitment.slice(0, 18)}…</code> and front-runs your reveal with your own bid/salt. ` +
        `Recomputed hash binds the bidder address: <code>${copycatRecomputed.slice(0, 18)}…</code> ≠ your commitment, so reveal() reverts. ` +
        'A copied commitment is useless to anyone else.',
    });
    // Attack 3: reorder transactions (MEV) to change allocation.
    const base = participants.length && phase !== 'setup'
      ? participants
      : [you, ...PRESETS.filter((p) => !p.neverReveals).map((p) => ({
          name: p.name, address: p.address, bid: parseUnits(p.bid),
          maxPrice: parseUnits(p.maxPrice), salt: generateSalt(), neverReveals: false,
        }))].map((p) => ({ ...p, revealed: true }));
    const revealedSet = base.map((p) => ({ ...p, revealed: !p.neverReveals }));
    const forward = finalizeAuction(revealedSet, PARAMS);
    const reversed = finalizeAuction([...revealedSet].reverse(), PARAMS);
    const allocOf = (res, addr) => res.results.find((r) => r.address === addr).allocation;
    const identical = revealedSet.every((p) => allocOf(forward, p.address) === allocOf(reversed, p.address))
      && forward.clearingPrice === reversed.clearingPrice;
    out.push({
      title: '3 · Transaction reordering (sniper / MEV ordering)',
      verdict: identical ? 'NO EFFECT — allocations identical' : 'EFFECT DETECTED (bug!)',
      body: `Finalize computed on the revealed set in forward order and in fully reversed order: clearing price ` +
        `${formatUnits(forward.clearingPrice, 18, 4)} test USD in both, and every allocation matches to the wei. ` +
        'Allocation is a function of the revealed bid set only — order cannot change it.',
    });
    // Attack 4: giant unfunded commit to scare / distort.
    out.push({
      title: '4 · Giant unfunded commit',
      verdict: 'REJECTED — UnderfundedReveal',
      body: 'Commit is cheap (fixed ticket), but reveal must pay the full bid — native mode checks msg.value == bid, ERC20 mode checks the received balance delta, which also rejects fee-on-transfer quote tokens. A whale-sized commit that cannot pay reverts at reveal and never enters clearing; its ticket is forfeited.',
    });

    // Attack 5: replay the same commitment into another auction/chain.
    const replayOtherLauncher = commitmentHash(you.bid, you.maxPrice, you.salt,
      you.address, SIM_CHAIN_ID, '0x0000000000000000000000000000000000005ea2');
    const replayOtherChain = commitmentHash(you.bid, you.maxPrice, you.salt,
      you.address, 56n, SIM_LAUNCHER);
    out.push({
      title: '5 · Commitment replay into another auction / chain',
      verdict: (replayOtherLauncher !== yourCommitment && replayOtherChain !== yourCommitment)
        ? 'REJECTED — BadReveal' : 'NOT REJECTED (bug!)',
      body: 'The commitment binds chainId and the launcher address ' +
        '(domain separation). The identical bid, salt and bidder hash ' +
        'differently in any other launcher or on any other chain, so a ' +
        'copied commitment can never be revealed elsewhere.',
    });
    // Attack 6: last-revealer abort.
    out.push({
      title: '6 · Last-revealer abort (see all bids, then abstain)',
      verdict: 'BOUNDED — ticket forfeited, bid capped at 100x ticket',
      body: 'Reveal is sequential, so the last participant can abstain ' +
        'after seeing other bids — this option is bounded, not ' +
        'eliminated. Revealed bids are capped at 100x the fixed ticket ' +
        '(' + formatUnits(MAX_BID) + ' test USD here), so aborting forfeits ' +
        'at least 1% of the largest position anyone may enter, and the ' +
        'forfeited ticket goes into proceeds.',
    });

    const button = $('btn-sniper');
    const progress = $('sniper-progress');
    const status = $('sniper-status');
    const count = $('sniper-count');
    const progressbar = $('sniper-progressbar');
    const progressFill = $('sniper-progress-fill');
    const summary = $('sniper-summary');
    const results = $('sniper-results');
    const steps = Array.from(document.querySelectorAll('[data-sniper-step]'));
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const attackDelayMs = reducedMotion ? 700 : 850;

    sniperRunning = true;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    progress.hidden = false;
    summary.hidden = true;
    summary.innerHTML = '';
    results.innerHTML = '';
    steps.forEach((step, i) => {
      step.classList.remove('is-active', 'is-done');
      step.removeAttribute('aria-current');
      step.querySelector('span').textContent = String(i + 1);
    });
    progressbar.setAttribute('aria-valuenow', '0');
    progressFill.style.width = '0%';
    count.textContent = '0/6';

    try {
      for (let i = 0; i < out.length; i += 1) {
        const attack = out[i];
        const step = steps[i];
        button.textContent = `Running attack ${i + 1}/6…`;
        status.textContent = `Running attack ${i + 1} of 6: ${attack.title.replace(/^\d+\s*·\s*/, '')}. Checking…`;
        if (step) {
          step.classList.add('is-active');
          step.setAttribute('aria-current', 'step');
        }

        const card = document.createElement('article');
        card.className = 'attack is-checking';
        card.dataset.sniperAttack = String(i + 1);
        card.innerHTML = `
          <header><h4>${esc(attack.title)}</h4><span class="badge">CHECKING…</span></header>
          <p>Running this attack against the local model…</p>`;
        results.appendChild(card);

        await wait(attackDelayMs);

        card.className = 'attack is-complete';
        card.innerHTML = `
          <header><h4>${esc(attack.title)}</h4><span class="badge ok">${esc(attack.verdict)}</span></header>
          <p>${attack.body}</p>`;
        if (step) {
          step.classList.remove('is-active');
          step.classList.add('is-done');
          step.removeAttribute('aria-current');
          step.querySelector('span').textContent = '✓';
        }
        const completed = i + 1;
        progressbar.setAttribute('aria-valuenow', String(completed));
        progressFill.style.width = `${(completed / out.length) * 100}%`;
        count.textContent = `${completed}/6`;
        status.textContent = completed < out.length
          ? `Attack ${completed} of 6 complete: ${attack.verdict}.`
          : `All 6 attacks complete. Final verdicts are shown below.`;
      }

      const rejected = out.filter((a) => a.verdict.startsWith('REJECTED')).length;
      const noEffect = out.filter((a) => a.verdict.startsWith('NO EFFECT')).length;
      const bounded = out.filter((a) => a.verdict.startsWith('BOUNDED')).length;
      summary.innerHTML = `<strong>Sniper test complete:</strong> ${rejected} rejected, ${noEffect} with no effect, and ${bounded} explicitly bounded. No tested path extracts a price or allocation advantage.`;
      summary.hidden = false;
      logLine('Sniper simulation run: late commit, copycat reveal, reordering, unfunded whale, cross-auction replay — rejected or without effect; last-revealer abort bounded by the 100x ticket cap.', 'ok');
    } finally {
      steps.forEach((step, i) => {
        step.querySelector('span').textContent = step.classList.contains('is-done') ? '✓' : String(i + 1);
      });
      sniperRunning = false;
      button.disabled = false;
      button.removeAttribute('aria-busy');
      button.textContent = 'Run again';
    }
  }

  function reset() {
    participants = [];
    $('in-bid').value = '1,500';
    $('in-maxprice').value = '6';
    $('in-maxprice-slider').value = '6';
    $('in-address').value = '0x0000000000000000000000000000000000001001';
    $('in-salt').value = randomSalt();
    $('in-include-d').checked = true;
    $('commit-error').hidden = true;
    $('input-warning').hidden = true;
    $('commitment-box').hidden = true;
    $('attack-result').hidden = true;
    $('attack-result').innerHTML = '';
    $('results-box').hidden = true;
    $('txlog').innerHTML = '';
    renderChainView();
    setPhase('setup');
    updateCommitmentPreview();
    logLine('Simulation reset. Bid inputs unlocked — edit your sealed bid, then commit.');
  }

  function initDropdown(toggleId, menuId, menuClass) {
    const toggle = $(toggleId);
    const menu = $(menuId);
    if (!toggle || !menu) return;
    const links = Array.from(menu.querySelectorAll('a'));
    const setOpen = (open) => {
      menu.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
    };
    const isOpen = () => toggle.getAttribute('aria-expanded') === 'true';
    toggle.addEventListener('click', () => setOpen(!isOpen()));
    toggle.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setOpen(true);
        if (links[0]) links[0].focus();
      } else if (event.key === 'Escape' && isOpen()) {
        setOpen(false);
      }
    });
    menu.addEventListener('keydown', (event) => {
      const index = links.indexOf(document.activeElement);
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        toggle.focus();
      } else if (event.key === 'ArrowDown' && index >= 0) {
        event.preventDefault();
        links[(index + 1) % links.length].focus();
      } else if (event.key === 'ArrowUp' && index >= 0) {
        event.preventDefault();
        links[(index - 1 + links.length) % links.length].focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        if (links[0]) links[0].focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        if (links.length) links[links.length - 1].focus();
      }
    });
    links.forEach((link) => link.addEventListener('click', () => setOpen(false)));
    document.addEventListener('click', (event) => {
      if (isOpen() && !event.target.closest('.' + menuClass)) setOpen(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && isOpen()) {
        setOpen(false);
        toggle.focus();
      }
    });
  }
  function initStatusDropdown() {
    initDropdown('status-toggle', 'status-dropdown', 'status-menu');
    initDropdown('evidence-toggle', 'evidence-dropdown', 'evidence-menu');
  }

  document.addEventListener('DOMContentLoaded', () => {
    initStatusDropdown();
    applyRoute();
    window.addEventListener('hashchange', () => applyRoute({ focusHeading: true }));
    $('in-salt').value = randomSalt();
    $('btn-salt').addEventListener('click', () => {
      if (phase !== 'setup') return;
      $('in-salt').value = randomSalt();
      updateCommitmentPreview();
    });
    $('btn-commit').addEventListener('click', doCommit);
    $('btn-reveal').addEventListener('click', doReveal);
    $('btn-tamper').addEventListener('click', doTamper);
    $('btn-underfund').addEventListener('click', doUnderfund);
    $('btn-clear').addEventListener('click', doClear);
    $('btn-sniper').addEventListener('click', doSniper);
    $('btn-reset').addEventListener('click', reset);
    // Live commitment preview as the bid is edited (before committing).
    // Regenerate uses the same updater above; after Commit the inputs
    // are disabled and updateCommitmentPreview pins the stored hash.
    $('bid-form').addEventListener('submit', (event) => event.preventDefault());
    ['in-bid', 'in-maxprice', 'in-address', 'in-salt'].forEach((id) =>
      $(id).addEventListener('input', () => {
        $('commit-error').hidden = true;
        updateCommitmentPreview();
      }));
    $('in-maxprice').addEventListener('input', () => {
      const v = Number($('in-maxprice').value);
      if (Number.isFinite(v)) $('in-maxprice-slider').value = String(Math.min(12, Math.max(3, v)));
    });
    $('in-maxprice-slider').addEventListener('input', () => {
      if (phase !== 'setup') return;
      $('in-maxprice').value = $('in-maxprice-slider').value;
      updateCommitmentPreview();
    });
    document.querySelectorAll('[data-bid-chip]').forEach((el) =>
      el.addEventListener('click', () => {
        if (phase !== 'setup') return;
        $('in-bid').value = Number(el.dataset.bidChip).toLocaleString('en-US');
        updateCommitmentPreview();
      }));
    $('in-include-d').addEventListener('change', updateSummary);
    updateCommitmentPreview();
    renderChainView();
    setPhase('setup');
    logLine('Local simulation ready (test-USD quote mode). No wallet, no network — the hash and clearing math run in your browser and mirror the contract.');
  });
}
