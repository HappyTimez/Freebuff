/**
 * Judge-side gate harness for the Cave City benchmark.
 *
 * Serves the repo root, opens each build at 1440x900 in Chromium, and asserts the
 * gates from cave-city-prompt-v2.txt through the stable element IDs the prompt requires
 * (#title, #titleCard, #continueBtn, #newBtn, #titleSave, #titleWarn, #titleSound, #stoneCount).
 *
 * Run: npm run test:gates            (a skip fails the run: it is a gate that did not run)
 *      npm run test:gates -- --allow-skips   (only for a build documented to expose no handle)
 * Exit code 0 = every gate passed, 1 = at least one failed or skipped.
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
    // The title subtitle names the view; a 3D build left with the 2D line is a copy-paste bug.
    tier: '2D',
    file: 'cave-city-2d.html',
    key: 'caveCity.2d.save.v1',
    // Where the game spawns the player; used to place the rival's dropped fifth stone
    // on top of the player so the real pickup loop collects it.
    spawn: { x: 40 * 16 + 8, y: 36 * 16 + 8 },
    fifth: ['x', 'y'],
    fifthOffset: { x: 140, y: 0 },
    // The 2D build is fully self-contained: the prompt allows no CDN library at all.
    allowedExternal: [],
    // Player pixels to the DISTRICTS table's tiles: x / 16, y / 16.
    grid: { cell: 16, gx0: 0, gz0: 0 },
    // This map's districts in tile units, compared against the parsed DISTRICTS table: a
    // match makes a district-less walk a regression, a mismatch makes it a different map.
    districts: [
      { name: 'TORCHLIT PLAZA', cx: 40, cz: 33, rx: 12.5, rz: 9.5 },
      { name: 'MAMMOTH MARKET', cx: 14, cz: 12, rx: 11, rz: 9.5 },
      { name: 'CRYSTAL POND', cx: 64, cz: 16, rx: 12, rz: 10 },
      { name: "CHIEF'S ROCK HALL", cx: 62, cz: 50, rx: 12, rz: 10 },
    ],
    // Key-walk routes in player pixels (tile * 16 + 8): each approach sits outside its
    // district on a carved tunnel, each target inside it. The 2D HUD falls back to the
    // nearest district name, so every approach is nearest the spawn plaza: a walk cannot
    // report the district before the player is really inside its footprint.
    crossings: [
      { name: 'MAMMOTH MARKET', approach: { x: 30 * 16 + 8, y: 26 * 16 + 8 }, target: { x: 21 * 16 + 8, y: 18 * 16 + 8 } },
      { name: 'CRYSTAL POND', approach: { x: 48 * 16 + 8, y: 26 * 16 + 8 }, target: { x: 56 * 16 + 8, y: 22 * 16 + 8 } },
      { name: "CHIEF'S ROCK HALL", approach: { x: 46 * 16 + 8, y: 40 * 16 + 8 }, target: { x: 58 * 16 + 8, y: 47 * 16 + 8 } },
    ],
  },
  {
    id: '3d',
    label: '3D build',
    tier: '3D',
    file: 'index.html',
    key: 'caveCity.3d.save.v1',
    spawn: { x: 1, z: 9 }, // wx(36), wz(34) with CELL 2, GW 72, GH 60
    fifth: ['x', 'z'],
    fifthOffset: { x: 6, z: 0 },
    // The one external reference the prompt allows, pinned to a single exact version.
    allowedExternal: ['https://cdn.jsdelivr.net/npm/three@0.147.0/build/three.min.js'],
    // World units to the DISTRICTS table's tiles: x / CELL + GW/2, z / CELL + GH/2.
    grid: { cell: 2, gx0: 36, gz0: 30 },
    districts: [
      { name: 'TORCHLIT PLAZA', cx: 36, cz: 30, rx: 11.5, rz: 9.5 },
      { name: 'MAMMOTH MARKET', cx: 11, cz: 10, rx: 10, rz: 9, shape: 'r', rect: { x0: 3, z0: 3, x1: 19, z1: 17 } },
      { name: 'CRYSTAL POND', cx: 58, cz: 14, rx: 10, rz: 8 },
      { name: "CHIEF'S ROCK HALL", cx: 58, cz: 45, rx: 11, rz: 9 },
    ],
    // Key-walk routes in world units: 2 * (tile - 36) for x, 2 * (tile - 30) for z.
    // Approaches sit outside the district on the carved tunnels (the market's is 4 world
    // units out), so the HUD reads CAVE CITY before the crossing and the district name only
    // on entry. The walk waits on real frames with drawing paused, so a long approach does
    // not depend on the runner's render speed (see setDrawing and heldFrames).
    crossings: [
      { name: 'MAMMOTH MARKET', approach: { x: -30, y: -27 }, target: { x: -36, y: -27 } },
      { name: 'CRYSTAL POND', approach: { x: 28, y: -18 }, target: { x: 32, y: -22 } },
      { name: "CHIEF'S ROCK HALL", approach: { x: 24, y: 20 }, target: { x: 40, y: 32 } },
    ],
  },
];

const SETTINGS_KEY = 'caveCity.settings.v1';

/**
 * Map-physics coordinates, in the same tile units as each build's DISTRICTS table. A
 * coordinate pair is converted through the build's grid, so the 2D and 3D routes stay
 * readable next to the maps they follow. Collision checks assert the player approached a
 * known barrier and stopped before crossing it; the mutants below prove those assertions
 * can fail.
 */
const PHYSICS = {
  '2d': {
    collision: {
      wall: {
        from: [29, 33],
        toward: [27, 33],
        moved: 8,
        // The mutated wall is tile (27,33); its east face is the side the probe approaches.
        // The band keeps the stop at that face instead of anywhere west of the district.
        pass: (p, b) => {
          const wall = tileWorld(b, [27, 33]);
          return p.x >= wall.x + 8 && p.x <= wall.x + 15 && Math.abs(p.y - wall.y) <= 2;
        },
        past: (p, b) => p.x < tileWorld(b, [27, 33]).x + 8,
      },
      stall: {
        from: [15, 15],
        toward: [18, 15],
        moved: 4,
        pass: (p, b) => {
          const stall = tileWorld(b, [16, 15]);
          return p.x >= stall.x - 10 && p.x <= stall.x - 5 && Math.abs(p.y - stall.y) <= 2;
        },
      },
      water: {
        from: [58, 20],
        toward: [58, 17],
        moved: 8,
        pass: (p, b) => {
          const water = tileWorld(b, [58, 18]);
          return p.y >= water.y + 8 && p.y <= water.y + 15 && Math.abs(p.x - water.x) <= 2;
        },
      },
    },
    routes: {
      market: {
        district: 'MAMMOTH MARKET',
        waypoints: [[39, 35], [37, 34], [35, 33], [34, 31], [33, 29], [31, 28], [29, 26], [27, 24], [25, 22], [23, 20], [21, 18], [20, 18], [18, 16], [15, 14], [13, 12]],
      },
      pond: {
        district: 'CRYSTAL POND',
        waypoints: [[40, 33], [44, 31], [48, 28], [52, 25], [55, 23], [58, 22], [60, 21]],
      },
      hall: {
        district: "CHIEF'S ROCK HALL",
        waypoints: [[40, 33], [44, 37], [48, 40], [52, 43], [55, 45], [58, 47]],
      },
      pot: {
        waypoints: [[39, 35], [37, 34], [35, 33], [34, 31], [33, 29], [31, 28], [29, 26], [27, 24], [25, 22], [23, 20], [21, 18], [20, 18], [18, 16], [15, 14], [13, 12], [12, 11], [11, 10]],
        target: 'pot',
        near: 30,
      },
      rival: {
        waypoints: [[40, 33], [44, 31], [48, 28], [52, 25], [55, 23], [58, 22], [60, 21]],
        target: 'rival',
        near: 40,
      },
      stone3: {
        waypoints: [[40, 33], [44, 31], [48, 28], [52, 25], [55, 23], [58, 22], [60, 21], [63, 21], [66, 22], [68, 23]],
        jumpTo: [71, 23],
        target: 'stone3',
        near: 12,
      },
    },
  },
  '3d': {
    collision: {
      wall: {
        from: [26, 30],
        toward: [23, 30],
        moved: 1.5,
        pass: (p, b) => {
          const wall = tileWorld(b, [24, 30]);
          return p.x >= wall.x + 1 && p.x <= wall.x + 2.4 && Math.abs(p.y - wall.y) <= 3.2;
        },
        past: (p, b) => p.x < tileWorld(b, [24, 30]).x + 1,
      },
      stall: {
        from: [9, 12],
        toward: [5, 12],
        moved: 1.5,
        pass: (p, b) => {
          const stall = tileWorld(b, [6, 12]);
          return (
            Math.hypot(p.x - stall.x, p.y - stall.y) >= 2.3 &&
            Math.hypot(p.x - stall.x, p.y - stall.y) <= 3.2 &&
            Math.abs(p.y - stall.y) <= 2
          );
        },
      },
      water: {
        from: [58, 20],
        toward: [58, 17],
        moved: 1.5,
        pass: (p, b) => {
          const water = tileWorld(b, [58, 18]);
          return p.y >= water.y + 0.8 && p.y <= water.y + 2 && Math.abs(p.x - water.x) <= 1.2;
        },
      },
    },
    routes: {
      market: {
        district: 'MAMMOTH MARKET',
        waypoints: [[36, 34], [33, 31], [30, 28], [27, 25], [24, 23], [21, 20], [18, 18], [15, 17], [12, 15]],
      },
      pond: {
        district: 'CRYSTAL POND',
        waypoints: [[36, 34], [37, 34], [38, 34], [39, 33], [40, 32], [41, 31], [42, 30], [43, 29], [44, 28], [45, 27], [46, 26], [46, 25], [47, 24], [48, 23], [49, 23], [50, 22], [51, 21], [52, 21], [53, 21], [54, 21], [55, 21], [56, 21], [57, 21], [58, 21]],
      },
      hall: {
        district: "CHIEF'S ROCK HALL",
        waypoints: [[36, 34], [37, 34], [38, 34], [39, 34], [39, 35], [40, 35], [41, 35], [42, 35], [43, 35], [44, 35], [45, 36], [46, 37], [47, 38], [48, 39], [49, 40], [50, 41], [51, 42], [52, 42], [53, 42], [54, 42], [55, 43], [56, 44]],
      },
      pot: {
        waypoints: [[36, 34], [35, 33], [34, 32], [33, 31], [32, 30], [31, 29], [30, 28], [29, 27], [28, 26], [27, 25], [26, 24], [25, 24], [24, 23], [23, 22], [22, 21], [21, 20], [20, 20], [19, 19], [18, 18], [17, 18], [16, 17], [15, 17], [14, 17], [13, 16], [12, 15], [11, 13], [10, 11], [10, 9]],
        target: 'pot',
        near: 3.5,
      },
      rival: {
        waypoints: [[36, 34], [37, 34], [38, 34], [39, 33], [40, 32], [41, 31], [42, 30], [43, 29], [44, 28], [45, 27], [46, 26], [46, 25], [47, 24], [48, 23], [49, 23], [50, 22], [51, 21], [52, 21], [53, 21], [54, 21], [55, 21], [56, 21], [57, 21], [58, 21], [58, 20], [59, 20]],
        target: 'rival',
        near: 14,
      },
      stone3: {
        waypoints: [[36, 34], [37, 34], [38, 34], [39, 33], [40, 32], [41, 31], [42, 30], [43, 29], [44, 28], [45, 27], [46, 26], [46, 25], [47, 24], [48, 23], [49, 23], [50, 22], [51, 21], [52, 21], [53, 21], [54, 21], [55, 21], [56, 21], [57, 21], [58, 21], [58, 20], [59, 20]],
        finalDist: 0.8,
        jumpTo: [62, 20],
        target: 'stone3',
        near: 1.2,
      },
    },
  },
};

/**
 * Source mutations used only to prove the new gates can fail. Each anchor is asserted, so
 * a refactor that moves the map code cannot turn a mutant into a silent no-op.
 */
const MUTANTS = {
  '2d:wall': {
    why: 'removes the plaza wall beside the collision probe',
    apply(source) {
      return replaceOnce(
        source,
        'function paintMap() {',
        'function paintMap() {\n    setT(27, 33, T.PATH);',
      );
    },
  },
  '2d:tunnel': {
    why: 'seals the tunnel between the plaza and the market',
    // The seal fills x 28..32, y 24..28; a route blocked by it ends at the south mouth.
    stallZone: (p, b) => {
      const t = tileOf(b, p);
      return t.gx >= 28 && t.gx <= 34 && t.gz >= 28 && t.gz <= 31;
    },
    apply(source) {
      return replaceOnce(
        source,
        'function paintMap() {',
        'function paintMap() {\n    for (var my = 24; my <= 28; my++) for (var mx = 28; mx <= 32; mx++) setT(mx, my, T.WALL);',
      );
    },
  },
  '3d:wall': {
    why: 'removes the plaza wall beside the collision probe',
    apply(source) {
      return replaceOnce(
        source,
        'function buildTerrain() {',
        'function buildTerrain() {\n    for (let mz = 29; mz <= 32; mz++) setT(24, mz, T.PATH);',
      );
    },
  },
  '3d:tunnel': {
    why: 'seals the tunnel between the plaza and the market',
    // The seal fills x 26..30, z 22..26; a route blocked by it ends at the south mouth.
    stallZone: (p, b) => {
      const t = tileOf(b, p);
      return t.gx >= 25 && t.gx <= 31 && t.gz >= 26 && t.gz <= 29;
    },
    apply(source) {
      return replaceOnce(
        source,
        'function buildTerrain() {',
        'function buildTerrain() {\n    for (let mz = 22; mz <= 26; mz++) for (let mx = 26; mx <= 30; mx++) setT(mx, mz, T.WALL);',
      );
    },
  },
};

function replaceOnce(source, anchor, replacement) {
  const at = source.indexOf(anchor);
  if (at < 0) throw new Error(`mutant anchor missing: ${anchor}`);
  if (source.indexOf(anchor, at + anchor.length) >= 0) throw new Error(`mutant anchor is not unique: ${anchor}`);
  return source.slice(0, at) + replacement + source.slice(at + anchor.length);
}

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
      let body = await readFile(file);
      const mutant = url.searchParams.get('mutant');
      if (mutant) {
        const build = BUILDS.find((b) => `/${b.file}` === pathname);
        const spec = build && MUTANTS[`${build.id}:${mutant}`];
        if (!spec) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('unknown mutant');
        }
        body = spec.apply(body.toString('utf8'));
      }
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

// Per-build sections can run concurrently, so every line carries its build tag.
const tag = (label) => (label.startsWith('2D') ? '2D' : label.startsWith('3D') ? '3D' : label);

function check(build, gate, pass, detail = '') {
  results.push({ build, gate, pass: !!pass, detail });
  const mark = pass ? 'PASS' : 'FAIL';
  const suffix = detail ? `  (${detail})` : '';
  console.log(`[${tag(build)}] ${mark}  ${gate}${suffix}`);
}

/**
 * A skip is a gate that did not run. Expected skips are the declared "cannot observe this"
 * cases (a build exposing no NPC position); every other skip fails the run.
 */
function skip(build, gate, reason, { expected = false } = {}) {
  results.push({ build, gate, pass: null, detail: reason, expected });
  console.log(`[${tag(build)}] SKIP  ${gate}  (${reason}${expected ? ' — expected' : ''})`);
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

function makeSave(build, taken, { won = false, fifthDropped = false, fifthPos = null } = {}) {
  const pos = fifthPos ?? build.spawn;
  const fifth = fifthDropped
    ? Object.fromEntries([['dropped', true], ...build.fifth.map((axis) => [axis, pos[axis]])])
    : { dropped: false };
  return { v: 1, taken, won, seenHints: [], pot2: taken.includes(2), fifth };
}

/** A dropped fifth-stone position offset from the spawn, so it is never auto-collected. */
const droppedFifthPos = (build) =>
  Object.fromEntries(build.fifth.map((axis) => [axis, build.spawn[axis] + build.fifthOffset[axis]]));

/** Force the game's own visibilitychange save without navigating away. */
async function forceSave(page) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.visibilityState; // restore the inherited getter for the rest of the run
  });
}

const isTitleHidden = (page) => page.evaluate(() => document.getElementById('title').classList.contains('hidden'));

const waitTitleHidden = (page) =>
  page.waitForFunction(() => document.getElementById('title').classList.contains('hidden'), null, { timeout: 5000 });

/* ------------------------------- per-build run ------------------------------ */

async function runBuild(browser, origin, build) {
  const { context, page, errors } = await openContext(browser, { width: 1440, height: 900 });

  const url = `${origin}/${build.file}`;
  await page.goto(url, { waitUntil: 'load' });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.reload({ waitUntil: 'load' });

  console.log(`[${tag(build.label)}] — title, saves and Continue`);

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
  const eyebrow = await text(page, '#titleCard .eyebrow');
  const heading = await text(page, '#titleName');
  check(
    build.label,
    'the title shows the A CAVE CITY TALE eyebrow and CAVE CITY heading',
    eyebrow === 'A CAVE CITY TALE' && heading === 'CAVE CITY',
    `${eyebrow} / ${heading}`,
  );
  const subtitle = await text(page, '#titleCard .sub');
  check(
    build.label,
    `the title subtitle reads ${build.tier} · TORCHLIT PLAZA with the quest line`,
    subtitle.startsWith(`${build.tier} · TORCHLIT PLAZA`) && subtitle.includes('Find the five fire-stones'),
    subtitle,
  );
  check(build.label, 'the save-clear warning is hidden with no save', !(await page.isVisible('#titleWarn')));
  check(
    build.label,
    'New Game is primary and focused with no save',
    (await page.evaluate(() => document.activeElement?.id ?? '(none)')) === 'newBtn',
    await page.evaluate(() => document.activeElement?.id ?? '(none)'),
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
  check(
    build.label,
    'the save-clear warning appears with an existing save',
    (await page.isVisible('#titleWarn')) && (await text(page, '#titleWarn')) === 'New Game clears your saved fire-stones.',
    await text(page, '#titleWarn'),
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

  /* G5b: a won:true save at 4/5 must never be advertised as COMPLETE */
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#continueBtn');
  await page.evaluate(
    ([key, save]) => localStorage.setItem(key, JSON.stringify(save)),
    [build.key, makeSave(build, [1, 2, 3, 4], { won: true })],
  );
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#continueBtn');
  const fourLabel = await text(page, '#continueBtn');
  const fourSummary = await text(page, '#titleSave');
  check(
    build.label,
    'a won:true 4/5 save never reads COMPLETE',
    fourLabel.includes('CONTINUE — 4 / 5') && !fourLabel.includes('COMPLETE'),
    fourLabel,
  );
  check(
    build.label,
    'the won:true 4/5 title summary still reads 4 / 5',
    fourSummary.includes('4 / 5') && !fourSummary.includes('hearth is lit'),
    fourSummary,
  );
  await page.click('#continueBtn');
  await waitTitleHidden(page);
  check(
    build.label,
    'Continue restores the won:true 4/5 run at 4/5',
    (await text(page, '#stoneCount')) === '4/5',
    await text(page, '#stoneCount'),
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

/* ------------------- contract cases: the pot and the fifth ------------------- */

/**
 * Reads world state through the debug handle each build exposes (window.CaveCity2D /
 * window.CaveCity). Position and hidden/taken state are not observable through the
 * save or the HUD, so these gates skip when a build exposes no handle.
 */
const readWorld = (page, id) =>
  page.evaluate((id) => {
    const count = document.getElementById('stoneCount')?.textContent?.trim();
    if (id === '2d') {
      const g = window.CaveCity2D;
      if (!g) return { missing: true };
      const pot = (g.breakables || []).find((b) => b.stoneId === 2) || null;
      const rival = (g.npcs || []).find((n) => n.id === 'rival');
      const pick = (sid) => {
        const s = (g.stones || []).find((x) => x.id === sid);
        return s ? { taken: !!s.taken, hidden: !!s.hiddenInPot, x: s.x, y: s.y } : null;
      };
      return {
        count,
        pot: pot ? { broken: !!pot.broken, x: pot.x, y: pot.y } : null,
        stone2: pick(2),
        stone3: pick(3),
        stone5: pick(5),
        stone2Count: (g.stones || []).filter((x) => x.id === 2).length,
        stone5Count: (g.stones || []).filter((x) => x.id === 5).length,
        rival: rival ? { x: rival.x, y: rival.y, dropped: !!rival.dropped } : null,
      };
    }
    const g = window.CaveCity;
    if (!g) return { missing: true };
    const pot = (g.state?.breakables || []).find((b) => b.stoneId === 2) || null;
    const rival = (g.state?.npcs || []).find((n) => n.id === 'rival');
    const pick = (sid) => {
      const s = (g.state?.stones || []).find((x) => x.id === sid);
      return s ? { taken: !!s.taken, hidden: !!s.hidden, x: s.x, y: s.z } : null;
    };
    return {
      count,
      pot: pot ? { broken: !!pot.broken, x: pot.x, y: pot.z } : null,
      stone2: pick(2),
      stone3: pick(3),
      stone5: pick(5),
      stone2Count: (g.state?.stones || []).filter((x) => x.id === 2).length,
      stone5Count: (g.state?.stones || []).filter((x) => x.id === 5).length,
      rival: rival ? { x: rival.x, y: rival.z, dropped: !!rival.dropped } : null,
    };
  }, id);

const teleportPlayer = (page, id, x, y) =>
  page.evaluate(
    ([id, x, y]) => {
      if (id === '2d') {
        const p = window.CaveCity2D.player;
        p.x = x;
        p.y = y;
      } else {
        const p = window.CaveCity.player;
        p.x = x;
        p.z = y;
      }
    },
    [id, x, y],
  );

const waitCount = (page, value, timeout = 10000) =>
  page
    .waitForFunction((v) => document.getElementById('stoneCount')?.textContent?.trim() === v, value, { timeout })
    .then(() => true)
    .catch(() => false);

/** Wait for n animation frames so a render-loop effect has had its chance to run. */
const nextFrames = (page, n = 2) =>
  page.evaluate(
    (frames) =>
      new Promise((done) => {
        let left = frames;
        const tick = () => (--left <= 0 ? done() : requestAnimationFrame(tick));
        requestAnimationFrame(tick);
      }),
    n,
  );

/** Wait until a fresh run is live at 0/5, tolerating a New Game reload. */
async function waitFreshRun(page, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const ok = await page
      .evaluate(() => {
        const title = document.getElementById('title');
        const count = document.getElementById('stoneCount');
        return !!title && title.classList.contains('hidden') && count?.textContent?.trim() === '0/5';
      })
      .catch(() => false); // the execution context is destroyed while a reload is in flight
    if (ok) return true;
    await page.waitForTimeout(100);
  }
  return false;
}

/** Attach the console/exception collectors every context needs, so the error gate covers it. */
function watchPage(page, errors) {
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
  });
  return page;
}

/** Reads the live player position and the zone name from the HUD. */
const readPlayer = (page, id) =>
  page.evaluate((id) => {
    const g = id === '2d' ? window.CaveCity2D : window.CaveCity;
    if (!g || !g.player) return null;
    const p = g.player;
    return {
      x: p.x,
      y: id === '2d' ? p.y : p.z,
      zone: document.getElementById('zone').textContent.trim(),
    };
  }, id);

/** Parses a build's DISTRICTS table, so the signature check ignores quoting and spacing. */
function parseDistricts(source) {
  const block = source.match(/DISTRICTS\s*=\s*\[([\s\S]*?)\];/);
  if (!block) return null;
  const entries = [];
  for (const match of block[1].matchAll(/\{([^{}]*)\}/g)) {
    const body = match[1];
    const name = body.match(/name:\s*(['"])(.*?)\1/);
    const num = (re) => {
      const hit = body.match(re);
      return hit ? Number(hit[1]) : null;
    };
    const entry = {
      name: name ? name[2] : null,
      cx: num(/\bcx:\s*(-?[\d.]+)/),
      cz: num(/\b(?:cy|cz):\s*(-?[\d.]+)/),
      rx: num(/\brx:\s*(-?[\d.]+)/),
      rz: num(/\b(?:ry|rz):\s*(-?[\d.]+)/),
      shape: body.match(/\bshape:\s*(['"])(.*?)\1/)?.[2] ?? null,
      rect: ['x0', 'z0', 'x1', 'z1'].every((k) => new RegExp(`\\b${k}:`).test(body))
        ? {
            x0: num(/\bx0:\s*(-?[\d.]+)/),
            z0: num(/\bz0:\s*(-?[\d.]+)/),
            x1: num(/\bx1:\s*(-?[\d.]+)/),
            z1: num(/\bz1:\s*(-?[\d.]+)/),
          }
        : null,
    };
    if (entry.name && [entry.cx, entry.cz, entry.rx, entry.rz].every((v) => v !== null)) entries.push(entry);
  }
  return entries;
}

/** True only when the source's districts are this map's, so the walk coordinates apply. */
function mapSignature(source, build) {
  const found = parseDistricts(source);
  if (!found) return { same: false, why: 'no DISTRICTS table in the source' };
  if (found.length !== build.districts.length) {
    return { same: false, why: `${found.length} districts instead of ${build.districts.length}` };
  }
  for (const want of build.districts) {
    const got = found.find((d) => d.name === want.name);
    if (!got) return { same: false, why: `no ${want.name}` };
    if (got.cx !== want.cx || got.cz !== want.cz || got.rx !== want.rx || got.rz !== want.rz) {
      return { same: false, why: `${want.name} sits at (${got.cx},${got.cz}) r=(${got.rx},${got.rz})` };
    }
    if (want.shape && got.shape !== want.shape) return { same: false, why: `${want.name} changed shape` };
    if (want.rect && (!got.rect || ['x0', 'z0', 'x1', 'z1'].some((k) => got.rect[k] !== want.rect[k]))) {
      return { same: false, why: `${want.name} footprint changed` };
    }
  }
  return { same: true };
}

/** The zone both builds spawn in; its hint is the first a run records. */
const SPAWN_ZONE = 'TORCHLIT PLAZA';

/** True when a player position really lies inside a district's tile footprint. */
function atDistrict(build, district, pos) {
  const gx = pos.x / build.grid.cell + build.grid.gx0;
  const gz = pos.y / build.grid.cell + build.grid.gz0;
  if (district.rect) {
    const r = district.rect;
    return gx >= r.x0 && gx <= r.x1 && gz >= r.z0 && gz <= r.z1;
  }
  const dx = (gx - district.cx) / district.rx;
  const dz = (gz - district.cz) / district.rz;
  return dx * dx + dz * dz <= 1;
}

/**
 * Snaps the 3D camera to its settled position after a teleport. The camera lerps toward
 * its target with dt, so a wall-clock wait settles differently on every runner; the
 * build's own step() with a large dt lands it in the same place every time.
 */
const settleCamera = (page, id) =>
  id === '3d'
    ? page.evaluate(() => {
        const g = window.CaveCity;
        if (typeof g?.step === 'function') {
          g.step(0.5);
          g.step(0.5);
        }
      })
    : Promise.resolve();

/**
 * The 3D build repaints a 1440×900 WebGL scene every animation frame. Headless CI's
 * software renderer can take seconds for one frame, so a wall-clock key hold may sample no
 * frames at all and a walk that is still moving reads as stuck. Drawing is not what the
 * crossing gate checks — movement, zone, toast and save logic are unchanged by it — so the
 * district walk paints nothing. The build's own animation loop still drives every frame;
 * the harness only removes what made those frames slow.
 */
const setDrawing = (page, id, enabled) =>
  id === '3d'
    ? page.evaluate((draw) => {
        const renderer = window.CaveCity?.renderer;
        if (!renderer) return false;
        if (draw) {
          if (!renderer.__gatesRender) return false;
          renderer.render = renderer.__gatesRender;
          delete renderer.__gatesRender;
        } else {
          if (renderer.__gatesRender) return true; // already paused
          renderer.__gatesRender = renderer.render;
          renderer.render = () => {};
        }
        return true;
      }, enabled)
    : Promise.resolve(false);

/**
 * Holds the keys for n real animation frames — the build's animation loop must move the
 * player, not the harness stepping the world. The bound keeps a stalled loop from hanging
 * the suite; a timed-out hold keeps whatever movement its frames produced, and the walk's
 * stuck counter decides whether the build failed or the runner is too slow.
 */
async function heldFrames(page, n, timeoutMs = 15000) {
  let timer;
  const expired = new Promise((done) => {
    timer = setTimeout(done, timeoutMs);
  });
  await Promise.race([nextFrames(page, n).catch(() => {}), expired]);
  clearTimeout(timer);
}

/**
 * Reads the 3D build's camera-relative movement basis from the live camera. The build moves
 * along the screen axes derived from the camera-to-player vector, and the camera bearing
 * differs per district, so read it for every hold instead of assuming world axes.
 */
const cameraBasis = (page) =>
  page.evaluate(() => {
    const g = window.CaveCity;
    if (!g?.player || !g.camera || !g.input) return null;
    const p = g.player;
    const c = g.camera.position;
    const dx = p.x - c.x;
    const dz = p.z - c.z;
    const len = Math.hypot(dx, dz);
    // Same fallback as updatePlayer: the camera sits on the player when it is occluded.
    const fx = len > 0.05 ? dx / len : -Math.sin(g.input.camYaw);
    const fz = len > 0.05 ? dz / len : -Math.cos(g.input.camYaw);
    return { fx, fz, rx: -fz, rz: fx };
  });

/**
 * Screen keys that move toward a world-space direction. 2D has no camera basis, so its
 * arrows are world axes; 3D projects the direction onto the live camera axes.
 */
function directionKeys(basis, dx, dy) {
  if (!basis) {
    return [
      dx > 0 ? 'ArrowRight' : dx < 0 ? 'ArrowLeft' : null,
      dy > 0 ? 'ArrowDown' : dy < 0 ? 'ArrowUp' : null,
    ].filter(Boolean);
  }
  const len = Math.hypot(dx, dy) || 1;
  const nx = dx / len;
  const nz = dy / len;
  const alongForward = nx * basis.fx + nz * basis.fz;
  const alongRight = nx * basis.rx + nz * basis.rz;
  return [
    alongForward > 0.25 ? 'ArrowUp' : alongForward < -0.25 ? 'ArrowDown' : null,
    alongRight > 0.25 ? 'ArrowRight' : alongRight < -0.25 ? 'ArrowLeft' : null,
  ].filter(Boolean);
}

/**
 * Walks with real key presses toward a target district, steering from the live player
 * position, and stops only once the HUD names that district AND the player is inside its
 * footprint: the 2D HUD's nearest-district fallback cannot pass as a crossing on its own.
 * Returns { missing } when the build exposes no debug handle, or { reached } with the new
 * zone (null if it never arrived) plus the position it ended on.
 */
async function walkToPoint(
  page,
  id,
  target,
  { timeoutMs = 45000, arriveDist = 2, arrived = null, holdMs = null, holdFrames = 10 } = {},
) {
  await settleCamera(page, id);
  let pos = await readPlayer(page, id);
  if (!pos) return { missing: true };
  const deadline = Date.now() + timeoutMs;
  let stuck = 0;
  let sidestep = false;
  const done = (at) =>
    arrived ? arrived(at) : Math.hypot(target.x - at.x, target.y - at.y) <= arriveDist;

  while (Date.now() < deadline) {
    if (done(pos)) return { reached: true, end: pos };
    const basis = id === '3d' ? await cameraBasis(page) : null;
    let keys = directionKeys(basis, target.x - pos.x, target.y - pos.y);
    if (sidestep && keys.length > 1) keys = [keys[keys.length - 1]]; // slide on one axis
    if (!keys.length) break;

    // Longer holds keep the camera-relative direction stable between corrections. The 3D
    // build waits on real frames, not the clock: CI's software renderer could take longer
    // than the hold itself for one frame, so a timed hold sampled no frames and read as
    // stuck. Its animation loop still moves the player on every frame it gets.
    await page.keyboard.down('ShiftLeft'); // sprint
    for (const key of keys) await page.keyboard.down(key);
    if (id === '3d') await heldFrames(page, holdFrames);
    else {
      // Recompute the hold as the player closes in: a fixed 600ms sprint overshoots a
      // waypoint and oscillates around it. The district walks take the long end; a route
      // waypoint a few pixels away gets a short tap.
      const ms = holdMs ?? Math.max(90, Math.min(600, Math.round((Math.hypot(target.x - pos.x, target.y - pos.y) / 104) * 1000)));
      await page.waitForTimeout(ms);
    }
    for (const key of keys) await page.keyboard.up(key);
    await page.keyboard.up('ShiftLeft');

    const next = await readPlayer(page, id);
    if (!next) return { missing: true };
    if (done(next)) return { reached: true, end: next };

    if (Math.hypot(next.x - pos.x, next.y - pos.y) < STUCK_STEP[id]) {
      stuck += 1;
      sidestep = stuck >= 2; // blocked straight ahead: try sliding along the other axis
      if (stuck >= 4) return { reached: null, end: next };
    } else {
      stuck = 0;
      sidestep = false;
    }
    pos = next;
  }
  return { reached: done(pos), end: pos };
}

/**
 * Walks into a district and returns the old { reached: zone } shape, so the existing
 * crossing gates and their fixtures keep one implementation of the steering loop.
 */
async function walkToDistrict(page, id, target, district, build, timeoutMs = 45000) {
  const result = await walkToPoint(page, id, target, {
    timeoutMs,
    arrived: (at) => at.zone === district.name && atDistrict(build, district, at),
  });
  return {
    missing: result.missing,
    reached: result.reached ? result.end.zone : null,
    end: result.end,
  };
}

/** Converts a tile coordinate from the map tables into the build's world units. */
function tileWorld(build, [gx, gz]) {
  return {
    x: (gx - build.grid.gx0 + 0.5) * build.grid.cell,
    y: (gz - build.grid.gz0 + 0.5) * build.grid.cell,
  };
}

/** Converts a world point back to fractional tile coordinates for zone checks. */
function tileOf(build, p) {
  return {
    gx: p.x / build.grid.cell + build.grid.gx0 - 0.5,
    gz: p.y / build.grid.cell + build.grid.gz0 - 0.5,
  };
}

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * Key-walks a sequence of tile waypoints from wherever the player stands. The 3D paths are
 * sampled every tile so the steering loop stays on the carved route; the 2D paths are
 * spaced at turns. Each waypoint is a pass/fail step: a route that stalls reports the index
 * and position instead of a bare timeout.
 */
async function walkRoute(
  page,
  id,
  build,
  waypoints,
  { finalDist = 12, segmentTimeout = 20000 } = {},
) {
  let last = null;
  for (let i = 0; i < waypoints.length; i += 1) {
    const target = tileWorld(build, waypoints[i]);
    const isLast = i === waypoints.length - 1;
    const result = await walkToPoint(page, id, target, {
      timeoutMs: segmentTimeout,
      // The 3D routes are sampled every tile, so a loose intermediate tolerance would let
      // the player cut a corner into the wall beside the next waypoint and stall there.
      arriveDist: isLast ? finalDist : id === '2d' ? 22 : 1.2,
    });
    if (result.missing) return result;
    if (!result.reached) return { reached: false, at: i, target, end: result.end };
    last = result.end;
  }
  return { reached: true, end: last };
}

/** Jumps while holding the keys toward a world-space target; no teleport. */
async function jumpToward(page, id, target, { holdMs = 750, holdFrames = 60 } = {}) {
  // 60 real 3D frames clear the gap with margin even when the route stops a few tenths
  // short of the launch tile; 30 frames could land on the near edge.
  const before = await readPlayer(page, id);
  if (!before) return { missing: true };
  const basis = id === '3d' ? await cameraBasis(page) : null;
  const dx = target.x - before.x;
  const dy = target.y - before.y;
  // The 2D gap is a one-tile mud strip, so keying the tiny cross-axis offset makes the
  // player slide along the barrier. The 3D jump needs the diagonal to settle into the gap.
  const keys =
    id === '2d'
      ? directionKeys(basis, Math.abs(dx) >= Math.abs(dy) ? dx : 0, Math.abs(dy) > Math.abs(dx) ? dy : 0)
      : directionKeys(basis, dx, dy);
  if (!keys.length) return { before, after: before, missingKeys: true };
  await page.keyboard.down('ShiftLeft');
  for (const key of keys) await page.keyboard.down(key);
  await page.keyboard.press('Space');
  if (id === '3d') await heldFrames(page, holdFrames);
  else await page.waitForTimeout(holdMs);
  for (const key of keys) await page.keyboard.up(key);
  await page.keyboard.up('ShiftLeft');
  await nextFrames(page, 2);
  return { before, after: await readPlayer(page, id) };
}

/** Holds movement toward a barrier and returns the position the build stopped it at. */
async function holdToward(page, id, from, toward, { holdMs = 800, holdFrames = 50, teleport = true } = {}) {
  if (teleport) {
    await teleportPlayer(page, id, from.x, from.y);
    await settleCamera(page, id);
  }
  await nextFrames(page, 2);
  const before = await readPlayer(page, id);
  if (!before) return { missing: true };
  const basis = id === '3d' ? await cameraBasis(page) : null;
  const keys = directionKeys(basis, toward.x - from.x, toward.y - from.y);
  if (!keys.length) return { before, after: before, missingKeys: true };
  await page.keyboard.down('ShiftLeft');
  for (const key of keys) await page.keyboard.down(key);
  if (id === '3d') await heldFrames(page, holdFrames);
  else await page.waitForTimeout(holdMs);
  for (const key of keys) await page.keyboard.up(key);
  await page.keyboard.up('ShiftLeft');
  const after = await readPlayer(page, id);
  return {
    before,
    after,
    moved: after ? distance(before, after) : 0,
  };
}

/**
 * Decides the crossing gate from the walk result. Kept out of the browser work so the
 * fixtures below can assert every branch, including the ones the two real builds never
 * take. Skipping is reserved for a build whose geometry really differs: on this map an
 * unwalkable approach is a collision (or zone-detection) regression, so it fails.
 */
function crossingOutcome({ walk, signature, spawnMatches, shifted, where }) {
  if (walk.missing) return { kind: 'skip', detail: `debug handle disappeared mid-walk (${where})` };
  if (walk.reached) return { kind: 'pass', detail: where };
  if (!signature.same) return { kind: 'skip', detail: `map geometry differs — ${signature.why} (${where})` };
  if (!spawnMatches) {
    return { kind: 'skip', detail: `spawn is not this map's, so the walk coordinates do not apply (${where})` };
  }
  const blocked =
    shifted < 1.5
      ? `barely moved from the approach point (${shifted.toFixed(2)} tiles)`
      : 'moved but never entered another district';
  return {
    kind: 'fail',
    detail: `districts and spawn match this map, so a walk that ${blocked} is a collision or zone-detection regression (${where})`,
  };
}

/**
 * Movement below this per hold means a wall, not progress. The 2D hold is 600ms of pixels;
 * the 3D hold is 10 real frames, and its dt clamp means even a very slow runner advances
 * about a world unit, while a blocked player advances none. The 2D pixel threshold would
 * read a slow 3D hold as stuck and abandon a walk that is still moving.
 */
const STUCK_STEP = { '2d': 1.5, '3d': 0.2 };

/**
 * Stand-off for a swing, in each build's world units: outside the pickup radius
 * (15px / 1.55u) so a release is observable, inside the swing reach (30px / 2.5u).
 */
const SWING_STANDOFF = { '2d': 22, '3d': 2.1 };

/** Stands off a target on one side, aims the club at it, and presses J (the real swing). */
async function swingAt(page, id, target, attempt = 0) {
  const r = SWING_STANDOFF[id];
  const sides = [
    { x: -r, y: 0 },
    { x: r, y: 0 },
    { x: 0, y: -r },
    { x: 0, y: r },
  ];
  const side = sides[attempt % sides.length];
  await teleportPlayer(page, id, target.x + side.x, target.y + side.y);
  await nextFrames(page, 2);
  await page.evaluate(
    ([id, tx, ty]) => {
      const p = (id === '2d' ? window.CaveCity2D : window.CaveCity).player;
      if (id === '2d') {
        const dx = tx - p.x;
        const dy = ty - p.y;
        // Both builds ignore facing at point-blank range; aim by the dominant axis anyway.
        p.dir = Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'right' : 'left') : (dy >= 0 ? 'down' : 'up');
      } else {
        p.dir = Math.atan2(tx - p.x, ty - p.z);
      }
    },
    [id, target.x, target.y],
  );
  await page.keyboard.press('j');
  await page.waitForTimeout(650); // one swing: 0.34s/0.4s windup plus the hit frame
}

/** Polls readWorld until the predicate holds, so a swing's windup never races the assertion. */
async function pollWorld(page, id, done, timeout = 3000) {
  const deadline = Date.now() + timeout;
  let world = await readWorld(page, id);
  while (Date.now() < deadline && !done(world)) {
    await page.waitForTimeout(60);
    world = await readWorld(page, id);
  }
  return world;
}

async function openContext(browser, viewport) {
  const errors = [];
  const context = await browser.newContext({ viewport });
  const page = watchPage(await context.newPage(), errors);
  return { context, page, errors };
}

async function runContractExtras(browser, origin, build) {
  console.log(`[${tag(build.label)}] — pot and fifth contract cases`);
  const { context, page, errors } = await openContext(browser, { width: 1440, height: 900 });

  await page.goto(`${origin}/${build.file}`, { waitUntil: 'load' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#continueBtn');

  /** Seed a save from the title screen (never mid-run, where pagehide would overwrite it). */
  const loadTitleWith = async (save) => {
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('#continueBtn');
    await page.evaluate(([k, v]) => localStorage.setItem(k, JSON.stringify(v)), [build.key, save]);
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('#continueBtn');
  };

  const spawnY = build.spawn[build.fifth[1]];

  /* --- pot2 with an uncollected stone: broken pot, released stone, no second stone --- */
  await loadTitleWith({ ...makeSave(build, []), pot2: true });
  await page.click('#continueBtn');
  await waitTitleHidden(page);
  await nextFrames(page, 2);
  const potWorld = await readWorld(page, build.id);

  if (potWorld.missing) {
    skip(build.label, 'pot2 restores a broken pot and its released stone', 'no debug handle exposed');
    skip(build.label, 'the released pot stone can be collected', 'no debug handle exposed');
    skip(build.label, 'the pot stone can be collected only once', 'no debug handle exposed');
    skip(build.label, 'the pot never yields a second stone', 'no debug handle exposed');
  } else {
    const atPot =
      potWorld.stone2 &&
      Math.abs(potWorld.stone2.x - potWorld.pot.x) <= 1 &&
      Math.abs(potWorld.stone2.y - potWorld.pot.y) <= 1;
    check(
      build.label,
      'pot2 restores a broken pot and its released stone',
      potWorld.pot?.broken === true && potWorld.stone2?.taken === false && potWorld.stone2?.hidden === false && atPot && potWorld.count === '0/5',
      `pot broken=${potWorld.pot?.broken} stone2=${JSON.stringify(potWorld.stone2)} count=${potWorld.count}`,
    );

    const potStone = { x: potWorld.stone2.x, y: potWorld.stone2.y };
    await teleportPlayer(page, build.id, potStone.x, potStone.y);
    const collected = await waitCount(page, '1/5');
    check(build.label, 'the released pot stone can be collected', collected, await text(page, '#stoneCount'));

    // Leave and come back to the same broken pot: it must not award a second stone.
    await teleportPlayer(page, build.id, build.spawn.x, spawnY);
    await nextFrames(page, 3);
    await teleportPlayer(page, build.id, potStone.x, potStone.y);
    await nextFrames(page, 8); // a double-collect would fire on the first frame
    await forceSave(page);
    const potSave = await readSave(page, build.key);
    const afterPot = await readWorld(page, build.id);
    check(
      build.label,
      'the pot stone can be collected only once',
      afterPot.count === '1/5' && JSON.stringify(potSave?.taken) === '[2]',
      `count=${afterPot.count} taken=${JSON.stringify(potSave?.taken)}`,
    );
    check(
      build.label,
      'the pot never yields a second stone',
      afterPot.stone2Count === 1 && afterPot.stone2?.taken === true && afterPot.pot?.broken === true,
      `stone2 objects=${afterPot.stone2Count} taken=${afterPot.stone2?.taken} pot broken=${afterPot.pot?.broken}`,
    );
  }

  /* --- a dropped but uncollected fifth stone restores at its saved position --- */
  const droppedAt = droppedFifthPos(build);
  await loadTitleWith(makeSave(build, [], { fifthDropped: true, fifthPos: droppedAt }));
  await page.click('#continueBtn');
  await waitTitleHidden(page);
  await nextFrames(page, 3);
  const restoredCount = await text(page, '#stoneCount');
  await forceSave(page);
  const restoredSave = await readSave(page, build.key);
  const [ax, ay] = build.fifth;
  const restoredAt =
    restoredSave?.fifth?.dropped === true &&
    Math.abs(restoredSave.fifth[ax] - droppedAt[ax]) <= 0.5 &&
    Math.abs(restoredSave.fifth[ay] - droppedAt[ay]) <= 0.5;
  check(
    build.label,
    'a dropped fifth stone restores at its saved position',
    restoredAt && restoredCount === '0/5',
    `fifth=${JSON.stringify(restoredSave?.fifth)} seeded=${JSON.stringify(droppedAt)} count=${restoredCount}`,
  );

  /* --- a taken fifth stone is never collectible again, at any position --- */
  await loadTitleWith(makeSave(build, [5], { fifthDropped: true, fifthPos: build.spawn }));
  await page.click('#continueBtn');
  await waitTitleHidden(page);
  await nextFrames(page, 8); // a phantom pickup would fire on the first frame
  const takenCount = await text(page, '#stoneCount');
  await forceSave(page);
  const takenSave = await readSave(page, build.key);
  check(
    build.label,
    'a taken fifth stone stays collected and is never re-collected',
    takenCount === '1/5' && JSON.stringify(takenSave?.taken) === '[5]',
    `count=${takenCount} taken=${JSON.stringify(takenSave?.taken)}`,
  );

  check(
    build.label,
    'no console errors in the pot and fifth flows',
    errors.length === 0,
    errors.slice(0, 3).join(' | '),
  );

  await context.close();
}

/* --------------------- gameplay: pot smash and rival bonk ------------------- */

/**
 * Plays the two quest beats that only exist in a run: smashing the Market pot with J to
 * release stone 2, and bonking the Rival Caveman with J to drop stone 5. The save-seeded
 * gates above prove restoration; these prove the mechanics that produce those saves.
 */
async function runGameplayPath(browser, origin, build) {
  console.log(`[${tag(build.label)}] — pot smash and rival bonk`);
  const { context, page, errors } = await openContext(browser, { width: 1440, height: 900 });

  await page.goto(`${origin}/${build.file}`, { waitUntil: 'load' });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.reload({ waitUntil: 'load' });
  await page.click('#newBtn');
  await waitTitleHidden(page);
  await nextFrames(page, 2);

  const fresh = await readWorld(page, build.id);
  if (fresh.missing) {
    skip(build.label, 'J smashes the Mammoth Market pot', 'no debug handle exposed');
  } else {
    /* --- pot: hidden stone, J smash, release, pickup --- */
    check(
      build.label,
      'the Mammoth Market stone starts hidden in an unbroken pot',
      fresh.pot?.broken === false && fresh.stone2?.taken === false && fresh.stone2?.hidden === true,
      `pot=${JSON.stringify(fresh.pot)} stone2=${JSON.stringify(fresh.stone2)}`,
    );

    // The pot may sit against a stall or wall, so try each side until a swing connects.
    let smashed = fresh;
    for (let attempt = 0; attempt < 4 && smashed.pot?.broken !== true; attempt += 1) {
      await swingAt(page, build.id, fresh.pot, attempt);
      smashed = await pollWorld(page, build.id, (w) => w.pot?.broken === true, 900);
    }
    check(build.label, 'J smashes the Mammoth Market pot', smashed.pot?.broken === true, `pot=${JSON.stringify(smashed.pot)}`);

    const released = await pollWorld(page, build.id, (w) => w.stone2?.hidden === false, 1500);
    check(
      build.label,
      'the smashed pot releases its stone in place',
      released.stone2?.hidden === false &&
        released.stone2?.taken === false &&
        Math.hypot(released.stone2.x - fresh.pot.x, released.stone2.y - fresh.pot.y) <= 2 &&
        released.count === '0/5',
      `stone2=${JSON.stringify(released.stone2)} pot=(${fresh.pot.x},${fresh.pot.y}) count=${released.count}`,
    );

    await teleportPlayer(page, build.id, released.stone2.x, released.stone2.y);
    const potCollected = await waitCount(page, '1/5');
    check(build.label, 'the released pot stone can be collected', potCollected, await text(page, '#stoneCount'));
    await forceSave(page);
    const potSave = await readSave(page, build.key);
    check(
      build.label,
      'the pot smash and pickup save pot2 and taken [2]',
      potSave?.pot2 === true && JSON.stringify(potSave?.taken) === '[2]',
      `pot2=${potSave?.pot2} taken=${JSON.stringify(potSave?.taken)}`,
    );

    /* --- rival: first bonk drops the fifth, then pickup --- */
    const beforeBonk = await readWorld(page, build.id);
    if (!beforeBonk.rival) {
      // Declared expected: a build with no NPC position cannot be asked to prove the drop.
      skip(build.label, 'bonking the rival drops the fifth stone', 'the build exposes no NPC position', { expected: true });
    } else {
      check(
        build.label,
        'the fifth stone does not exist before the rival is bonked',
        beforeBonk.rival.dropped === false && beforeBonk.stone5Count === 0,
        `rival=${JSON.stringify(beforeBonk.rival)} stone5Count=${beforeBonk.stone5Count}`,
      );

      // The rival patrols, so re-aim and swing again if it moved out of the first swing.
      let bonked = beforeBonk;
      for (let attempt = 0; attempt < 4 && bonked.rival?.dropped !== true; attempt += 1) {
        await swingAt(page, build.id, bonked.rival, attempt);
        bonked = await pollWorld(page, build.id, (w) => w.rival?.dropped === true || w.stone5Count > 0, 900);
      }
      check(
        build.label,
        'bonking the rival drops exactly one fifth stone',
        bonked.rival?.dropped === true && bonked.stone5Count === 1,
        `rival=${JSON.stringify(bonked.rival)} stone5Count=${bonked.stone5Count}`,
      );

      if (bonked.stone5) {
        // The rival can step into pickup range before the hit lands, so the stone may already
        // be taken; either way the count must reach 2/5 exactly once.
        if (!bonked.stone5.taken) await teleportPlayer(page, build.id, bonked.stone5.x, bonked.stone5.y);
        const fifthCollected = await waitCount(page, '2/5');
        check(build.label, "the rival's dropped fifth stone can be collected", fifthCollected, await text(page, '#stoneCount'));
        await forceSave(page);
        const fifthSave = await readSave(page, build.key);
        const savedTaken = [...(fifthSave?.taken ?? [])].sort((a, b) => a - b);
        check(
          build.label,
          'collecting the rival stone saves taken [2,5] and fifth.dropped',
          JSON.stringify(savedTaken) === '[2,5]' && fifthSave?.fifth?.dropped === true,
          `taken=${JSON.stringify(fifthSave?.taken)} fifth=${JSON.stringify(fifthSave?.fifth)}`,
        );
      }
    }
  }

  check(
    build.label,
    'no console errors in the pot smash and rival bonk flows',
    errors.length === 0,
    errors.slice(0, 3).join(' | '),
  );
  await context.close();
}

/* ---------------- title layout, keyboard, and seen zone hints ---------------- */

const TITLE_ELEMENT_IDS = ['titleCard', 'titleName', 'titleSave', 'continueBtn', 'newBtn', 'titleWarn', 'titleSound'];

/** The prompt requires the whole card to fit a true 900x360 viewport with a 1/5 save. */
async function runTitleAt900(browser, origin, build) {
  console.log(`[${tag(build.label)}] — title card at 900×360 with a 1/5 save`);
  const { context, page, errors } = await openContext(browser, { width: 900, height: 360 });
  await page.goto(`${origin}/${build.file}`, { waitUntil: 'load' });
  await page.evaluate(([k, v]) => localStorage.setItem(k, JSON.stringify(v)), [build.key, makeSave(build, [1])]);
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#continueBtn');
  await page.evaluate(() => document.fonts?.ready ?? null);
  await nextFrames(page, 2);

  const m = await page.evaluate((ids) => {
    const vw = innerWidth;
    const vh = innerHeight;
    const out = {};
    for (const id of ids) {
      const el = document.getElementById(id);
      if (!el) {
        out[id] = null;
        continue;
      }
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      out[id] = {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        visible: r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0,
      };
    }
    const card = document.getElementById('titleCard');
    return {
      vw,
      vh,
      out,
      pageScroll: {
        sw: document.documentElement.scrollWidth,
        cw: document.documentElement.clientWidth,
        sh: document.documentElement.scrollHeight,
        ch: document.documentElement.clientHeight,
      },
      card: { sh: card.scrollHeight, ch: card.clientHeight, sw: card.scrollWidth, cw: card.clientWidth },
    };
  }, TITLE_ELEMENT_IDS);

  const offscreen = TITLE_ELEMENT_IDS.filter((id) => {
    const r = m.out[id];
    return !r || !r.visible || r.left < -0.5 || r.top < -0.5 || r.right > m.vw + 0.5 || r.bottom > m.vh + 0.5;
  });
  check(
    build.label,
    'every title element fits inside 900×360',
    offscreen.length === 0,
    offscreen.length ? `outside or hidden: ${offscreen.join(', ')}` : `${m.vw}×${m.vh}`,
  );
  check(
    build.label,
    'the 900×360 page does not scroll',
    m.pageScroll.sw <= m.pageScroll.cw && m.pageScroll.sh <= m.pageScroll.ch,
    `scroll ${m.pageScroll.sw}×${m.pageScroll.sh} vs client ${m.pageScroll.cw}×${m.pageScroll.ch}`,
  );
  check(
    build.label,
    'the title card is not clipped internally',
    m.card.sh <= m.card.ch + 1 && m.card.sw <= m.card.cw + 1,
    `content ${m.card.sw}×${m.card.sh} in box ${m.card.cw}×${m.card.ch}`,
  );
  check(build.label, 'no console errors at 900×360', errors.length === 0, errors.slice(0, 3).join(' | '));

  await context.close();
}

/** Native Tab between the buttons, Enter/Space activation, and the focus the card starts with. */
async function runTitleKeyboard(browser, origin, build) {
  console.log(`[${tag(build.label)}] — title keyboard`);
  const { context, page, errors } = await openContext(browser, { width: 1440, height: 900 });
  const active = () => page.evaluate(() => document.activeElement?.id ?? '(none)');

  await page.goto(`${origin}/${build.file}`, { waitUntil: 'load' });
  await page.evaluate(() => localStorage.clear());
  await page.evaluate(([k, v]) => localStorage.setItem(k, JSON.stringify(v)), [build.key, makeSave(build, [1])]);
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#continueBtn');

  check(build.label, 'Continue is focused when a save exists', (await active()) === 'continueBtn', await active());

  await page.keyboard.press('Tab');
  const afterTab = await active();
  await page.keyboard.press('Shift+Tab');
  const afterShiftTab = await active();
  check(
    build.label,
    'Tab and Shift+Tab move between the title buttons',
    afterTab === 'newBtn' && afterShiftTab === 'continueBtn',
    `Tab→${afterTab}, Shift+Tab→${afterShiftTab}`,
  );

  await page.keyboard.press('Enter');
  const enteredContinue = await waitTitleHidden(page).then(() => true).catch(() => false);
  check(
    build.label,
    'Enter activates the focused Continue button',
    enteredContinue && (await text(page, '#stoneCount')) === '1/5',
    `count=${await text(page, '#stoneCount')}`,
  );

  await page.reload({ waitUntil: 'load' }); // title again, with the 1/5 save written on pagehide
  await page.waitForSelector('#continueBtn');
  await page.keyboard.press('Tab');
  const focused = await active();
  await page.keyboard.press('Space');
  // Waits on the resulting state, so it holds whether the build reloads or clears in place.
  const freshRun = await waitFreshRun(page);
  const freshSave = await readSave(page, build.key);
  check(
    build.label,
    'Space activates New Game and clears the run',
    focused === 'newBtn' && freshRun && (freshSave?.taken ?? []).length === 0,
    `focused=${focused} at0of5=${freshRun} taken=${JSON.stringify(freshSave?.taken)}`,
  );
  check(build.label, 'no console errors in the keyboard flow', errors.length === 0, errors.slice(0, 3).join(' | '));

  await context.close();
}

/** A zone hint that is already in seenHints must not toast again after reload. */
async function runSeenZoneHints(browser, origin, build) {
  console.log(`[${tag(build.label)}] — seen zone hints`);
  const { context, page, errors } = await openContext(browser, { width: 1440, height: 900 });
  const toast = () =>
    page.evaluate(() => ({
      shown: document.getElementById('toast').classList.contains('show'),
      text: document.getElementById('toast').textContent.trim(),
    }));

  await page.goto(`${origin}/${build.file}`, { waitUntil: 'load' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'load' });
  await page.click('#newBtn');
  await waitTitleHidden(page);
  const toastAppeared = await page
    .waitForFunction(() => document.getElementById('toast').classList.contains('show'), null, { timeout: 3000 })
    .then(() => true)
    .catch(() => false);
  const first = await toast();
  check(
    build.label,
    'the first run toasts the spawn zone by name',
    toastAppeared && first.text === SPAWN_ZONE,
    `${toastAppeared} "${first.text}"`,
  );

  await forceSave(page);
  const saved = await readSave(page, build.key);
  // Format-agnostic: the contract requires the key to be recorded, not a specific spelling.
  check(
    build.label,
    'the zone toast is recorded in seenHints',
    Array.isArray(saved?.seenHints) && saved.seenHints.length >= 1,
    JSON.stringify(saved?.seenHints),
  );

  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#continueBtn');
  // Record any toast appearance instead of sampling once, so a delayed re-toast cannot slip past.
  await page.evaluate(() => {
    const el = document.getElementById('toast');
    window.__toastShows = 0;
    new MutationObserver(() => {
      if (el.classList.contains('show')) window.__toastShows += 1;
    }).observe(el, { attributes: true, attributeFilter: ['class'] });
  });
  await page.click('#continueBtn');
  await waitTitleHidden(page);
  await page.waitForTimeout(2600); // one full toast lifetime (2.1–2.2s) with the observer armed
  const toastShows = await page.evaluate(() => window.__toastShows);
  check(
    build.label,
    'a seen zone hint does not re-toast after reload',
    toastShows === 0,
    `toast show events=${toastShows}`,
  );
  check(build.label, 'no console errors in the zone-hint flow', errors.length === 0, errors.slice(0, 3).join(' | '));

  await context.close();
}

/* ------------------- crossing walks: all four districts ------------------- */

/**
 * Walks into every district with real key presses and checks each one's HUD name, toast
 * and recorded seen hint. TORCHLIT PLAZA is where a run spawns, so its crossing is the
 * spawn itself; the other three are walked in from a tunnel point outside each footprint.
 */
async function runDistrictWalk(browser, origin, build) {
  console.log(`[${tag(build.label)}] — district crossings and zone hints`);
  const { context, page, errors } = await openContext(browser, { width: 1440, height: 900 });
  const source = await readFile(join(ROOT, build.file), 'utf8');
  const signature = mapSignature(source, build);

  await page.goto(`${origin}/${build.file}`, { waitUntil: 'load' });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#newBtn');
  await page.click('#newBtn');
  await waitFreshRun(page);
  const drawingPaused = await setDrawing(page, build.id, false);

  // The spawn district is the fourth. Its hint is the first toast a run records, so it is
  // checked from the save rather than from a toast that would already be gone.
  const plaza = build.districts.find((d) => d.name === SPAWN_ZONE);
  const spawn = await readPlayer(page, build.id);
  const spawnSave = await readSave(page, build.key);
  const spawnHints = Array.isArray(spawnSave?.seenHints) ? spawnSave.seenHints : [];
  const spawnMatches =
    !!spawn && Math.hypot(spawn.x - build.spawn.x, spawn.y - (build.spawn.y ?? build.spawn.z)) < 1;
  check(
    build.label,
    `spawns inside ${SPAWN_ZONE} and the HUD names it`,
    !!spawn && !!plaza && spawn.zone === SPAWN_ZONE && atDistrict(build, plaza, spawn),
    spawn ? `zone=${spawn.zone} at=(${spawn.x},${spawn.y})` : 'no player',
  );
  check(
    build.label,
    `the ${SPAWN_ZONE} hint is recorded as seen`,
    spawnHints.includes(`zone:${SPAWN_ZONE}`),
    JSON.stringify(spawnHints),
  );

  for (const crossing of build.crossings) {
    const district = build.districts.find((d) => d.name === crossing.name);
    const gate = `walking crosses into ${crossing.name} and the HUD names it`;
    const hintGate = `entering ${crossing.name} toasts its name and records the seen hint`;

    // Record every toast this walk shows, so a 2s hint cannot expire before it is read.
    await page.evaluate(() => {
      window.__zoneObserver?.disconnect();
      const el = document.getElementById('toast');
      window.__zoneToasts = [];
      window.__zoneObserver = new MutationObserver(() => {
        const shown = el.textContent.trim();
        if (el.classList.contains('show') && shown && window.__zoneToasts[window.__zoneToasts.length - 1] !== shown) {
          window.__zoneToasts.push(shown);
        }
      });
      window.__zoneObserver.observe(el, { attributes: true, attributeFilter: ['class'], childList: true, subtree: true });
    });

    await teleportPlayer(page, build.id, crossing.approach.x, crossing.approach.y);
    await nextFrames(page, 2);
    const at = await readPlayer(page, build.id);
    // The approach must be outside the district and must not already read its name, or the
    // walk would pass without a crossing. That holds for both maps' chosen tunnel points.
    const outside = !!at && !!district && !atDistrict(build, district, at) && at.zone !== crossing.name;
    // 3D: every hold now waits on real frames, so a slow runner's far market approach needs
    // more wall-clock headroom than a 2D pixel walk; 2D keeps the shorter budget.
    const budget = build.id === '3d' ? 90000 : 45000;
    const walk = at ? await walkToDistrict(page, build.id, crossing.target, district, build, budget) : { missing: true };
    const end = walk.end ?? at;
    const shifted = end ? Math.hypot(end.x - crossing.approach.x, end.y - crossing.approach.y) : 0;
    const where = `spawn=${SPAWN_ZONE} approach=(${crossing.approach.x},${crossing.approach.y}) outside=${outside} map=${signature.same ? 'this map' : 'differs'} draw=${drawingPaused ? 'paused' : 'on'} reached=${walk.reached ?? 'none'} shifted=${shifted.toFixed(2)}`;
    const outcome = crossingOutcome({ walk, signature, spawnMatches, shifted, where });
    const passed = outcome.kind === 'pass' && outside;

    if (outcome.kind === 'skip') {
      skip(build.label, gate, outcome.detail);
      skip(build.label, hintGate, outcome.detail);
      continue;
    }

    await nextFrames(page, 2);
    const toasts = await page.evaluate(() => window.__zoneToasts ?? []);
    const save = await readSave(page, build.key);
    const hints = Array.isArray(save?.seenHints) ? save.seenHints : [];
    check(
      build.label,
      gate,
      passed,
      `${where} zone=${end?.zone ?? '?'} at=(${end?.x ?? '?'},${end?.y ?? '?'})`,
    );
    check(
      build.label,
      hintGate,
      passed && toasts.includes(crossing.name) && hints.includes(`zone:${crossing.name}`),
      `toasts=${JSON.stringify(toasts)} seenHints=${JSON.stringify(hints)}`,
    );
  }

  // Every walk above recorded its hint in this run's save. Reload and Continue: with all
  // four hints seen, not one may toast again. The reload is a fresh page, so it draws with
  // the build's own renderer again.
  await setDrawing(page, build.id, true);
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#continueBtn');
  await page.evaluate(() => {
    const el = document.getElementById('toast');
    window.__toastShows = 0;
    new MutationObserver(() => {
      if (el.classList.contains('show')) window.__toastShows += 1;
    }).observe(el, { attributes: true, attributeFilter: ['class'] });
  });
  await page.click('#continueBtn');
  await waitTitleHidden(page);
  await page.waitForTimeout(2600); // one full toast lifetime (2.1–2.2s) with the observer armed
  const reloadShows = await page.evaluate(() => window.__toastShows);
  const reloadSave = await readSave(page, build.key);
  const reloadHints = Array.isArray(reloadSave?.seenHints) ? reloadSave.seenHints : [];
  const allSeen = [SPAWN_ZONE, ...build.crossings.map((c) => c.name)].every((name) =>
    reloadHints.includes(`zone:${name}`),
  );
  check(
    build.label,
    'the market, pond and hall hints do not re-toast after reload',
    allSeen && reloadShows === 0,
    `seenHints=${JSON.stringify(reloadHints)} toast show events=${reloadShows}`,
  );

  check(build.label, 'no console errors in the district walk', errors.length === 0, errors.slice(0, 3).join(' | '));
  await context.close();
}

/* ------------------- map physics: barriers and full routes ------------------ */

/**
 * Walks into a wall, a market stall and deep water and asserts the build's own collision
 * stops the player before the barrier. Coordinates are tile points on this map (the same
 * table the district walks use), so a map change skips rather than silently testing a
 * different place.
 */
async function runMapPhysics(browser, origin, build) {
  console.log(`[${tag(build.label)}] — map collision and spawn routes`);
  const source = await readFile(join(ROOT, build.file), 'utf8');
  const signature = mapSignature(source, build);
  const physics = PHYSICS[build.id];
  const { context, page, errors } = await openContext(browser, { width: 1440, height: 900 });

  await page.goto(`${origin}/${build.file}`, { waitUntil: 'load' });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.reload({ waitUntil: 'load' });
  await page.click('#newBtn');
  await waitFreshRun(page);
  await setDrawing(page, build.id, false);

  if (!signature.same) {
    const detail = `map geometry differs — ${signature.why}`;
    for (const name of Object.keys(physics.collision)) {
      skip(build.label, `walking into a ${name} stops the player`, detail);
    }
    for (const name of Object.keys(physics.routes)) {
      skip(build.label, `key-walks from spawn to ${name}`, detail);
    }
    await context.close();
    return;
  }

  const spawn = { x: build.spawn.x, y: build.spawn.y ?? build.spawn.z };
  const resetSpawn = async () => {
    await teleportPlayer(page, build.id, spawn.x, spawn.y);
    await settleCamera(page, build.id);
    await nextFrames(page, 2);
  };

  for (const [name, spec] of Object.entries(physics.collision)) {
    const from = tileWorld(build, spec.from);
    const toward = tileWorld(build, spec.toward);
    const result = await holdToward(page, build.id, from, toward);
    // No further input: a stopped player must not keep drifting inside the accepted band.
    // (Pushing again would measure movement along the barrier, not stationarity.)
    if (build.id === '2d') await page.waitForTimeout(150);
    else await nextFrames(page, 5);
    const rest = await readPlayer(page, build.id);
    const drift = rest && result.after ? distance(result.after, rest) : Infinity;
    const stopped = drift <= (build.id === '2d' ? 0.5 : 0.05);
    const pass =
      !!result.before &&
      !result.missing &&
      result.moved >= spec.moved &&
      spec.pass(result.after ?? result.before, build) &&
      stopped;
    check(
      build.label,
      `walking into a ${name} stops the player`,
      pass,
      result.before && result.after
        ? `from=(${result.before.x.toFixed(2)},${result.before.y.toFixed(2)}) to=(${result.after.x.toFixed(2)},${result.after.y.toFixed(2)}) moved=${result.moved.toFixed(2)} drift=${drift.toFixed(2)}`
        : 'no player handle',
    );
  }

  for (const [name, route] of Object.entries(physics.routes)) {
    const gate = `key-walks from spawn to ${name}`;
    await resetSpawn();
    const walked = await walkRoute(page, build.id, build, route.waypoints, {
      finalDist: route.finalDist ?? (build.id === '2d' ? 12 : 1.2),
    });
    if (walked.missing) {
      skip(build.label, gate, 'no debug handle exposed');
      continue;
    }

    let at = await readPlayer(page, build.id);
    let pass = walked.reached;
    let detail = walked.reached
      ? `at=(${at?.x?.toFixed(1)},${at?.y?.toFixed(1)}) zone=${at?.zone}`
      : `stalled at waypoint ${walked.at} (${walked.target ? `${walked.target.x},${walked.target.y}` : '?'}) at=(${at?.x?.toFixed(1)},${at?.y?.toFixed(1)})`;

    if (route.district) {
      const district = build.districts.find((d) => d.name === route.district);
      pass = pass && !!district && !!at && at.zone === route.district && atDistrict(build, district, at);
    } else if (route.target === 'pot') {
      const world = await readWorld(page, build.id);
      const near = world.pot && at ? distance(at, world.pot) : Infinity;
      pass = pass && !!world.pot && near <= route.near;
      detail += ` potDistance=${Number.isFinite(near) ? near.toFixed(1) : '?'}`;
    } else if (route.target === 'rival') {
      // The rival patrols a large loop, so walk toward its live position and re-aim; the
      // gate proves the patrol area is reachable, not that a moving target stands still.
      let live = await readWorld(page, build.id);
      let near = Infinity;
      for (let attempt = 0; attempt < 4 && live.rival; attempt += 1) {
        await walkToPoint(page, build.id, live.rival, { timeoutMs: 15000, arriveDist: route.near });
        at = await readPlayer(page, build.id);
        live = await readWorld(page, build.id);
        near = at && live.rival ? distance(at, live.rival) : Infinity;
        if (near <= route.near) break;
      }
      pass = pass && !!live.rival && near <= route.near;
      detail += ` rivalDistance=${Number.isFinite(near) ? near.toFixed(1) : '?'}`;
    } else if (route.target === 'stone3') {
      const jumped = await jumpToward(page, build.id, tileWorld(build, route.jumpTo));
      let world = await readWorld(page, build.id);
      if (!world.stone3) {
        skip(build.label, gate, 'the build exposes no stone 3');
        continue;
      }
      const stone = { x: world.stone3.x, y: world.stone3.y };
      await walkToPoint(page, build.id, stone, {
        timeoutMs: 15000,
        arriveDist: route.near,
      });
      world = await pollWorld(page, build.id, (w) => w.stone3?.taken === true, 1500);
      at = await readPlayer(page, build.id);
      pass = pass && world.stone3?.taken === true;
      detail += ` jump=(${jumped.after?.x?.toFixed(1)},${jumped.after?.y?.toFixed(1)}) stone3Taken=${!!world.stone3?.taken}`;
    }

    check(build.label, gate, pass, detail);
  }

  check(build.label, 'no console errors in map collision and routes', errors.length === 0, errors.slice(0, 3).join(' | '));
  await context.close();
}

/**
 * Runs the same barrier walk against a source-mutated build. A removed wall must make the
 * wall gate fail; a sealed tunnel must make the market route fail. These are proofs that
 * the gates are not vacuous, and they fail the suite if a mutation quietly stops applying.
 */
async function runMutantProofs(browser, origin, build) {
  console.log(`[${tag(build.label)}] — gate mutants`);
  const physics = PHYSICS[build.id];
  const wallSpec = physics.collision.wall;
  const wallMutant = MUTANTS[`${build.id}:wall`];
  const tunnelMutant = MUTANTS[`${build.id}:tunnel`];

  for (const type of ['wall', 'tunnel']) {
    const { context, page, errors } = await openContext(browser, { width: 1440, height: 900 });
    await page.goto(`${origin}/${build.file}?mutant=${type}`, { waitUntil: 'load' });
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });
    await page.reload({ waitUntil: 'load' });
    await page.click('#newBtn');
    await waitFreshRun(page);
    await setDrawing(page, build.id, false);

    if (type === 'wall') {
      const result = await holdToward(
        page,
        build.id,
        tileWorld(build, wallSpec.from),
        tileWorld(build, wallSpec.toward),
      );
      const gatePass =
        !!result.before &&
        !result.missing &&
        result.moved >= wallSpec.moved &&
        wallSpec.pass(result.after ?? result.before, build);
      const caught =
        !!result.before &&
        !result.missing &&
        result.moved >= wallSpec.moved &&
        !wallSpec.pass(result.after ?? result.before, build) &&
        wallSpec.past(result.after, build);
      check(
        'mutants',
        `${build.id} mutant: ${wallMutant.why} makes the wall gate fail`,
        caught,
        result.after
          ? `wall gate passed=${gatePass} moved=${result.moved.toFixed(2)} at=(${result.after.x.toFixed(2)},${result.after.y.toFixed(2)})`
          : 'no player handle',
      );
    } else {
      const route = physics.routes.market;
      const walked = await walkRoute(page, build.id, build, route.waypoints, {
        segmentTimeout: 15000,
      });
      const spawn = { x: build.spawn.x, y: build.spawn.y ?? build.spawn.z };
      const progressed = !!walked.end && distance(walked.end, spawn) > build.grid.cell * 2;
      const atSealedTunnel = !!walked.end && tunnelMutant.stallZone(walked.end, build);
      check(
        'mutants',
        `${build.id} mutant: ${tunnelMutant.why} makes the market route fail`,
        !walked.missing && walked.reached === false && progressed && atSealedTunnel,
        walked.missing
          ? 'no debug handle'
          : walked.reached
            ? 'the route still reached the market'
            : `stalled at waypoint ${walked.at} at=(${walked.end?.x?.toFixed(1)},${walked.end?.y?.toFixed(1)}) atSeal=${atSealedTunnel}`,
      );
    }

    check('mutants', `${build.id} ${type} mutant has no console errors`, errors.length === 0, errors.slice(0, 3).join(' | '));
    await context.close();
  }
}

/* --------------------- external assets and libraries --------------------- */

const INLINE_SCHEME = /^(?:#|data:|blob:|about:|mailto:|tel:|javascript:)/i;
// Namespace URIs are identifiers, not fetches; inline SVG/XML markup is self-contained.
const NAMESPACE_URLS = new Set([
  'http://www.w3.org/2000/svg',
  'https://www.w3.org/2000/svg',
  'http://www.w3.org/1999/xlink',
  'http://www.w3.org/1999/xhtml',
  'http://www.w3.org/XML/1998/namespace',
]);

/**
 * Collects every URL-ish reference in the file: attribute values, CSS url()/@import,
 * absolute http(s) URLs and protocol-relative URLs that follow a quote or paren.
 * Bare `//` comment text is deliberately not matched.
 */
function scanExternalRefs(source) {
  const found = new Map(); // url -> how it was referenced
  const patterns = [
    [/\b(?:src|href|poster|srcset|data)\s*=\s*["']([^"']+)["']/gi, 'attribute', false],
    [/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi, 'css url()', false],
    [/@import\s+(?:url\(\s*)?['"]?([^'")\s;]+)/gi, '@import', false],
    [/\bhttps?:\/\/[^\s"'`)<>,;\\]+/gi, 'inline URL', true],
    [/["'`(]\s*\/\/[a-z0-9][a-z0-9.-]*\.[a-z]{2,}[^\s"'`)<>,;\\]*/gi, 'protocol-relative URL', true],
  ];
  for (const [re, kind, whole] of patterns) {
    for (const match of source.matchAll(re)) {
      const raw = (whole ? match[0] : match[1] ?? '')
        .replace(/^["'`(]\s*/, '')
        .trim()
        .replace(/[.,;:]+$/, '');
      if (!raw) continue;
      if (!found.has(raw)) found.set(raw, kind);
    }
  }
  return found;
}

const isAllowedRef = (url, build) =>
  url === '' ||
  url === '?' ||
  INLINE_SCHEME.test(url) ||
  NAMESPACE_URLS.has(url) ||
  build.allowedExternal.includes(url);

/**
 * Proves the scanner itself is not vacuous before trusting a clean result on the builds:
 * forbidden references must be caught and the pinned Three.js tag must be allowed.
 */
function runScannerSelfCheck() {
  console.log('\nScanner self-check');
  const fixture = [
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Press+Start+2P">',
    '<style>@import url("https://fonts.googleapis.com/css?family=Roboto");',
    'body { background: url(//cdn.example.com/tile.png); }</style>',
    '<script src="https://cdn.jsdelivr.net/npm/three@0.147.0/build/three.min.js"></script>',
    '<img src="data:image/png;base64,AAAA">',
  ].join('\n');
  const allowedBuild = { allowedExternal: BUILDS[1].allowedExternal };
  const refs = [...scanExternalRefs(fixture).keys()];
  const flagged = refs.filter((url) => !isAllowedRef(url, allowedBuild));
  const expected = [
    'https://fonts.googleapis.com/css2?family=Press+Start+2P',
    'https://fonts.googleapis.com/css?family=Roboto',
    '//cdn.example.com/tile.png',
  ];
  check(
    'scanner',
    'flags a forbidden stylesheet, @import and protocol-relative image',
    expected.every((url) => flagged.includes(url)),
    `flagged: ${flagged.join(', ') || 'none'}`,
  );
  check(
    'scanner',
    'allows the pinned three.js tag and inline data: URIs',
    !flagged.some((url) => url.includes('three@0.147.0')) && !flagged.some((url) => url.startsWith('data:')),
    `${refs.length} refs seen`,
  );
}

/** Fails when a build depends on anything the prompt forbids: CDN libraries, fonts, images, audio. */
async function runNoExternalRefs(browser, origin, build) {
  console.log(`[${tag(build.label)}] — external assets`);
  const { context, page, errors } = await openContext(browser, { width: 1440, height: 900 });

  // Static: catches references in code paths a test run never reaches.
  const source = await readFile(join(ROOT, build.file), 'utf8');
  const refs = scanExternalRefs(source);
  const violations = [...refs.entries()].filter(([url]) => !isAllowedRef(url, build));
  check(
    build.label,
    'the source references nothing external beyond the allowlist',
    violations.length === 0,
    `${refs.size} refs, ${violations.length} disallowed${violations.length ? `: ${violations.map(([url, kind]) => `${kind}: ${url}`).join(' | ')}` : ''}`,
  );

  // Runtime: catches whatever the page actually fetches, on load and once a run starts.
  const requested = new Set();
  page.on('request', (req) => requested.add(req.url()));
  const externalRefs = () =>
    [...requested].filter((url) => !url.startsWith(origin) && !INLINE_SCHEME.test(url)).sort();
  const disallowed = (urls) => urls.filter((url) => !build.allowedExternal.includes(url));

  await page.goto(`${origin}/${build.file}`, { waitUntil: 'load' });
  await nextFrames(page, 3);
  const onLoad = externalRefs();
  check(
    build.label,
    'loading the build fetches nothing external beyond the allowlist',
    disallowed(onLoad).length === 0,
    `external: ${onLoad.join(', ') || 'none'}`,
  );

  if (build.allowedExternal.length) {
    // Keeps the allowlist honest: the 3D build must really load its pinned Three.js.
    const missing = build.allowedExternal.filter((url) => !onLoad.includes(url));
    check(build.label, 'loads the pinned three.js CDN it declares', missing.length === 0, `missing: ${missing.join(', ') || 'none'}`);
  }

  // Play phase: start a run, so anything fetched while playing is caught. Only requests
  // added after load count, so a load-time failure is reported once, by the load gate above.
  await page.click('#newBtn');
  await waitTitleHidden(page);
  await nextFrames(page, 5);

  const duringPlay = externalRefs().filter((url) => !onLoad.includes(url));
  check(
    build.label,
    'starting a run adds no external requests beyond the allowlist',
    disallowed(duringPlay).length === 0,
    `added during play: ${duringPlay.join(', ') || 'none'}`,
  );

  check(build.label, 'no console errors while loading and starting a run', errors.length === 0, errors.slice(0, 3).join(' | '));

  await context.close();
}

/* --------------------------- cross-build New Game --------------------------- */

async function runNewGameScope(browser, origin) {
  console.log('\nNew Game scope (both builds, shared mute)');
  const errors = [];
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page2d = watchPage(await context.newPage(), errors);
  const page3d = watchPage(await context.newPage(), errors);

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

  await page2d.click('#newBtn');
  const freshRun = await waitFreshRun(page2d);
  check('both', 'New Game skips the title once', freshRun && (await isTitleHidden(page2d)), `at0of5=${freshRun}`);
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

  // The other build's own title, loaded fresh: proves the shared setting and the untouched
  // save through its UI, not just through the raw localStorage values above.
  await page3d.goto(`${origin}/${threeD.file}`, { waitUntil: 'load' });
  await page3d.waitForSelector('#continueBtn');
  check(
    'both',
    'the 3D title reads SOUND: OFF from the shared setting',
    (await text(page3d, '#titleSound')).includes('SOUND: OFF'),
    await text(page3d, '#titleSound'),
  );
  check(
    'both',
    'the 3D save still reads CONTINUE — 1 / 5 after a 2D New Game',
    (await text(page3d, '#continueBtn')).includes('CONTINUE — 1 / 5'),
    await text(page3d, '#continueBtn'),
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
  check('both', 'no console errors in the New Game scope flow', errors.length === 0, errors.slice(0, 3).join(' | '));

  await context.close();
}

/* ------------------- New Game's one-time title skip key ------------------- */

/**
 * New Game writes `sessionStorage['caveCity.skipTitle'] = '1'` and reloads; boot must read it,
 * remove it, skip the title once, and let the title return on the next normal load.
 */
async function runSkipTitle(browser, origin, build) {
  console.log(`[${tag(build.label)}] — New Game one-time title skip`);
  const { context, page, errors } = await openContext(browser, { width: 1440, height: 900 });
  const skipKey = () => page.evaluate(() => sessionStorage.getItem('caveCity.skipTitle'));

  await page.goto(`${origin}/${build.file}`, { waitUntil: 'load' });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.evaluate(([k, v]) => localStorage.setItem(k, JSON.stringify(v)), [build.key, makeSave(build, [1])]);
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#continueBtn');
  const clean = await skipKey();
  check(build.label, 'a normal load leaves no one-time title skip behind', clean === null, String(clean));

  await page.click('#newBtn');
  const fresh = await waitFreshRun(page);
  check(build.label, 'New Game skips the title on its immediate reload', fresh && (await isTitleHidden(page)), `at0of5=${fresh}`);
  const consumed = await skipKey();
  check(build.label, 'the one-time title skip is consumed after boot', consumed === null, String(consumed));

  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#continueBtn');
  check(
    build.label,
    'the title returns on the next normal load after New Game',
    await page.isVisible('#titleCard'),
  );
  check(build.label, 'no console errors in the one-time skip flow', errors.length === 0, errors.slice(0, 3).join(' | '));

  await context.close();
}

/* ------------- crossing gate fixtures: the branches the builds never take ------------- */

/**
 * Tiny stand-ins, not builds: a district table and a player the harness can teleport and
 * walk. They exist so the skip branches (moved geometry, moved spawn) and the new fail
 * branch stay exercised in CI, instead of only being reachable by editing a real build.
 */
const FIXTURES = [
  {
    file: 'tests/fixtures/crossing-moved-district.html',
    why: 'moved district',
    expect: 'skip',
    detail: /^map geometry differs — CHIEF'S ROCK HALL sits at \(62,55\) r=\(12,10\)/,
  },
  {
    file: 'tests/fixtures/crossing-moved-spawn.html',
    why: 'moved spawn',
    expect: 'skip',
    detail: /^spawn is not this map's, so the walk coordinates do not apply/,
  },
  {
    file: 'tests/fixtures/crossing-blocked-approach.html',
    why: 'blocked approach',
    expect: 'fail',
    detail: /barely moved from the approach point \(0\.00 tiles\).*regression/,
  },
  {
    file: 'tests/fixtures/crossing-moved-no-crossing.html',
    why: 'moved, no crossing',
    expect: 'fail',
    detail: /moved but never entered another district/,
  },
  {
    file: 'tests/fixtures/crossing-vanished-handle.html',
    why: 'handle vanished',
    expect: 'skip',
    detail: /^debug handle disappeared mid-walk/,
  },
];

async function runCrossingFixtures(browser, origin) {
  console.log('\nCrossing gate fixtures');
  const build = BUILDS[0]; // the fixtures reuse the 2D map's spawn and hall walk coordinates
  const hall = build.districts.find((d) => d.name === "CHIEF'S ROCK HALL");
  const route = build.crossings.find((c) => c.name === hall.name);
  for (const fixture of FIXTURES) {
    const name = fixture.file.split('/').pop();
    const source = await readFile(join(ROOT, fixture.file), 'utf8');
    const { context, page, errors } = await openContext(browser, { width: 1440, height: 900 });
    await page.goto(`${origin}/${fixture.file}`, { waitUntil: 'load' });
    await nextFrames(page, 2);

    // Mirrors the real gate, so the fixtures test the same path the builds go through.
    const start = await readPlayer(page, '2d');
    const spawnZone = (await text(page, '#zone')).trim();
    const signature = mapSignature(source, build);
    const at = { x: build.spawn.x, y: build.spawn.y };
    const spawnMatches = !!start && Math.hypot(start.x - at.x, start.y - at.y) < 1;
    const approach = route.approach;

    if (start) await teleportPlayer(page, '2d', approach.x, approach.y);
    await nextFrames(page, 2);
    const walk = start ? await walkToDistrict(page, '2d', route.target, hall, build, 15000) : { missing: true };
    const shifted = walk.end ? Math.hypot(walk.end.x - approach.x, walk.end.y - approach.y) : 0;
    const where = `spawn=${spawnZone} at=(${start?.x},${start?.y}) map=${signature.same ? 'this map' : 'differs'} reached=${walk.reached ?? 'none'} shifted=${shifted.toFixed(2)}`;

    const outcome = crossingOutcome({ walk, signature, spawnMatches, shifted, where });
    check(
      'fixtures',
      `${name} (${fixture.why}) reports ${fixture.expect.toUpperCase()}`,
      outcome.kind === fixture.expect && fixture.detail.test(outcome.detail),
      `${outcome.kind}: ${outcome.detail}`,
    );
    check('fixtures', `${name} has no console errors`, errors.length === 0, errors.slice(0, 3).join(' | '));
    await context.close();
  }
}

/* ----------------------------------- main ---------------------------------- */

const { server, origin } = await startServer();
const browser = await chromium.launch();
let failed = 0;
try {
  console.log(`Serving ${ROOT} at ${origin}`);
  runScannerSelfCheck();

  // Sequential: running both builds at once contended for the runner's cores and did not
  // measurably shorten the harness step (296-382s parallel vs 311s sequential).
  for (const build of BUILDS) {
    await runBuild(browser, origin, build);
    await runSkipTitle(browser, origin, build);
    await runContractExtras(browser, origin, build);
    await runGameplayPath(browser, origin, build);
    await runTitleAt900(browser, origin, build);
    await runTitleKeyboard(browser, origin, build);
    await runSeenZoneHints(browser, origin, build);
    await runDistrictWalk(browser, origin, build);
    await runMapPhysics(browser, origin, build);
    await runMutantProofs(browser, origin, build);
    await runNoExternalRefs(browser, origin, build);
  }
  await runCrossingFixtures(browser, origin);
  await runNewGameScope(browser, origin);
} finally {
  await browser.close();
  await new Promise((done) => server.close(done));
}

const total = results.length;
const passed = results.filter((r) => r.pass === true).length;
const skipped = results.filter((r) => r.pass === null);
const expectedSkips = skipped.filter((r) => r.expected);
const unexpectedSkips = skipped.filter((r) => !r.expected);
// A skip is a gate that did not run, so on these builds it is a coverage loss, not a pass.
// Declared expected skips and --allow-skips are the only ways past it.
const ALLOW_SKIPS = process.argv.includes('--allow-skips');
failed = results.filter((r) => r.pass === false).length + (ALLOW_SKIPS ? 0 : unexpectedSkips.length);
console.log(
  `\n${passed}/${total} gates passed${skipped.length ? `, ${skipped.length} skipped${expectedSkips.length ? ` (${expectedSkips.length} expected)` : ''}${!ALLOW_SKIPS && unexpectedSkips.length ? ' (an unexpected skip fails)' : ''}` : ''}${failed ? ` — ${failed} failed` : ''}`,
);
if (failed) {
  console.log('\nFailures:');
  for (const r of results.filter((x) => x.pass === false)) {
    console.log(`  - ${r.build}: ${r.gate}${r.detail ? ` (${r.detail})` : ''}`);
  }
  if (!ALLOW_SKIPS) {
    console.log('\nUnexpected skips (pass --allow-skips to permit them):');
    for (const r of unexpectedSkips) {
      console.log(`  - ${r.build}: ${r.gate}${r.detail ? ` (${r.detail})` : ''}`);
    }
  }
}
process.exit(failed ? 1 : 0);
