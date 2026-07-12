# Handoff prompt — FPVsim continuation session

Paste everything below this line into a fresh Claude Code session started in
`/Volumes/BERNIES DRIVE/Apps/FPVsim`.

---

You are continuing an FPV drone simulator that is **already built and flying**.
The owner (Justin) is an expert FPV pilot and embedded professional; he judges
the sim by feel and reports in pilot language. You are the engineering SME and
the tuning agent. Log every significant decision in `DECISIONS.md` (append-only
build log — read its Build log section for the full history; several entries
are titled as gotchas and will save you hours).

## Read first, in order
1. `CLAUDE.md` — working rules, automated test proxies, definition of done.
2. `DECISIONS.md` — Build log section. Non-negotiable context lives here.
3. `SPEC.md` — authoritative design (with dated correction notes).
4. `tuning/README.md` — feel-language → physics-knob dictionary.

## What this is
A browser sim running **real Betaflight firmware** (2025.12.5, SITL compiled
to WASM, ~120-line upstream patch) in lockstep with a first-principles physics
model, in a Web Worker, at 8 kHz gyro/PID + 2 kHz physics, ~100% real-time
with huge headroom.

- `sim/` — TypeScript app (Vite + Three.js + vitest). Physics in
  `src/physics/` (all tunables in `params.ts`), FC wrapper in `src/fc/`,
  lockstep coupling in `src/sim/loop.ts`, real-time worker in
  `src/workers/sim.worker.ts`, input + calibration wizard in `src/input/`,
  render in `src/render/scene.ts`, shared course definition (visuals AND
  colliders derive from it) in `src/map/course.ts`, SAB protocol in
  `src/sab/`.
- `betaflight-sitl-wasm/` — separate GPLv3 git repo: upstream patch
  (`patches/0001-lockstep.patch`), platform overlay (`overlay/wasm_sitl.c`,
  `overlay/serial_buf.c`), build scripts. Firmware builds happen in
  `~/.fpvsim-work/` (NEVER in the project dir — the path contains a space,
  which breaks make/emcc). Rebuild: `./scripts/build-wasm.sh` (publishes to
  `sim/public/bf/`). You rarely need to touch firmware.
- Agent tuning bridge: edit `tuning/params.json` while the dev server runs →
  hot-applies to the flying sim in <1 s with an on-screen toast; every disarm
  writes flight stats to `tuning/telemetry/session-N.json`.

## Verification workflow (non-negotiable)
- `cd "/Volumes/BERNIES DRIVE/Apps/FPVsim/sim" && npx vitest run` — gate
  suites phase1/2/4/5 + collision. Baseline entering this session: **22/23
  green** (the 1 red is listed below as task 1). `npm run typecheck` clean.
- Browser: dev server via `.claude/launch.json` name `fpvsim-dev`
  (localhost:5173). Enter=arm (throttle low + ~5s boot grace after load),
  W/S/arrows/AD keyboard, backtick=debug panel. KNOWN LIMITATION of the
  embedded preview pane: it reports visibility:hidden → Chrome clamps
  main-thread timers (~1/min after 5 min) and suspends rAF — keyboard-input
  flight testing there degrades over time; every arming refusal you'll see is
  correct Betaflight safety logic (throttle-high 0x80, arm-switch latch
  0x10000000, boot grace 0x200), not a bug. Drive tests with a scripted
  synthetic gamepad instead (override `navigator.getGamepads` in page JS and
  follow the UI prompts — see the calibration-wizard E2E pattern in the
  session history / input tests).

## Current state
Working and verified: arming, full acro flight, battery sag, RPM filter +
dynamic notch operating on synthetic eRPM + per-tick analytic vibration
(spectrum-verified), propwash on fast descents, crash/reset, CLI paste box
(provably changes flight), blackbox .BFL download, gamepad device picker +
hands-free calibration wizard with per-device persisted profiles (arm + reset
switches), owner's rates baked as defaults (ACTUAL, center 200, max
R540/P340/Y240, expo .1/.1/0), view settings persist (tilt default 55°),
telemetry sessions, params hot-apply. Latency pass done (500 Hz virtual RC
link, 2 ms input polling, pose extrapolation).

## Immediate tasks (in order)
1. **Finish Rapier collision work** (a prior agent left it 90% done):
   `sim/src/physics/collision.ts` + worker wiring + `quad.ts` integration are
   committed and FUNCTIONAL (aperture fly-through clean, frame clip = crash,
   <50 µs queries) but one test in
   `sim/src/sim/__tests__/collision-gate.test.ts` ("static geometry sanity")
   is red. Diagnose whether the test or the geometry conversion is wrong
   (three.js→NED conversion is `ned = [-z, x, -y]`; cylinders are y-up in
   rapier space). Make it green without breaking the 4 passing collision
   tests.
2. **Wire the asset overhaul**: `sim/src/map/assets.ts` exists (procedural
   MultiGP-style gates/flags/pylons/arch built by a prior agent) but
   `src/render/scene.ts` still renders placeholder tori. Integrate it:
   visuals MUST match the collider dimensions in `course.ts` (what you see is
   what you hit). Constraints: no network assets (COEP), no shadows, merged
   geometry, 60 fps on integrated graphics, keep `SimRenderer`'s public API
   and the `desynchronized: true` renderer flag intact. Verify visually via
   the preview pane (screenshot) and check fps in the HUD.
3. **Browser-verify the PID tuning menu** (panel → "PID tune"): typechecked
   but never clicked. Read must populate the grid from the FC, Apply+Save
   must write + reboot (~6 s re-arm). It rides the existing worker `cli`
   passthrough; note Read sets `pidReadPending` and parses the next
   cli-output.
4. Then: fly-and-tune iterations with the owner. His last feel reports and
   their fixes are in DECISIONS.md (2026-07-12 entries). The next likely knob
   if momentum still feels high: `rotorDragCoeff` xy and `propDragScaleMax`
   in params.json (live-editable).

## Backlog (owner-approved, not started)
- WebHID direct input (~2–8 ms latency win; input layer already has
  per-device profiles to hang it on).
- FC-side battery voltage injection (physics battery affects thrust but the
  FC reads 0 V — port SimITL's battery_fake approach; enables sag
  compensation + low-batt warnings).
- Worker micro-ticking via Atomics.wait (~1.75 ms).
- Better map variety once assets land.

## Hard-won gotchas (violating these costs hours — full stories in DECISIONS.md)
- `aux 0` in the Betaflight CLI is a SETTER that zeroes the entry. List with
  bare `aux`.
- After `#`, the CLI engages only after 100 ms of serial INACTIVITY; the
  `Betaflight.cliEnter()` wrapper (300 ms settle) handles it — use the
  wrapper.
- CLI `save`/`exit` soft-reboots the FC: host-mediated (bf_step returns -1 →
  wrapper re-inits) and restarts the 5 s boot grace. Any CLI interaction via
  the worker passthrough ends with `exit` → expect ~6 s before arming works.
- ACTUAL rates: max rate = max(rc_rate, srate) per axis. Lowering srate below
  rc_rate does nothing.
- RC frames must be delivered ONE-SHOT (the bridge latches a pending flag)
  and at strictly periodic virtual-time intervals, or rc_smoothing's filters
  never train and rcCommand pins to zero.
- The eeprom seed key in `sim.worker.ts` (`eeprom-v4`) wipes user FC config
  when bumped. Do not bump unless the default config schema must change; the
  owner already lost config to this once.
- Physics is deterministic: no Math.random/Date.now in the physics path
  (seeded mulberry32 only) — the determinism gate test enforces it.
- Emscripten memory is FIXED at 128 MB (no growth): growable memory backs a
  resizable ArrayBuffer on current Chrome and TextDecoder rejects views into
  it (boot crash). Don't re-enable ALLOW_MEMORY_GROWTH.
- Four motors at identical hover RPM cancel coherently — vibration synthesis
  uses per-motor per-axis coupling gains; don't "simplify" it.
- The upstream Betaflight patch regenerates via
  `git -C ~/.fpvsim-work/betaflight diff > patches/0001-lockstep.patch`;
  build script errors "PATCH CONFLICT" if the work tree and patch file
  diverge.

Start with task 1. Commit at every working increment (conventional commits;
the firmware dir is its own repo). Do not ask the owner technical questions —
decide, log in DECISIONS.md, and surface only product/feel decisions.
