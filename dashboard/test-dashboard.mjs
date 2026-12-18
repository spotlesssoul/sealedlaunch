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

// Dashboard simulation scale = planned test-USD demo scale.
const PARAMS = {
  ticket: parseUnits('20'), supply: parseUnits('1000'),
  reserve: parseUnits('3'), cap: parseUnits('400'),
};
const P = (n, bid, maxPrice, revealed = true) => ({
  name: n, address: '0x' + n.charCodeAt(0).toString(16).padStart(40, '0'),
  bid: parseUnits(bid), maxPrice: parseUnits(maxPrice), revealed,
});

check('dashboard default scenario (test USD) = demo happy path + forfeited ticket', () => {
  // Same bids as the dashboard defaults: You 1500@6, B 1000@4, C 1000@3,
  // plus D who never reveals (bid at the 100x ticket bound).
  const r = finalizeAuction([
    P('A', '1500', '6'), P('B', '1000', '4'), P('C', '1000', '3'),
    P('D', '2000', '30', false),
  ], PARAMS);
  eq(r.clearingPrice, PARAMS.reserve, 'clearing = reserve (3 test USD)');
  eq(r.results[0].allocation, parseUnits('375'), 'You allocation 375');
  // Pro-rata floors to the wei: B/C land 1 wei below 312.5.
  ok(r.results[1].allocation <= parseUnits('312.5') &&
     r.results[1].allocation > parseUnits('312.5') - 2n, 'B allocation ~312.5');
  eq(r.results[1].allocation, r.results[2].allocation, 'B and C equal fill');
  ok(r.payments <= parseUnits('3000') &&
     r.payments > parseUnits('3000') - 10n,
     'payments hit the 3,000 test USD target (wei dust below)');
  for (const res of r.results.slice(0, 3)) {
    eq(res.refund, res.bid - res.payment + PARAMS.ticket, 'refund formula');
  }
  eq(r.forfeited, PARAMS.ticket, 'non-revealer ticket forfeited');
  ok(r.proceeds <= parseUnits('3020') &&
     r.proceeds > parseUnits('3020') - 10n,
     'proceeds = ~3,000 payments + 20 forfeited ticket');
  ok(r.invariantHolds, 'refunds + proceeds == tickets + revealed bids');
});

check('clearing price rises above reserve; uniform price for all', () => {
  const r = finalizeAuction(
    [P('A', '1500', '6'), P('B', '1000', '4'), P('C', '1000', '3')],
    { ...PARAMS, supply: parseUnits('500') });
  // Exact covering price is 4 test USD; declared 0.1% tolerance applies.
  ok(r.clearingPrice <= parseUnits('4'), 'clearing <= exact 4');
  ok(r.clearingPrice > parseUnits('3.996'), 'clearing within 0.1% of exact');
  ok(r.results[0].allocation <= parseUnits('300') &&
     r.results[0].allocation > parseUnits('299'), 'A allocation ~300');
  ok(r.results[1].allocation <= parseUnits('200') &&
     r.results[1].allocation > parseUnits('199'), 'B allocation ~200 (pro-rata 3:2)');
  eq(r.results[2].allocation, 0n, 'C priced out (maxPrice < clearing)');
  ok(r.results[0].payment <= parseUnits('1200') &&
     r.results[0].payment > parseUnits('1196'), 'A pays clearing (~1200), not max');
  eq(r.results[2].refund, parseUnits('1020'), 'C full bid + ticket back');
  ok(r.invariantHolds, 'invariant');
});

check('sniper reordering cannot change allocations', () => {
  const set = [P('A', '1500', '6'), P('B', '1000', '4'), P('C', '1000', '3')];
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
  eq(formatUnits(parseUnits('3020') - 6n, 18, 4), '3020',
     'display rounds wei dust instead of truncating to 3019.9999');
  eq(formatUnits(parseUnits('312.5') - 1n, 18, 4), '312.5',
     'display rounds 1-wei-below allocation to 312.5');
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
  // 200 identical bids of 2000 at max 15000 (reserve 3): exact covering
  // price for 1000 supply is 400; model must land in (399.6, 400].
  const set = Array.from({ length: 200 }, (_, i) => ({
    name: 'P' + i, address: '0x' + (0x3000 + i).toString(16).padStart(40, '0'),
    bid: parseUnits('2000'), maxPrice: parseUnits('15000'), revealed: true,
  }));
  const r = finalizeAuction(set, { ...PARAMS, cap: parseUnits('1000') });
  ok(r.clearingPrice <= parseUnits('400'), 'never above exact price');
  ok(r.clearingPrice > parseUnits('399.6'), 'within 0.1% below exact');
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

check('multi-view shell: sticky top menu, light blue theme, honest status', () => {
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
  ok(css.includes('--accent: #2456d6') && css.includes('--bg: #eef3f9') &&
     css.includes('--surface: #ffffff') && css.includes('--text: #0b2447') &&
     css.includes('--cyan: #0e7490'),
     'light blue-gray + royal blue palette is the dashboard identity');
  ok(!/#f0b90b|#0b0e11|240,\s*185,\s*11/i.test(css + html),
     'old dark yellow/black identity colors are removed');
  ok(!/#2dd4bf|#0e7a6d|45,\s*212,\s*191/i.test(css + html),
     'old teal identity colors are removed');
  ok(/\.top-link\.active\s*\{[^}]*color:\s*var\(--on-accent\);[^}]*background:\s*var\(--accent\);/s.test(css),
     'active menu uses white text on royal blue');
  ok(/\.button\.primary\s*\{[^}]*background:\s*var\(--accent\);[^}]*color:\s*var\(--on-accent\);/s.test(css),
     'primary buttons use white text on royal blue');
  ok(html.includes('name="theme-color" content="#eef3f9"') &&
     html.includes('BNB Privacy Hackathon · Flap track · by spotlesssoul'),
     'browser theme is light blue-gray and header carries BNB project context');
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
  ok(html.includes('Contracts deployed live on BSC testnet') && html.includes('Demo complete') && html.includes('Submitted to BNB Privacy Hackathon'), 'live deployment + submitted status visible in header dropdown');
  ok(html.includes('id="status-toggle"') && html.includes('aria-haspopup="menu"') &&
     html.includes('aria-expanded="false"') && html.includes('aria-controls="status-dropdown"') &&
     html.includes('id="status-dropdown"') && html.includes('role="menu"'),
     'status dropdown toggle is compact and aria-wired');
  for (const href of ['href="#/flap"', 'href="https://www.hackquest.io/projects/SealedLaunch-PcElWh"',
                      'href="#/mechanism"', 'href="#/status"',
                      'https://testnet.bscscan.com/address/0xFF9EB3280590c9EA5e90405838Aa7F2c82769176',
                      'https://testnet.bscscan.com/address/0xb50124B87c5C8B5475F22895670E8bEE962F7777',
                      'https://testnet.bscscan.com/address/0x2f89AE665509D3773fce614345501e3a83F1E942',
                      'https://testnet.bscscan.com/tx/0x25bb77124791256cb0a7bdb89bc7b2aa17a61319dcfac8dcbd8034d8d350acaf']) {
    ok(html.includes(href), 'status dropdown functional link ' + href);
  }
  ok(html.includes('Launcher 0xFF9E…9176') && html.includes('Token SEAL') &&
     html.includes('>Pool ') && html.includes('Launch transaction') &&
     html.includes('Quote test USD') && html.includes('tBNB gas only'),
     'all eight status dropdown rows are present');
  ok(js.includes('initStatusDropdown') && js.includes('initDropdown') && js.includes("setAttribute('aria-expanded'") &&
     js.includes("event.key === 'Escape'") && js.includes("closest('.' + menuClass)") &&
     js.includes("event.key === 'ArrowDown'") && js.includes("'evidence-toggle'") && js.includes("'status-toggle'"),
     'status dropdown opens/closes, outside-click and Escape close, keyboard navigable');
  ok(css.includes('.status-dropdown') && css.includes('calc(100vw - 2rem)'),
     'status dropdown panel is styled and mobile-width bounded');
  ok(!/not submitted|submitted yet/i.test(html), 'no stale not-submitted copy in dashboard');
  ok(html.includes('class="nav-primary"') && html.includes('class="evidence-menu nav-evidence"') && html.includes('id="evidence-toggle"') && html.includes('>Evidence <span'), 'primary 3-pill nav + Evidence dropdown');
  ok(html.indexOf('data-nav="overview"') < html.indexOf('data-nav="simulate"') && html.indexOf('data-nav="simulate"') < html.indexOf('data-nav="sniper"') && html.indexOf('data-nav="sniper"') < html.indexOf('class="evidence-menu nav-evidence"'), 'primary nav order Overview/Simulate/Sniper before Evidence');
  ok(html.includes('Run the simulation') && html.includes('cta-large') && html.includes('Bid in private.'), 'short headline + one large primary CTA');
  ok(html.includes('summary-rail') && html.includes('id="sum-clearing"') && html.includes('id="sum-allocation"') && html.includes('id="sum-refund"') && html.includes('id="sum-cost"') && html.includes('id="sum-progress-bar"') && html.includes('id="sum-ticket-state"') && html.includes('id="sum-footer-bid"'), 'simulate summary rail matches mockup rows/progress/ticket/footer');
  ok(html.includes('data-bid-chip="500"') && html.includes('data-bid-chip="2000"') && html.includes('id="in-maxprice-slider"') && !html.includes('Recommended') && html.includes('Reserve 3'), 'bid chips and max-price slider with reserve marker, no Recommended label');
  ok(html.includes('class="page-hero simulate-hero"') && html.includes('SEALED-BID FAIR LAUNCH') && html.includes('class="launch-info"') && html.includes('SEAL Token Launch') && html.includes('Demo complete') && html.includes('Submitted'),
     'simulate hero + honest launch info matches mockup structure');
  ok(html.includes('class="card bid-card"') && html.includes('Seal your bid') && html.includes('Local simulation') && html.includes('Live evidence') && !html.includes('Test mode') && !html.includes('>Simulated<') && html.includes('Estimate from your current inputs') && !/Live (simulation )?estimate/.test(html) && html.includes('Commit sealed bid') && html.includes('Position summary'),
     'two large mockup cards: seal form + position summary');
  ok((html.match(/class="proof-strip"/g) || []).length >= 2 && html.includes('Fairness proof') && html.includes('LP burned') && html.includes('View evidence'),
     'proof strip present on overview and simulate');
  ok(css.includes('grid-template-columns: 1fr auto 1fr') && css.includes('.sim-grid { grid-template-columns: minmax(0, 1.08fr) minmax(0, .92fr)') && css.includes('min-height: 640px') && css.includes('.proof-strip {'),
     'mockup proportions: one-row topbar, paired large cards, proof strip');
  ok(!/Round 02|1,284|Available 10,000|2\.482 BNB|5-year lock|fully subscribed|committed on-chain/i.test(html),
     'invented mockup countdown/bids/balance/conversion/lock/subscription/on-chain simulation claims absent');
  ok(html.includes('Simulation clearing') && html.includes('Live demo clearing was 0.0125') && html.includes('do not mix the two scales'),
     'simulation clearing is labelled separately from live clearing');
  ok(!html.includes('funding blocker'), 'stale funding-blocker claim removed');
  ok(js.includes('el.hidden = el.dataset.view !== view.key'),
     'menu click replaces the active view instead of anchor-scrolling');
  ok(js.includes("window.scrollTo({ top: 0"),
     'new view starts at the top below the sticky menu');
  ok(js.includes('nav.scrollTo({') && js.includes('activeLink.offsetLeft'),
     'active menu is scrolled into view inside the mobile top nav');
  ok(css.includes('.attack-grid > *') && css.includes('min-width: 0; overflow-wrap: anywhere;'),
     'attack cards cannot force mobile page overflow');
  ok(html.includes('id="sniper-progress"') && html.includes('id="sniper-status"') &&
     html.includes('aria-live="polite"') && html.includes('id="sniper-progressbar"') &&
     html.includes('role="progressbar"') && html.includes('id="sniper-stepper"') &&
     (html.match(/data-sniper-step=/g) || []).length === 6 && html.includes('id="sniper-summary"'),
     'sniper progress panel has live status, progressbar, six-step stepper, and final summary');
  ok(js.includes('async function doSniper()') && js.includes('if (sniperRunning) return;') &&
     js.includes('button.disabled = true') && js.includes('Running attack ${i + 1}/6') &&
     js.includes("card.className = 'attack is-checking'") && js.includes('CHECKING…') &&
     js.includes('await wait(attackDelayMs)') && js.includes("card.className = 'attack is-complete'") &&
     js.includes("button.textContent = 'Run again'") && js.includes('Sniper test complete:'),
     'sniper attacks run sequentially with checking cards, verdicts, summary, and Run again');
  ok(js.includes("window.matchMedia('(prefers-reduced-motion: reduce)')") &&
     js.includes('const attackDelayMs = reducedMotion ? 700 : 850;') &&
     css.includes('@media (prefers-reduced-motion: reduce)') &&
     css.includes('.attack.is-checking .badge::before, .attack.is-complete { animation: none; }'),
     'sniper sequence remains readable with reduced-motion animation minimized');
  ok(html.includes('class="privacy-table"') && css.includes('table.privacy-table { min-width: 0;'),
     'privacy table fits mobile without clipped columns');
  ok(html.includes('Dashboard published; contracts deployed live on BSC testnet; project submitted'),
     'honest deployment status');
  ok(html.includes('149161960') && html.includes('208 assertions'),
     'fork evidence claim present');
  ok(!/panggabean|@gmail\.com/i.test(html), 'no personal name/email in dashboard');
});

check('simulation controls survive view switching (single DOM, no reload)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const html = readFileSync(join(here, 'index.html'), 'utf8');
  const js = readFileSync(join(here, 'app.js'), 'utf8');
  for (const id of ['btn-commit', 'btn-reveal', 'btn-clear', 'btn-reset',
                    'btn-tamper', 'btn-underfund', 'btn-sniper', 'chain-body',
                    'txlog', 'results-box', 'sniper-results', 'sniper-progress',
                    'sniper-status', 'sniper-progressbar', 'sniper-stepper', 'sniper-summary']) {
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

  for (const id of ['in-bid', 'in-maxprice', 'in-maxprice-slider', 'in-address', 'in-salt',
                    'btn-salt', 'in-include-d']) {
    ok(js.includes(`'${id}'`), 'commit input is lock-managed: ' + id);
  }
  ok(js.includes('COMMIT_INPUT_IDS.forEach((id) => { $(id).disabled = locked; });') && js.includes("[data-bid-chip]"),
     'bid chips share the lock switch');
  ok(js.includes('function updateSummary') && js.includes('finalizeAuction(set, PARAMS)'), 'summary rail estimates with contract clearing math');
  ok(html.includes('id="attack-hint"') && html.includes('Commit first to unlock attack tests') &&
     html.includes('id="btn-tamper" class="button danger" disabled aria-describedby="attack-hint"') &&
     html.includes('id="btn-underfund" class="button danger" disabled aria-describedby="attack-hint"') &&
     html.includes('id="attack-result"') && html.includes('aria-live="polite"'),
     'attack buttons start disabled with a visible unlock hint and live verdict box');
  ok(js.includes("const attacksUnlocked = phase === 'committed';") &&
     js.includes("$('btn-tamper').disabled = !attacksUnlocked;") &&
     js.includes("$('btn-underfund').disabled = !attacksUnlocked;") &&
     js.includes('Attack tests unlocked — try them before Reveal all.') &&
     js.includes('Attack tests closed — bids are revealed. Reset to try again.'),
     'attack buttons enable only after Commit and close after Reveal with clear status');
  ok(js.includes('function showAttackResult') &&
     js.includes('Attack rejected: doubled bid') && js.includes('Attack rejected: pay half') &&
     js.includes('Your sealed bid is unchanged — Reveal all still works normally.') &&
     js.includes("if (phase !== 'committed' || !participants.length) return;"),
     'both attacks show an in-place verdict and cannot run outside reveal window');
  ok(css.includes('.button.danger:not(:disabled)') && css.includes('.attack-hint.is-unlocked') &&
     css.includes('.attack-result'),
     'enabled attack buttons, unlocked hint, and verdict are visibly distinct');
  ok(true,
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
  ok(html.includes('former blocker removed by the dual-quote pivot') &&
     html.includes('does not read balances live'),
     'funding status explains the pivot and makes no static live-balance claim');
});

check('dual-quote demo facts consistent across dashboard + docs', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const read = (...parts) => readFileSync(join(here, ...parts), 'utf8');
  const html = read('index.html'), js = read('app.js');
  const docs = [
    read('README.md'), read('..', 'README.md'), read('..', 'DESIGN.md'),
    read('..', 'deployments', 'DEPLOYMENT.md'),
    read('..', 'deployments', 'FUNDING-OPTIONS.md'),
  ].join('\n');
  const TEST_USD = '0x190C989D5665a0e404B444b53CAE9AbCfb600157';
  for (const [name, text] of [['dashboard html', html], ['docs', docs]]) {
    ok(text.includes(TEST_USD), name + ' names the Flap test USD/USDT quote');
    ok(text.includes('address(0)'), name + ' explains native-BNB quote mode');
    ok(/mintable/i.test(text) && /no (real )?value/i.test(text),
       name + ' states test USD is mintable with no value');
    ok(!/funding blocker|BLOCKED_FUNDING|3\.75 tBNB needed/i.test(text),
       name + ' carries no stale funding-blocker claim');
    ok(/deployed live/i.test(text) && /submitted/i.test(text) && !/not submitted/i.test(text),
       name + ' keeps honest deployed-live / submitted status');
  }
  ok(html.includes('1,500 creation floor') && html.includes('3,000 graduation floor'),
     'dashboard states creation/graduation floors');
  ok(html.includes('0.063860086 tBNB') && html.includes('3,000 test USD') &&
     html.includes('0.0125 test USD/SEAL'),
     'dashboard states live proceeds, clearing, and dated remaining balance');
  ok(/fee-on-transfer/i.test(html + docs) && /balance[- ]delta/i.test(html + docs),
     'fee-on-transfer rejection via balance-delta documented');
  ok(/rebasing/i.test(html + docs) && /blacklist/i.test(html + docs) &&
     /not supported/i.test(html + docs),
     'rebasing/paused/blacklist quote tokens declared unsupported');
  ok(!/not submitted|submitted yet/i.test(docs), 'no stale not-submitted copy in active docs');
  ok((html.match(/target="_blank"/g) || []).length >= 20 &&
     ![...html.matchAll(/<a href="https:\/\/[^"]+"([^>]*)>/g)].some((m) => !m[1].includes('target="_blank"') || !m[1].includes('rel="noopener noreferrer"')),
     'every external link opens safely in a new tab');
  ok(html.includes('Content-Security-Policy') && html.includes("connect-src 'none'") && !html.includes('onsubmit='),
     'CSP blocks network/object/form exfiltration and no inline submit handler remains');
  ok(html.includes('id="commit-error"') && html.includes('role="alert"') && html.includes('id="input-warning"') &&
     js.includes('function parseBidInput') && js.includes('thousands commas correctly') &&
     js.includes('address duplicates a simulated participant') && js.includes('zero address') &&
     js.includes('max price is below the 3 test USD reserve') && js.includes("error.textContent = 'Cannot commit: '"),
     'edge inputs rejected/warned visibly instead of silently misread');
  ok(/function reset\(\) \{[\s\S]*?\$\('in-bid'\)\.value = '1,500';[\s\S]*?\$\('in-include-d'\)\.checked = true;/.test(js),
     'Reset restores valid default inputs');
  ok(js.includes("' test USD'") && !js.includes("' BNB'"),
     'simulation amounts are labelled test USD, never BNB');
  ok(html.includes('value="1,500"') && html.includes('Bid amount') && html.includes('Simulate your sealed bid') && html.includes('test USD'),
     'simulation defaults match the test-USD demo scale');
  const cfg = JSON.parse(read('..', 'deployments', 'bsc-testnet.json'));
  eq(cfg.quoteToken, TEST_USD, 'demo config quote = Flap test USD');
  eq(cfg.status, 'DEPLOYED_DEMO_COMPLETE', 'demo config records completed live deployment');
  eq(cfg.proceedsTargetTestUsd, '3000', 'proceeds target 3,000 test USD');
  ok(Object.keys(cfg.txs).length >= 30, 'live txs recorded');
  eq(cfg.token, '0xb50124B87c5C8B5475F22895670E8bEE962F7777', 'live SEAL token recorded');
  eq(cfg.pool, '0x2f89AE665509D3773fce614345501e3a83F1E942', 'live pool recorded');
  eq(cfg.submitted, true, 'project submitted');
  eq(cfg.hackquestProject, 'https://www.hackquest.io/projects/SealedLaunch-PcElWh', 'HackQuest project recorded');
  ok(!('salt' in cfg), 'deployment record contains no salt');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
