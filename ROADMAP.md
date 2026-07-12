# ROADMAP.md — MVP build order

Phases are sequential. Each has a gate (must pass before moving on) and a time-box (when it expires, take the SPEC.md fallback and log it). "Day" = one focused working session; treat time-boxes as effort budgets.

## Phase 0 — Recon and scaffold (box: 1 day)
- Read SimITL repo + pr0p write-up. Record in DECISIONS.md: how it patches the clock, how it steps SITL, where/whether it injects eRPM and gyro noise, what's portable.
- Pin a Betaflight release tag. Clone. Confirm SITL target builds natively (linux) as a baseline.
- Scaffold: Vite + TS + COOP/COEP headers, empty workers, SAB seqlock helper, Three.js hello-scene.
- Gate: native SITL binary builds and runs; dev server shows crossOriginIsolated === true.

## Phase 1 — SITL to WASM with in-memory lockstep bridge (box: 3 days; this is the hard one)
- Emscripten build of the SITL target. Strip/replace dyad UDP with exported functions: bf_init, bf_step(dt_us), bf_push_state(fdm-like struct), bf_pull_motors, bf_push_rc(channels).
- Virtual clock replacing micros64/nanos64; scheduler stepped deterministically.
- eeprom.bin on Emscripten FS, persisted to IndexedDB. Apply a default config; CLI-diff ingestion can be a stub.
- Harness: JS test that steps SITL against a trivial "perfect hover" state and confirms motor outputs respond to RC.
- Gate: in-browser SITL arms, responds to RC steps, runs ≥2 kHz virtual PID loop faster than real-time on a mid laptop.
- Fallbacks if stuck: adopt SimITL direct-call architecture; reduce loop rate; single-threaded build (no pthreads) if the threading port is the blocker — lockstep may not need SITL's threads at all. Prefer the simplest structure that steps deterministically.

## Phase 2 — Physics core, closed loop, first flight (box: 2 days)
- Rigid body (semi-implicit Euler, 2 kHz), torque-balance motors, battery, thrust/torque with inflow term, rotor drag, quadratic body drag, ground plane collision via Rapier, ground effect (clamped fallback form fine).
- Close the loop: physics → gyro/attitude → SITL → motors → physics.
- Keyboard input path so it's testable headless/without gamepad.
- Gate: automated hover, punch-out, rate, and free-fall tests pass (bands in CLAUDE.md).

## Phase 3 — Render + input, human-flyable (box: 2 days)
- Three.js map (merged static geometry, gates, no shadows), FPV camera with tilt/FOV settings, pose interpolation, resolution scale slider.
- Gamepad mapping/calibration UI, AETR default, saved to localStorage.
- Debug panel: tunables, loop rates, RPM, V_batt, arm/disarm.
- Agent tuning bridge per SPEC.md: `tuning/params.json` file-watch → live hot-apply with on-screen toast; telemetry sessions persisted to `tuning/telemetry/`; `tuning/README.md` param dictionary started.
- Gate: flyable end-to-end in Chrome at 60 fps with physics ≥2 kHz; a scripted "figure-8 rate command" replay renders smoothly; editing params.json from the shell changes flight behavior mid-flight within 1 s and a telemetry session file appears on disarm.

## Phase 4 — Filters do real work (box: 2 days)
- 8 kHz (or 4 kHz) gyro-callback synthesis: analytic vibration sinusoids + noise floor per SPEC.md.
- Synthetic eRPM injection patch so the RPM filter tracks. Virtual blackbox device wired up with download button.
- Gate: spectrum test passes — pre-filter FFT shows motor peaks tracking RPM; post-filter shows them notched; disabling the RPM filter in CLI visibly changes the post-filter spectrum.
- Fallback: dynamic-notch-only, documented.

## Phase 5 — Feel layer + polish (box: 2 days)
- Propwash/VRS injection with the three tunables; drop test passes.
- Lumped forward-flight pitch-up via A·Rᵀv coefficients (small, tunable).
- Prop-strike motor kill on collision. Crash/reset flow (R to respawn).
- CLI diff paste box actually applies (verify a rates change alters flight).
- README, licensing section, DECISIONS.md finalized.
- Gate: all CLAUDE.md tests green; fresh `npm run build` output serves as a static site and flies.

## Deliberately out of scope
See SPEC.md cut list. If you finish early, improve the debug/tuning panel and test coverage rather than adding features — Justin's first act will be tuning by feel, and that panel is what makes his feedback actionable.
