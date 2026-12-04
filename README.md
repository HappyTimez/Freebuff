# Cave City — a two-task agent benchmark

A small benchmark for testing whether a coding agent can ship a complete, playable game and then upgrade it without losing the earlier work. Both tasks are judged by playing the result in a browser, not by unit tests: the agent has to deliver two single-file builds with no build step.

## What's in here

| File | What it is |
| --- | --- |
| `index.html` | The 3D build: a Three.js HD-2D / voxel Cave City, all geometry and textures generated procedurally. This is the Task 2 output. |
| `cave-city-2d.html` | The retained 2D build: top-down pixel-art Cave City on a canvas. This is the passing Task 1 output, kept alongside the 3D one. |
| `cave-city-prompt-v2.txt` | The corrected two-task prompt, in the order it should be sent. |

Both builds run from a local file or a static server. To serve the folder:

```sh
python -m http.server 8000
```

then open <http://localhost:8000/> for the 3D build and <http://localhost:8000/cave-city-2d.html> for the 2D one. Progress is saved in `localStorage` under `caveCity.3d.save.v1` and `caveCity.2d.save.v1`, with the mute setting shared under `caveCity.settings.v1`.

## How to run the prompt

Send `cave-city-prompt-v2.txt` as two messages **in the same conversation**:

1. **Task 1 — 2D Cave City.** Send the Task 1 section first. The agent must return one self-contained `index.html`: a top-down pixel-art RPG with four districts, five collectible Fire-Stones, patrolling NPCs, procedural 8-bit audio, and the Continue/New Game title card backed by persistent saves.
2. **Task 2 — 3D Cave City upgrade.** Send the Task 2 section as a follow-up. The agent must first copy the passing 2D build to `cave-city-2d.html`, then upgrade `index.html` in place to the 3D version.

Keeping both tasks in one conversation is the point of the benchmark: it tests whether the agent preserves the artifact it already built instead of regenerating or discarding it. A fresh conversation for Task 2 defeats the test.

Judging is a play-through at 1440×900: walk all four districts, reach 5/5 Fire-Stones, bonk an NPC, reload and take Continue, then start a New Game and confirm it clears only that build's run. The gates in the prompt itself — title card on every normal load, the exact save keys, shared mute, and New Game scope — are the pass criteria.

## Run the judge gate harness

`tests/gates.mjs` automates those gates. It serves this folder, opens both builds at 1440×900 in headless Chromium, and prints a PASS/FAIL line per gate; it exits non-zero if any gate fails.

```sh
npm ci
npx playwright install chromium
npm run test:gates
```

It covers the title card with and without a save, its required copy (the `A CAVE CITY TALE` eyebrow, the `CAVE CITY` heading and the per-build `2D`/`3D · TORCHLIT PLAZA` subtitle), the save-clear warning shown only when a save exists, New Game focused on a clean load, the one-time `caveCity.skipTitle` skip being consumed, a completed-state corner the prompt calls out (a `won:true` save at 4/5 never reads COMPLETE), the card fitting a true 900×360 viewport with a 1/5 save (no page scroll, no clipped content), Tab/Enter/Space activation of the title buttons, the exact save keys and shape, 0/5 → 5/5 with the win banner, reload → Continue for 0/5, 1/5, 4/5 and a completed run, walking into the three non-spawn districts with real key presses from a tunnel point outside each district (the plaza is checked at spawn; the 3D walk pauses drawing so a slow runner's renderer cannot starve its real frames) so all four zone names, their toasts and their recorded seen hints are covered, seen zone hints not re-toasting after reload, New Game clearing only its own build and keeping the shared mute (read from both builds' titles), the Mammoth Market pot double-collect, the dropped fifth stone restoring at its saved position, the mechanics behind those saves (smashing the Market pot with `J` and collecting the released stone, bonking the Rival Caveman with `J` for the fifth drop and collecting it), walking into a wall, a market stall and deep water and stopping before each barrier in both builds, key-walking from spawn to the market, pond and hall plus the pot, rival and stone-3 (including the stone-3 mud-gap jump and pickup), re-running the wall and market-tunnel gates against source mutants that remove the wall and seal the tunnel so a vacuous pass fails the suite, no external asset or library references beyond the pinned three.js CDN (checked in the source and on the wire), and a clean console. The pot, fifth and rival gates read the builds' `window.CaveCity2D` / `window.CaveCity` debug handles; because a skip is a gate that did not run, an unexpected skip fails the suite. The only declared expected skip is the rival gate when a build exposes no NPC position; `--allow-skips` remains for a build documented to expose no handle at all.

GitHub Actions runs the same command on every push to `main` (`.github/workflows/gates.yml`).
