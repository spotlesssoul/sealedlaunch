// Local checks for the SealedLaunch dashboard simulation logic.
// Run: node dashboard/test-dashboard.mjs   (no network, no install)
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

await import('./app.js'); // classic browser script; exposes globalThis.SealedLaunchSim
const sim = globalThis.SealedLaunchSim;
const { keccak256, bytesToHex, commitmentHash, generateSalt, SIM_CHAIN_ID, SIM_LAUNCHER, finalizeAuction, parseUnits, formatUnits, VIEWS, routeFromHash } = sim;

let passed = 0, failed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log('PASS', name); }
  catch (e) { failed++; console.log('FAIL', name, '-', e.message); }
}
const eq = (a, b, msg) => { if (a !== b) throw new Error(`${msg}: ${a} != ${b}`); };
const ok = (c, msg) => { if (!c) throw new Error(msg); };

check('keccak256 known vectors (empty, "abc")', () => {
  eq(bytesToHex(keccak256(new Uint8Array(0))),
    '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470', 'empty');
  eq(bytesToHex(keccak256(new TextEncoder().encode('abc'))),
    '0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45', 'abc');
});

check('commitment matches @noble/hashes abi.encode reference (if vendored)', () => {
  // Same dependency-resolution trick as ../test/run-tests.mjs; skip cleanly
  // if the sibling project that vendors @noble/hashes is absent.
  const here = dirname(fileURLToPath(import.meta.url));
  let keccak_256;
  for (const cand of [join(here, '..', 'package.json'),
                      join(here, '..', '..', 'projects', 'bnb-nym-integrity', 'package.json')]) {
    try { keccak_256 = createRequire(cand)('@noble/hashes/sha3.js').keccak_256; break; }
    catch { /* try next */ }
  }
  if (!keccak_256) { console.log('  (skipped: @noble/hashes not vendored here)'); return; }
  const word = (v) => Buffer.from(BigInt(v).toString(16).padStart(64, '0'), 'hex');
  const bid = parseUnits('2'), maxPrice = parseUnits('0.004');
  const salt = '0x' + 'ab'.repeat(32);
  const bidder = '0x0000000000000000000000000000000000001001';
  const ref = '0x' + Buffer.from(keccak_256(Buffer.concat([
    word(SIM_CHAIN_ID), word(BigInt(SIM_LAUNCHER)),
    word(bid), word(maxPrice), Buffer.from(salt.slice(2), 'hex'), word(BigInt(bidder)),
  ]))).toString('hex');
  eq(commitmentHash(bid, maxPrice, salt, bidder), ref, 'commitment');
});

check('copycat commitment is useless (bidder bound into hash)', () => {
  const salt = '0x' + '11'.repeat(32);
  const mine = commitmentHash(parseUnits('2'), parseUnits('0.004'), salt,
    '0x0000000000000000000000000000000000001001');
  const copycat = commitmentHash(parseUnits('2'), parseUnits('0.004'), salt,
    '0x0000000000000000000000000000000000005e1f');
  ok(mine !== copycat, 'hash must differ per bidder');
});

const PARAMS = {
  ticket: parseUnits('0.02'), supply: parseUnits('1000'),
  reserve: parseUnits('0.001'), cap: parseUnits('400'),
};
const P = (n, bid, maxPrice, revealed = true) => ({
  name: n, address: '0x' + n.charCodeAt(0).toString(16).padStart(40, '0'),
  bid: parseUnits(bid), maxPrice: parseUnits(maxPrice), revealed,
});

check('dashboard default scenario = contract happy path + forfeited ticket', () => {
  // Same bids as test/run-tests.mjs BIDS, plus a non-revealer.
  const r = finalizeAuction([
    P('A', '2', '0.004'), P('B', '1', '0.002'), P('C', '1', '0.001'),
    P('D', '2', '0.010', false), // never reveals; bid at 100x ticket bound
  ], PARAMS);
  eq(r.clearingPrice, PARAMS.reserve, 'clearing = reserve');
  for (const res of r.results.slice(0, 3)) {
    eq(res.allocation, (1000n * 10n ** 18n) / 3n, 'pro-rata 1000/3');
    eq(res.refund, res.bid - res.payment + PARAMS.ticket, 'refund formula');
  }
  eq(r.forfeited, PARAMS.ticket, 'non-revealer ticket forfeited');
  eq(r.proceeds, r.payments + PARAMS.ticket, 'proceeds = payments + forfeited');
  ok(r.invariantHolds, 'refunds + proceeds == tickets + revealed bids');
});

check('clearing price rises above reserve; uniform price for all', () => {
  const r = finalizeAuction(
    [P('A', '2', '0.004'), P('B', '1', '0.002'), P('C', '1', '0.001')],
    { ...PARAMS, supply: parseUnits('500') });
  // Exact covering price is 0.002; declared 0.1% tolerance applies.
  ok(r.clearingPrice <= parseUnits('0.002'), 'clearing <= exact 0.002');
  ok(r.clearingPrice > parseUnits('0.001998'), 'clearing within 0.1% of exact');
  ok(r.results[0].allocation <= parseUnits('250') &&
     r.results[0].allocation > parseUnits('249'), 'A allocation ~250');
  eq(r.results[0].allocation, r.results[1].allocation, 'A and B equal demand, equal fill');
  eq(r.results[2].allocation, 0n, 'C priced out (maxPrice < clearing)');
  ok(r.results[0].payment <= parseUnits('0.5') &&
     r.results[0].payment > parseUnits('0.499'), 'A pays clearing (~0.5), not max');
  eq(r.results[2].refund, parseUnits('1.02'), 'C full bid + ticket back');
  ok(r.invariantHolds, 'invariant');
});

check('sniper reordering cannot change allocations', () => {
  const set = [P('A', '2', '0.004'), P('B', '1', '0.002'), P('C', '1', '0.001')];
  const fwd = finalizeAuction(set, PARAMS);
  const rev = finalizeAuction([...set].reverse(), PARAMS);
  eq(fwd.clearingPrice, rev.clearingPrice, 'same clearing');
  for (const p of set) {
    eq(fwd.results.find((x) => x.address === p.address).allocation,
       rev.results.find((x) => x.address === p.address).allocation,
       'same allocation for ' + p.name);
  }
});

check('parse/format units round-trip, no floats', () => {
  eq(parseUnits('0.001'), 10n ** 15n, 'parse 0.001');
  eq(formatUnits(parseUnits('2.5')), '2.5', 'round-trip');
  eq(formatUnits((1000n * 10n ** 18n) / 3n, 18, 4), '333.3333', 'format pro-rata');
});

check('domain separation: replay across launcher/chain hashes differ', () => {
  const salt = '0x' + '22'.repeat(32);
  const base = commitmentHash(parseUnits('2'), parseUnits('0.004'), salt,
    '0x0000000000000000000000000000000000001001');
  const otherLauncher = commitmentHash(parseUnits('2'), parseUnits('0.004'), salt,
    '0x0000000000000000000000000000000000001001', SIM_CHAIN_ID,
    '0x0000000000000000000000000000000000005ea2');
  const otherChain = commitmentHash(parseUnits('2'), parseUnits('0.004'), salt,
    '0x0000000000000000000000000000000000001001', 56n, SIM_LAUNCHER);
  ok(base !== otherLauncher, 'launcher bound into hash');
  ok(base !== otherChain, 'chainId bound into hash');
});

check('CSPRNG salt: 32 bytes, fresh each call, weak lengths rejected', () => {
  const a = generateSalt(), b = generateSalt();
  ok(/^0x[0-9a-f]{64}$/.test(a), 'salt is 32 bytes hex');
  ok(a !== b, 'salts differ across calls');
  let threw = false;
  try {
    commitmentHash(1n, 1n, '0x1234', '0x0000000000000000000000000000000000001001');
  } catch { threw = true; }
  ok(threw, 'short salt rejected');
});

check('clearing tolerance: within 0.1% below exact covering price', () => {
  // 200 identical bids of 2 at max 10 (reserve 0.001): exact covering
  // price for 1000 supply is 0.4; model must land in (0.3996, 0.4].
  const set = Array.from({ length: 200 }, (_, i) => ({
    name: 'P' + i, address: '0x' + (0x3000 + i).toString(16).padStart(40, '0'),
    bid: parseUnits('2'), maxPrice: parseUnits('10'), revealed: true,
  }));
  const r = finalizeAuction(set, { ...PARAMS, cap: parseUnits('1000') });
  ok(r.clearingPrice <= parseUnits('0.4'), 'never above exact price');
  ok(r.clearingPrice > parseUnits('0.3996'), 'within 0.1% below exact');
  ok(r.invariantHolds, 'invariant under tolerance clearing');
});

check('hash routing: seven views, deep links, legacy aliases, fallback', () => {
  eq(VIEWS.map((v) => v.key).join(','),
     'overview,simulate,mechanism,privacy,sniper,flap,status', 'view order');
  for (const v of VIEWS) eq(routeFromHash('#/' + v.key), v.key, 'route ' + v.key);
  eq(routeFromHash('#simulate'), 'simulate', 'legacy hash alias');
  eq(routeFromHash('#/status?from=overview'), 'status', 'query tolerated');
  eq(routeFromHash(''), 'overview', 'empty hash fallback');
  eq(routeFromHash('#/does-not-exist'), 'overview', 'unknown route fallback');
});

check('multi-view shell: sticky top menu, BNB theme, honest status', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const html = readFileSync(join(here, 'index.html'), 'utf8');
  const css = readFileSync(join(here, 'styles.css'), 'utf8');
  const js = readFileSync(join(here, 'app.js'), 'utf8');
  for (const v of VIEWS) {
    ok(html.includes(`data-nav="${v.key}"`), 'top-menu link ' + v.key);
    ok(html.includes(`href="#/${v.key}"`), 'hash route link ' + v.key);
    ok(html.includes(`data-view="${v.key}"`), 'view section ' + v.key);
  }
  eq((html.match(/class="view[^"]*"[^>]*hidden/g) || []).length, 6,
     'six non-overview views start hidden');
  ok(!/data-view="overview"[^>]*hidden/.test(html), 'overview visible by default');
  ok(css.includes('.view[hidden]'), 'hidden views are display:none');
  ok(css.includes('.top-link.active'), 'active top-menu state styled');
  ok(css.includes('--accent: #f0b90b') && css.includes('--bg: #0b0e11') &&
     css.includes('--surface: #181a20'),
     'BNB Chain yellow/black palette is the dashboard identity');
  ok(!/#2dd4bf|#0e7a6d|45,\s*212,\s*191/i.test(css + html),
     'old teal identity colors are removed');
  ok(/\.top-link\.active\s*\{[^}]*color:\s*var\(--on-accent\);[^}]*background:\s*var\(--accent\);/s.test(css),
     'active menu uses black text on BNB yellow');
  ok(/\.button\.primary\s*\{[^}]*background:\s*var\(--accent\);[^}]*color:\s*var\(--on-accent\);/s.test(css),
     'primary buttons use black text on BNB yellow');
  ok(html.includes('name="theme-color" content="#0b0e11"') &&
     html.includes('BNB Privacy Hackathon · Flap track · by spotlesssoul'),
     'browser theme and header carry BNB project context');
  ok(html.includes('class="top-menu"') && html.includes('class="top-nav"'),
     'navigation is a top menu, not a sidebar');
  ok(!html.includes('sidebar') && !css.includes('.sidebar'),
     'no sidebar shell remains');
  ok(/\.top-menu\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;/s.test(css),
     'top menu stays sticky at page top');
  ok(/\.top-link\s*\{[^}]*min-height:\s*36px;[^}]*font-size:\s*\.875rem;/s.test(css) &&
     css.includes('.logo { width: 26px; height: 26px;') &&
     css.includes('.top-link svg { width: 15px; height: 15px;'),
     'desktop top menu is compact and proportional, not banner-sized');
  ok(/@media \(max-width: 560px\)[\s\S]*?\.top-link \{ min-height: 42px;/.test(css),
     'mobile top-menu links keep a usable touch target while staying compact');
  ok(html.includes('funding blocker 3.75 tBNB'), 'funding blocker visible in header');
  ok(js.includes('el.hidden = el.dataset.view !== view.key'),
     'menu click replaces the active view instead of anchor-scrolling');
  ok(js.includes("window.scrollTo({ top: 0"),
     'new view starts at the top below the sticky menu');
  ok(js.includes('nav.scrollTo({') && js.includes('activeLink.offsetLeft'),
     'active menu is scrolled into view inside the mobile top nav');
  ok(css.includes('.attack-grid > *') && css.includes('min-width: 0; overflow-wrap: anywhere;'),
     'attack cards cannot force mobile page overflow');
  ok(html.includes('class="privacy-table"') && css.includes('table.privacy-table { min-width: 0;'),
     'privacy table fits mobile without clipped columns');
  ok(html.includes('Dashboard published; contracts not deployed live; project not submitted'),
     'honest deployment status');
  ok(html.includes('149161960') && html.includes('118 assertions'),
     'fork evidence claim present');
  ok(!/panggabean|@gmail\.com/i.test(html), 'no personal name/email in dashboard');
});

check('simulation controls survive view switching (single DOM, no reload)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const html = readFileSync(join(here, 'index.html'), 'utf8');
  const js = readFileSync(join(here, 'app.js'), 'utf8');
  for (const id of ['btn-commit', 'btn-reveal', 'btn-clear', 'btn-reset',
                    'btn-tamper', 'btn-underfund', 'btn-sniper', 'chain-body',
                    'txlog', 'results-box', 'sniper-results']) {
    eq((html.match(new RegExp(`id="${id}"`, 'g')) || []).length, 1, 'unique #' + id);
  }
  ok(js.includes("window.addEventListener('hashchange'"), 'back/forward via hashchange');
  ok(js.includes("setAttribute('aria-current', 'page')"), 'aria-current managed');
  ok(!js.includes('location.reload'), 'view switching never reloads state away');
});

check('commitment preview, input lock, repo link, and funding status regressions', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const html = readFileSync(join(here, 'index.html'), 'utf8');
  const css = readFileSync(join(here, 'styles.css'), 'utf8');
  const js = readFileSync(join(here, 'app.js'), 'utf8');
  const readme = readFileSync(join(here, 'README.md'), 'utf8');
  const rootReadme = readFileSync(join(here, '..', 'README.md'), 'utf8');
  const deployment = readFileSync(
    join(here, '..', 'deployments', 'DEPLOYMENT.md'), 'utf8');
  const funding = readFileSync(
    join(here, '..', 'deployments', 'FUNDING-OPTIONS.md'), 'utf8');

  ok(/btn-salt'\)\.addEventListener\('click', \(\) => \{\s*if \(phase !== 'setup'\) return;\s*\$\('in-salt'\)\.value = randomSalt\(\);\s*updateCommitmentPreview\(\);/s.test(js),
     'Regenerate salt immediately refreshes the commitment preview');
  ok(js.includes("const you = readYourBid();") &&
     js.includes('commitmentHash(you.bid, you.maxPrice, you.salt, you.address)'),
     'preview hashes the exact current bid/max/address/salt');
  ok(js.includes("$('preview-hash').textContent = participants[0].commitment;") &&
     js.includes("$('your-commitment').textContent = participants[0].commitment;"),
     'preview and on-chain commitment are pinned to the same stored hash after Commit');
  ok(js.includes("if (phase !== 'setup' && participants.length)") &&
     js.includes("$('preview-hash').textContent = participants[0].commitment;"),
     'post-commit preview cannot diverge from the stored commitment');

  for (const id of ['in-bid', 'in-maxprice', 'in-address', 'in-salt',
                    'btn-salt', 'in-include-d']) {
    ok(js.includes(`'${id}'`), 'commit input is lock-managed: ' + id);
  }
  ok(js.includes('COMMIT_INPUT_IDS.forEach((id) => { $(id).disabled = locked; });'),
     'all commitment-determining inputs share the lock switch');
  ok(js.includes("setBidInputsLocked(phase !== 'setup');"),
     'inputs lock after Commit and remain locked through finalize');
  ok(html.includes('id="bid-lock-note"') &&
     html.includes('Bid inputs locked after commit') &&
     html.includes('cannot be edited until you press Reset'),
     'locked state is explained in the UI');
  ok(js.includes("$('bid-lock-note').hidden = !locked;") &&
     css.includes('.lock-note') && css.includes('form.card input:disabled'),
     'lock note and disabled inputs are visibly styled');
  ok(/function reset\(\) \{[\s\S]*?setPhase\('setup'\);\s*updateCommitmentPreview\(\);/.test(js),
     'Reset returns to setup, unlocks inputs, and refreshes preview');

  ok(html.includes('href="https://github.com/spotlesssoul/sealedlaunch"'),
     'footer links to the correct GitHub repository');
  const activeDocs = [html, readme, rootReadme, deployment, funding].join('\n');
  ok(!activeDocs.includes('sealedlaunch-flap'),
     'wrong sealedlaunch-flap repository name is absent');
  ok(!activeDocs.includes('0.00025'),
     'stale 0.00025 tBNB balance claim is absent');
  ok(html.includes('as of 18 Dec 2026') &&
     html.includes('allocation request has been sent to the official BNB Hack group') &&
     html.includes('does not display a current balance'),
     'funding status is dated, accurate, and makes no static balance claim');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
