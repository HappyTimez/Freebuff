/**
 * Judge-side gate harness for the Cave City benchmark.
 *
 * Serves the repo root, opens each build at 1440x900 in Chromium, and asserts the
 * gates from cave-city-prompt-v2.txt through the stable element IDs the prompt requires
 * (#title, #titleCard, #continueBtn, #newBtn, #titleSave, #titleWarn, #titleSound, #stoneCount).
 *
 * Run: npm run test:gates
 * Exit code 0 = every gate passed, 1 = at least one failed.
 */
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

const BUILDS = [
  {
    id: '2d',
    label: '2D build',
    file: 'cave-city-2d.html',
    key: 'caveCity.2d.save.v1',
    // Where the game spawns the player; used to place the rival's dropped fifth stone
    // on top of the player so the real pickup loop collects it.
    spawn: { x: 40 * 16 + 8, y: 36 * 16 + 8 },
    fifth: ['x', 'y'],
  },
  {
    id: '3d',
    label: '3D build',
    file: 'index.html',
    key: 'caveCity.3d.save.v1',
    spawn: { x: 1, z: 9 }, // wx(36), wz(34) with CELL 2, GW 72, GH 60
    fifth: ['x', 'z'],
  },
];

const SETTINGS_KEY = 'caveCity.settings.v1';

/* ---------------------------------- server --------------------------------- */

function startServer() {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === '/' || pathname === '') pathname = '/index.html';
      const file = join(ROOT, normalize(pathname).replace(/^[/\\]+/, ''));
      if (file !== ROOT && !file.startsWith(ROOT + sep)) {
        res.writeHead(403);
        return res.end();
      }
      const body = await readFile(file);
      res.writeHead(200, {
        'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      });
      res.end(body);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
    }
  });
  return new Promise((ready) => {
    server.listen(0, '127.0.0.1', () => {
      ready({ server, origin: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

/* -------------------------------- assertions ------------------------------- */

const results = [];

function check(build, gate, pass, detail = '') {
  results.push({ build, gate, pass: !!pass, detail });
  const mark = pass ? 'PASS' : 'FAIL';
  const suffix = detail ? `  (${detail})` : '';
  console.log(`  ${mark}  ${gate}${suffix}`);
}

const text = async (page, selector) => (await page.textContent(selector))?.replace(/\s+/g, ' ').trim() ?? '';
const readSave = (page, key) =>
  page.evaluate((k) => {
    const raw = localStorage.getItem(k);
    try {
      return raw ? JSON.parse(raw) : null;
    } catch {
      return { parseError: raw };
    }
  }, key);

function makeSave(build, taken, { won = false, fifthDropped = false } = {}) {
  const fifth = fifthDropped
    ? Object.fromEntries([['dropped', true], ...build.fifth.map((axis) => [axis, build.spawn[axis]])])
    : { dropped: false };
  return { v: 1, taken, won, seenHints: [], pot2: taken.includes(2), fifth };
}

/** Force the game's own visibilitychange save without navigating away. */
async function forceSave(page) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

const isTitleHidden = (page) => page.evaluate(() => document.getElementById('title').classList.contains('hidden'));

const waitTitleHidden = (page) =>
  page.waitForFunction(() => document.getElementById('title').classList.contains('hidden'), null, { timeout: 5000 });

/* ------------------------------- per-build run ------------------------------ */

async function runBuild(browser, origin, build) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
  });

  const url = `${origin}/${build.file}`;
  await page.goto(url, { waitUntil: 'load' });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.reload({ waitUntil: 'load' });

  console.log(`\n${build.label}`);

  /* G1: title card on a clean load, Continue disabled, nothing saved yet */
  check(
    build.label,
    'title card shows on a clean load',
    (await page.isVisible('#title')) && (await page.isVisible('#titleCard')),
  );
  check(build.label, 'Continue is disabled with no save', await page.isDisabled('#continueBtn'));
  check(
    build.label,
    'title says "No journey yet." with no save',
    (await text(page, '#titleSave')) === 'No journey yet.',
    await text(page, '#titleSave'),
  );
  check(
    build.label,
    'no save key is written before a run starts',
    (await readSave(page, build.key)) === null,
  );

  /* G2: New Game with no save starts immediately at 0/5 */
  await page.click('#newBtn');
  await waitTitleHidden(page);
  check(build.label, 'New Game starts immediately and shows 0/5', (await text(page, '#stoneCount')) === '0/5');

  /* G3: a real 0/5 save is accepted, and Continue restores it */
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#continueBtn');
  check(build.label, 'title card returns on reload', await page.isVisible('#titleCard'));
  check(
    build.label,
    'a 0/5 save shows CONTINUE — 0 / 5',
    (await text(page, '#continueBtn')).includes('CONTINUE — 0 / 5'),
    await text(page, '#continueBtn'),
  );
  check(build.label, 'Continue is enabled for a 0/5 save', !(await page.isDisabled('#continueBtn')));
  await page.click('#continueBtn');
  await waitTitleHidden(page);
  check(build.label, 'Continue restores the 0/5 run', (await text(page, '#stoneCount')) === '0/5');

  /* G4: the save uses this build's exact key and shape */
  await forceSave(page);
  const zeroSave = await readSave(page, build.key);
  const zeroShape =
    zeroSave &&
    zeroSave.v === 1 &&
    Array.isArray(zeroSave.taken) &&
    zeroSave.taken.length === 0 &&
    typeof zeroSave.won === 'boolean' &&
    Array.isArray(zeroSave.seenHints) &&
    'pot2' in zeroSave &&
    'fifth' in zeroSave;
  check(build.label, 'save uses the exact key and save shape', zeroShape, JSON.stringify(zeroSave));
  const caveKeys = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('caveCity.')));
  check(
    build.label,
    'only this build\'s save and shared settings use caveCity.* keys',
    caveKeys.every((k) => k === build.key || k === SETTINGS_KEY),
    caveKeys.join(', '),
  );

  /* G5: a 1/5 save shows CONTINUE — 1 / 5, restores 1/5, and stores taken once */
  await page.reload({ waitUntil: 'load' });
  await page.evaluate(
    ([key, save]) => localStorage.setItem(key, JSON.stringify(save)),
    [build.key, makeSave(build, [1])],
  );
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#continueBtn');
  check(
    build.label,
    'a 1/5 save shows CONTINUE — 1 / 5',
    (await text(page, '#continueBtn')).includes('CONTINUE — 1 / 5'),
    await text(page, '#continueBtn'),
  );
  await page.click('#continueBtn');
  await waitTitleHidden(page);
  check(build.label, 'Continue restores 1/5', (await text(page, '#stoneCount')) === '1/5');
  await forceSave(page);
  const oneSave = await readSave(page, build.key);
  check(
    build.label,
    'save keeps taken: [1] with no duplicates',
    JSON.stringify(oneSave?.taken) === '[1]',
    JSON.stringify(oneSave?.taken),
  );

  /* G6: 0/5 -> 5/5 through the real pickup loop, banner, and win save */
  await page.reload({ waitUntil: 'load' }); // back to the title; pagehide writes 1/5, started=false afterwards
  await page.evaluate(
    ([key, save]) => localStorage.setItem(key, JSON.stringify(save)),
    [build.key, makeSave(build, [1, 2, 3, 4], { fifthDropped: true })],
  );
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#continueBtn');
  check(
    build.label,
    'a 4/5 save shows CONTINUE — 4 / 5',
    (await text(page, '#continueBtn')).includes('CONTINUE — 4 / 5'),
    await text(page, '#continueBtn'),
  );
  await page.click('#continueBtn');
  const reachedFive = await page
    .waitForFunction(() => document.getElementById('stoneCount')?.textContent?.trim() === '5/5', null, { timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  check(build.label, 'collecting the fifth stone reaches 5/5', reachedFive, await text(page, '#stoneCount'));
  const bannerShown = await page.evaluate(() => document.getElementById('banner').classList.contains('show'));
  check(build.label, 'the win banner appears at 5/5', bannerShown);
  const winSave = await readSave(page, build.key);
  const winTaken = Array.isArray(winSave?.taken) ? winSave.taken : [];
  check(
    build.label,
    'save records five unique stones and won: true',
    winSave?.won === true && winTaken.length === 5 && new Set(winTaken).size === 5,
    JSON.stringify({ won: winSave?.won, taken: winTaken }),
  );

  /* G7: reload then Continue restores the completed 5/5 run */
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#continueBtn');
  check(
    build.label,
    'a completed run shows CONTINUE — COMPLETE',
    (await text(page, '#continueBtn')).includes('CONTINUE — COMPLETE'),
    await text(page, '#continueBtn'),
  );
  check(
    build.label,
    'the completed title reads 5 / 5',
    (await text(page, '#titleSave')).includes('5 / 5'),
    await text(page, '#titleSave'),
  );
  await page.click('#continueBtn');
  await waitTitleHidden(page);
  check(build.label, 'Continue restores the completed 5/5 run', (await text(page, '#stoneCount')) === '5/5');

  /* G8: no console errors or uncaught exceptions anywhere in the run */
  check(
    build.label,
    'no console errors or uncaught exceptions',
    errors.length === 0,
    errors.slice(0, 3).join(' | '),
  );

  await context.close();
}

/* --------------------------- cross-build New Game --------------------------- */

async function runNewGameScope(browser, origin) {
  console.log('\nNew Game scope (both builds, shared mute)');
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page2d = await context.newPage();
  const page3d = await context.newPage();

  const twoD = BUILDS[0];
  const threeD = BUILDS[1];

  await page2d.goto(`${origin}/${twoD.file}`, { waitUntil: 'load' });
  await page2d.evaluate(() => localStorage.clear());
  await page2d.evaluate(
    ([k2, k3, kSet, s2]) => {
      localStorage.setItem(k2, JSON.stringify(s2));
      localStorage.setItem(kSet, JSON.stringify({ v: 1, muted: true }));
      localStorage.setItem(k3, JSON.stringify({ v: 1, taken: [2], won: false, seenHints: [], pot2: true, fifth: { dropped: false } }));
    },
    [twoD.key, threeD.key, SETTINGS_KEY, makeSave(twoD, [1])],
  );
  await page2d.reload({ waitUntil: 'load' });
  await page2d.waitForSelector('#continueBtn');
  check(
    'both',
    'a 1/5 save still shows CONTINUE — 1 / 5 before New Game',
    (await text(page2d, '#continueBtn')).includes('CONTINUE — 1 / 5'),
    await text(page2d, '#continueBtn'),
  );

  await Promise.all([page2d.waitForEvent('load'), page2d.click('#newBtn')]);
  await page2d.waitForFunction(
    () => document.getElementById('stoneCount')?.textContent?.trim() === '0/5',
    null,
    { timeout: 5000 },
  );
  check('both', 'New Game skips the title once', await isTitleHidden(page2d));
  check('both', 'New Game starts the fresh run at 0/5', (await text(page2d, '#stoneCount')) === '0/5');

  const afterNew = await page2d.evaluate(
    ([k2, k3, kSet]) => ({
      own: localStorage.getItem(k2),
      other: localStorage.getItem(k3),
      settings: localStorage.getItem(kSet),
    }),
    [twoD.key, threeD.key, SETTINGS_KEY],
  );
  // The prompt allows the fresh run to write its own 0/5 save immediately (a zone hint
  // triggers a save), so the gate is that no stones from the old run survive.
  const ownSave = afterNew.own ? JSON.parse(afterNew.own) : null;
  check(
    'both',
    'New Game clears its own build\'s run (no leftover stones)',
    ownSave === null || (Array.isArray(ownSave.taken) && ownSave.taken.length === 0),
    afterNew.own ?? 'no save yet',
  );
  check(
    'both',
    'the other build\'s save is untouched',
    JSON.stringify(JSON.parse(afterNew.other ?? '{}').taken) === '[2]',
    String(afterNew.other),
  );
  check(
    'both',
    'the shared mute setting survives New Game',
    JSON.parse(afterNew.settings ?? '{}').muted === true,
    String(afterNew.settings),
  );

  await page2d.reload({ waitUntil: 'load' });
  await page2d.waitForSelector('#continueBtn');
  check(
    'both',
    'the fresh run is saved as CONTINUE — 0 / 5 on the next load',
    (await text(page2d, '#continueBtn')).includes('CONTINUE — 0 / 5'),
    await text(page2d, '#continueBtn'),
  );
  check(
    'both',
    'the shared mute still reads SOUND: OFF',
    (await text(page2d, '#titleSound')).includes('SOUND: OFF'),
    await text(page2d, '#titleSound'),
  );

  await context.close();
}

/* ----------------------------------- main ---------------------------------- */

const { server, origin } = await startServer();
const browser = await chromium.launch();
let failed = 0;
try {
  console.log(`Serving ${ROOT} at ${origin}`);
  for (const build of BUILDS) await runBuild(browser, origin, build);
  await runNewGameScope(browser, origin);
} finally {
  await browser.close();
  await new Promise((done) => server.close(done));
}

const total = results.length;
const passed = results.filter((r) => r.pass).length;
failed = total - passed;
console.log(`\n${passed}/${total} gates passed${failed ? ` — ${failed} failed` : ''}`);
if (failed) {
  console.log('\nFailures:');
  for (const r of results.filter((x) => !x.pass)) console.log(`  - ${r.build}: ${r.gate}${r.detail ? ` (${r.detail})` : ''}`);
}
process.exit(failed ? 1 : 0);
