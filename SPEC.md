# SPEC.md — Web-Based FPV Simulator MVP

This is the single authoritative spec. It merges an original design, an adversarial review that corrected it, and explicit scope cuts. Where anything here conflicts with your own research findings against current Betaflight source, verify against source and update this file with a note.

## Product definition

A browser-based FPV drone simulator that runs **real Betaflight firmware** (SITL compiled to WASM) against a first-principles physics model, targeting realistic acro flight feel on low-end hardware. MVP = one flyable quad on one simple map, acro mode only, with a user-suppliable Betaflight CLI diff.

## Non-negotiable design decisions (do not revisit)

1. Real Betaflight SITL in WASM. Not a reimplementation of the PID stack. If SITL cannot be made to work in the browser, the project fails honestly rather than shipping a fake.
2. In-memory bridge, not UDP. Replace SITL's dyad/UDP socket layer with exported C functions reading/writing shared memory.
3. Lockstep. SITL advances on a virtual clock driven by the physics loop. Never wall-clock.
4. Physics in a Web Worker at fixed timestep. Rendering decoupled, interpolated.
5. Gamepad polled on main thread (Gamepad API is unavailable in workers), written to SharedArrayBuffer.
6. COOP/COEP cross-origin isolation from day one (required for SAB and WASM threads).

## Explicitly cut from MVP (do not build)

- Wind/turbulence (Dryden), ceiling/wall effects, learned residuals, BEMT
- WebHID input path (Gamepad API is fine; ~1 frame latency accepted)
- Cross-browser deterministic replay, leaderboards
- iPad/mobile support
- DShot quantization, ESC desync modeling
- 2-RC battery model (1-RC only)
- Angle/horizon/turtle modes, GPS modes (acro only; USE_IMU_CALC stays off, attitude fed from sim quaternion)
- Live MSP connection to app.betaflight.com (paste-CLI-diff instead)
- Multiple maps, lap timing, DVR, multiplayer

> **2026-07-12 post-MVP scope expansion (owner-directed):** the MVP above is
> complete and the product goal now explicitly includes multiple landscapes,
> a full track editor/sharing, racing, multiplayer, replay ghosts, damage, and
> optional wind. These are no longer prohibited for post-MVP work. Wind must
> remain deterministic, default off, use relative air velocity in the existing
> force/moment model (not a random world-force shortcut), be included in lobby
> configuration identity, and preserve the 8 kHz/integrated-graphics gates.
> Optional analog/RF video degradation is likewise authorized post-MVP, but it
> must derive from distance plus shared terrain/collider geometry, remain a
> single existing post-process pass, default disabled, and never perturb flight
> physics or the FC loop.
>
> **2026-07-13 battery correction:** post-MVP fidelity work now feeds the
> physics pack's terminal voltage and current into Betaflight through a virtual
> VBAT/IBAT ADC. Betaflight retains ownership of ADC filtering, sag filtering,
> cell count, warning state, current/mAh integration, blackbox battery fields,
> and future OSD values. This does not replace the authorized 1-RC physics pack
> with a second battery model.

## Architecture

Four domains:

1. **FC Worker** — Betaflight SITL WASM. Gyro in, motor demands out. Runs Betaflight's own scheduler against virtual time.
2. **Physics Worker** — 6DOF rigid body + actuators + aero at fixed timestep (default 2 kHz body integration; see rate architecture). May be the same worker as FC if simpler; lockstep makes co-location natural.
3. **Main thread** — gamepad polling into SAB, UI, orchestration, CLI diff loading.
4. **Render** — Three.js, OffscreenCanvas worker where supported, main-thread fallback. WebGL2 baseline.

State exchange: SharedArrayBuffer ring buffers / seqlock. Writer pattern: Atomics.store(seq, odd) → write payload → Atomics.store(seq, even). Readers retry on odd or changed seq. No Atomics.wait on main thread.

## SITL integration facts (verified against source during the review; re-verify line-level details)

> **2026-07-11 update (verified against pinned `2025.12.5`):** the SITL target moved to `src/platform/SIMULATOR/` (`sitl.c`, `target/SITL/target.h`, `mk/SITL.mk`). `fdm_packet` gained a trailing `double pressure` field, and a native `rc_packet` struct (double timestamp + uint16_t channels[16]) now exists. Everything else below re-verified and correct: no eRPM path (only writer of `dshotTelemetryState` is `src/main/drivers/dshot.c`), `USE_IMU_CALC` undef'd, `SIMULATOR_*_SYNC` commented out, wall-clock via `micros64_real`/`CLOCK_MONOTONIC` in sitl.c, `USE_BLACKBOX_VIRTUAL` present.

- Interface structs in `src/main/target/SITL/target.h` (now `src/platform/SIMULATOR/target/SITL/target.h`):
  - Inbound `fdm_packet`: double timestamp; double imu_angular_velocity_rpy[3] (rad/s); double imu_linear_acceleration_xyz[3]; double imu_orientation_quat[4] (w,x,y,z); double velocity_xyz[3]; double position_xyz[3]. NED.
  - Outbound `servo_packet`: float motor_speed[4], normalized [0,1].
- Gyro path is clean: sim gyro is written at raw-ADC level via the virtual gyro driver and passes through the full filter chain (lowpass → dynamic notch → RPM filter). No bypass. Injected vibration reaches the dynamic notch correctly.
- **eRPM path does not exist in stock SITL.** `servo_packet` is output-only; nothing populates `dshotTelemetryState`. Without a patch, the RPM filter is silently inert. Required patch: each cycle, write synthetic eRPM (from physics motor state, converted with the configured motor pole count) into the firmware's DShot telemetry structures at the same point bidirectional DShot would.
- `#undef USE_IMU_CALC` in SITL target: attitude comes straight from `fdm.imu_orientation_quat`. Correct for acro MVP. Leave it.
- No stock lockstep: SITL uses `clock_gettime(CLOCK_MONOTONIC)` via `micros64_real`/`nanos64_real`; the `SIMULATOR_*_SYNC` defines are commented out. Patch: replace the clock functions with a virtual clock advanced by the sim; drive scheduler deterministically.
- SITL defines `SIMULATOR_MULTITHREAD` and spawns threads (dyad UDP RX, PID). The in-memory bridge eliminates the UDP threads entirely. Map remaining execution into the worker; under Emscripten pthreads, preallocate the pool and never block the main thread.
- SITL blackbox has a virtual backend (Betaflight PR #14325) — usable for in-browser logging and for the verification gates below.
- eeprom.bin → Emscripten virtual FS, persisted to IndexedDB. CLI diff applied by seeding EEPROM or via MSP text interface internally.

## Prior art to mine before writing code

**SimITL** (successor to KwadSimITL; engine behind pr0p; developer write-up at blog.sigsegowl.xyz/pr0p). It rebuilt SITL as a directly-callable shared library in lockstep, injects motor/prop/frame noise visible in blackbox, models battery sag, runs PID at 1.6 kHz. Its patch set likely covers the virtual clock, direct-call bridge, and eRPM/noise injection. Check license compatibility (Betaflight forks are GPLv3 anyway). KwadSimITL is based on Betaflight 4.1.0 and stale since 2020 — port ideas forward to a current Betaflight release, do not build on the old base. Also reference: gym-pybullet-drones BetaAviary (UDP wall-clock, useful for packet semantics only), betaflight.com/docs/development/SITL.

## Physics model (corrected, final for MVP)

Frames: NED body/earth matching the SITL packet convention. All state SI.

### Rigid body
- ṗ = v
- v̇ = −g·z_W + c·z_B − R·D·Rᵀ·(v−v_wind)  (Faessler RA-L 2018 form; c = mass-normalized collective thrust)
- Ṙ = R·ω̂
- ω̇ = J⁻¹(τ − ω×Jω − τ_g − A·Rᵀ·v − B·ω)

J diagonal. τ_g = per-prop gyroscopic torque Σ I_prop·Ωᵢ·(ω × z_B)·(spin direction) plus yaw reaction I_prop·dΩᵢ/dt terms. A·Rᵀv is the lumped velocity-dependent aero moment (this is where forward-flight pitch-up lives — fit coefficients, do not model mechanisms). B·ω is rate damping. Integrator: semi-implicit (symplectic) Euler at 2 kHz. RK4 unnecessary.

### Rotor drag
D = diag(dx, dy, dz), **mass-normalized, units 1/s**, applied in the acceleration equation. Starting values 0.3, 0.3, 0.15 s⁻¹. (The original spec mislabeled these N·s/m — do not repeat.) Optional upgrade if feel demands: force form scaled by Σωᵢ so drag vanishes at motor stop.

### Thrust and torque per rotor
- T = c_T·Ω² − c_v·Ω·v_axial   (linear inflow correction; v_axial = rotor-normal inflow, body z)
- Q = c_Q·Ω²
- c_v: start at c_v = c_T·Ω_hover/v_pitch as a seed and tune so thrust ≈ 0 near prop pitch speed; leave as a tunable.

### Motor/ESC (torque balance — this replaces fixed time constants)
- I_rotor·dΩ/dt = Kt·(V_batt·u − Ω/Kv)/R_phase − Q_aero(Ω, v_axial)
- Kt = 1/Kv (SI). u = SITL motor demand [0,1].
- Braking: when the electrical term goes negative (u below back-EMF point), apply it — that IS damped-light regenerative braking. Clamp phase current to a max (e.g. 60 A) to bound both accel and braking torque.
- This yields operating-point-dependent lag (~15–25 ms effective at high RPM for a 5"), voltage sag coupling into transients, and fast symmetric-ish braking, all from one equation. Sanity check: step response time constant should land in 15–50 ms depending on operating point.

### Battery (1-RC Thevenin)
- V_term = V_OC(SoC) − I·R0 − V_RC; dV_RC/dt = −V_RC/(R1·C1) + I/C1; SoĊ = −I/(3600·Q_Ah)
- V_OC(SoC): linear 3.5→4.2 V/cell is fine for MVP. I = Σ electrical motor power / V_term (solve algebraically or lag one step).
- R0: use ~4 mΩ/cell cell-level + ~10 mΩ pack wiring/ESC path lumped. 6S 1300 mAh default.

### Propwash / VRS (simplified, one knob set)
- v_h = √(T_hover_per_rotor/(2ρA)). For the reference quad ≈ 7.8 m/s.
- Trigger: rotor-normal descent component V_d such that V_d/v_h > 0.7 (rotor descending into own wake — condition on body-z inflow, not world vertical speed).
- Effect: band-limited noise (bandpass ~5–30 Hz) on roll/pitch torque + thrust fluctuation, amplitude ramping from 0 at V_d/v_h=0.7 to max (~15% of hover thrust equivalent) near V_d/v_h≈1.0–1.3, scaled by throttle.
- Implementation: white noise → 2nd-order bandpass → gain envelope. One threshold, one gain, one bandwidth. Expose all three as tunables.

### Ground effect
- He & Leang quasi-steady singularity-free model preferred; acceptable MVP fallback: T_ratio = 1/(1−(R/4z)²) clamped to ≤1.25 and faded out by z = 4R (avoid the singularity by clamping z ≥ 0.3R).

### Gyro synthesis and rate architecture (Nyquist-critical — do not shortcut)

> **2026-07-12 correction (owner feel-verified):** Physics integration now
> always matches the Betaflight gyro/PID rate, currently 8 kHz. The earlier
> 2 kHz body / 8 kHz FC split introduced avoidable motor/thrust/body-rate
> granularity that was visible in sharp large-aircraft transients. Mismatched
> rates are rejected; there is one physics integration per real FC tick.

- Rigid body and SITL gyro/PID both run at 8 kHz virtual (pid_process_denom set accordingly), or both fall back together to 4 kHz if perf-gated.
- At **every** SITL gyro read, synthesize: gyro = ω_body(held/interpolated from last physics step) + Σ_motors Σ_harmonics(1..3) A_k·sin(2π·k·(RPMᵢ/60)·t_virtual + φᵢ) + white noise floor.
- Evaluate sinusoids analytically at exact virtual time. Never sample-and-hold vibration from the 2 kHz loop — it aliases (motor fundamentals ~400–600 Hz, 3rd harmonic to ~1500+ Hz).
- Amplitudes: scale with throttle; starting point A_1 ≈ 5 deg/s at full throttle per motor, harmonics at 1/2 and 1/4 of fundamental amplitude, white floor ~0.3 deg/s RMS. Tunables.
- Matching synthetic eRPM must be injected (see SITL facts) so the RPM filter tracks. Verification: blackbox FFT shows notches at motor frequencies.

### Body drag
Included via D (rotor drag) plus a per-axis quadratic term F = −½ρ·CdA·|v|·v with CdA_xy ≈ 0.015 m², CdA_z ≈ 0.045 m² starting values. Tune so terminal dive speed lands ~150–180 km/h.

### Collision
Rapier, collision-only. Quad = single convex hull or box. Restitution ~0.3, friction ~0.6. Prop strike = zero that motor's Ω on contact impulse above a threshold. Nothing fancier.

## Reference airframe parameters (5" racer, NeuroBEM-derived)

| Param | Value |
|---|---|
| Mass | 0.772 kg |
| Ixx / Iyy / Izz | 0.0025 / 0.0021 / 0.0043 kg·m² |
| Arm length (motor to CG) | 0.118 m |
| c_T | 1.563e-6 N/(rad/s)² |
| c_Q | 1.909e-8 N·m/(rad/s)² |
| Prop radius R | 0.0635 m; A = 0.0127 m² |
| I_rotor (prop+bell) | ~1.2e-6 kg·m² |
| Motor Kv | 1750 rpm/V → Kv_SI = 1750·2π/60 rad/s/V |
| R_phase | 0.06 Ω |
| Max phase current clamp | 60 A |
| Battery | 6S 1300 mAh, R0 total ≈ 35 mΩ, R1=0.01 Ω, C1=1 F |
| Hover throttle target | ~28–35% |
| TWR | ~6–8:1 |

These are starting values. Kv/R_phase/I_rotor are representative for a 2207 1750KV class motor — if research finds better manufacturer numbers, use them and note the source.

## Betaflight config for the sim default

Load a sane 4.5+ default: acro, rates typical (e.g. actual rates 200 center / 670 max), RPM filter on, dynamic notch on, bidirectional-dshot assumed on (so RPM filter configures), motor_poles=14. Users can paste their own diff.

## Rendering (MVP)

Three.js, one static map (flat ground + a grid of simple gates/boxes, merged geometry, baked/hemisphere lighting, no shadows), simple quad mesh, FPV camera with configurable tilt (default 25°) and FOV (default 4:3 150° diagonal equivalent — expose as setting). Resolution scale slider (default 0.8). Pose interpolated from physics SAB. Target 60 fps on integrated graphics.

**2026-07-12 post-MVP correction:** Authored course objects are no longer constrained to upright yaw-only placement. Portable tracks may carry a normalized Three.js quaternion, and editor preview, merged flight visuals, Rapier primitives, RF obstruction, and race aperture timing must consume that same transform. Legacy yaw-only tracks remain valid and migrate on load.

**2026-07-13 post-MVP correction:** Landscape is authored track data. Portable track packages carry the validated terrain profile, surface theme, relief scale, and deterministic seed. The editor preview, renderer, terrain collision, object conformance, RF obstruction, timing, ghosts, and multiplayer configuration must refer to that exact landscape. Authored object Y means clearance above local terrain; legacy packages migrate to flat grass.

**2026-07-13 post-MVP correction:** A landscape surface theme is also its deterministic ground-contact material, not only a texture palette. Preserve mowed grass as the pilot-tuned restitution/friction/snag/tumble-resistance baseline; derive conservative dry-grass, exposed-rock, and sand response from that baseline. Because terrain theme already travels in track packages, replay environment identity, and multiplayer configuration hashes, do not add a second unsynchronized surface-physics setting.

**2026-07-13 post-MVP correction:** Private-room membership survives short transport interruptions. The relay reserves a disconnected pilot's stable identity and grid order for 30 seconds and only an unguessable reconnect token may reclaim it. Rejoining never erases a live-heat DNF. A host disconnect aborts the heat immediately; host migration is only authority for a fresh lobby start.

**2026-07-13 post-MVP correction:** Multiplayer snapshot validity includes physical plausibility, not only finite JSON. Bound linear speed and body rate above every modeled aircraft but below impossible values; while consecutive snapshots are armed and uncrashed, reject non-monotonic client time and displacement beyond a jitter allowance plus the physical envelope using server/client elapsed time. Preserve the prior accepted pose across reconnect so socket churn cannot reset this check. Standing-start host timing must verify each roster member against its exact authored grid slot during the final two seconds before GO, and treat crash/off-grid/false-start/disarm/disconnect as DNF. These are race-integrity filters only and must never steer local Betaflight or physics.

**2026-07-13 post-MVP correction:** Standing-start grid verification must close the packet boundary around GO. Require at least one exact-grid packet with synchronized timestamp in the final 500 ms that the relay itself received no later than GO; a backdated late packet cannot establish presence. Feed verified final pre-GO poses into the same swept-aperture tracker used for racing, then interpolate a start-line crossing bracketed by the first post-GO packet. A negative interpolated holeshot reaction is a false-start DNF even when the later packet arrived after GO. Do not apply this standing-grid rule to Practice or Qualifying flying starts.

**2026-07-13 post-MVP correction:** Shared competitive records are a terminal output of relay timing authority, never a client submission. Key records by the complete verified configuration hash so track package/route, aircraft, terrain, damage, wind, video rules, mode, and laps cannot mix. Store only finished non-DNF results, retain one best result per normalized display alias and exact setup, bound global storage and query results, validate persisted rows on load, and use atomic replacement. Until accounts exist, label names as display aliases rather than authenticated identities. A leaderboard persistence/API failure must not corrupt or delay room lifecycle.

**2026-07-13 post-MVP correction:** Head-to-head standings are relay-derived, not host-published. Before room creation/rule acceptance, the relay must verify the configuration hash, track hash/identity/terrain, decompress and fully parse the bounded portable package, conform the exact course to terrain, and construct the shared deterministic race definition. On start it owns one `RaceTracker` per roster pilot and feeds only accepted physically plausible snapshots. Publish progress at at most 10 Hz but send new finish/DNF transitions immediately. Reject all client standings publication. Keep Betaflight, physics, damage, and input local; relay authority is checkpoint/timing truth, not aircraft simulation.

**2026-07-13 post-MVP correction:** Multiplayer rooms distinguish grid pilots from spectators. Spectators do not consume authored grid capacity, participate in readiness, publish poses, or enter authoritative standings. They may receive bounded presentation snapshots and select a connected pilot's FPV feed. Limit spectator count independently at the relay boundary.

**2026-07-13 post-MVP correction:** Authoritative multiplayer standings must remain visible during the heat and survive reconnect/late spectating as the room's latest bounded snapshot. Race/Time Trial show ordered progress, finish totals, gaps, and DNF; Practice shows best lap; Qualifying ranks consecutive-three then best lap. Do not admit a new grid pilot, mutate rules, or schedule a second start while a heat is active. These constraints apply only to room/race state and never enter local Betaflight or physics.

**2026-07-13 post-MVP correction:** A non-host grid pilot who explicitly leaves or whose reconnect grace expires after grid lock remains a retired room member until final results so the relay can publish a named DNF with the exact original roster. Retired pilots are disconnected, cannot resume or inherit host, do not consume grid capacity or block readiness, and are excluded from the next authority roster. Remove them atomically when the next ready grid starts or rules change. Host departure still aborts the heat.

**2026-07-13 post-MVP correction:** The room host is race director for recovery, not timing authority. A host-only heat abort must atomically end room race state, discard partial standings and retired rows, clear relay tracker/publication timing state, disable every local race session through the existing abort event, preserve connected membership, and reset every guest to not-ready. A restart requires the normal fresh readiness and synchronized-start checks. Guests and idle rooms cannot issue an abort.

**2026-07-13 post-MVP correction:** Race-director removal is host-only and targets one non-host stable room identity. Before a heat, remove the membership and immediately release its pilot/spectator capacity. During a live heat, removing an unfinished grid pilot must invalidate its socket and reconnect token, retain its named roster row, and let relay authority derive DNF while every other tracker continues. A completed finish/DNF is immutable: retain the named result until the next grid even if that member is removed. Removed clients receive an explicit terminal room event and their existing socket must have no residual room authority. Never let removal abort the heat or delete another pilot's result.

**2026-07-13 post-MVP correction:** Private rooms include ephemeral plain-text chat for pilots and spectators. The relay owns sender identity, strips controls and bidirectional overrides, caps message length, permits at most five messages per ten seconds per stable member, and retains only the newest 50 messages for reconnect/late join. Render chat with text nodes only. Keyboard flight controls must ignore editable UI focus so Enter in chat cannot arm. Chat remains outside Betaflight, physics, replay, race authority, and persistent track data.

**2026-07-13 post-MVP correction:** “Drag-and-drop track editor” means an asset can be dragged from the palette onto the rendered terrain, not only selected and placed with a second click. The drag hover must raycast the exact shared heightfield, apply configured X/Z snapping, and preview the asset from its serialized collider primitives. Drop and click placement share one constructor and one undo transaction; authored Y remains local ground clearance. Keep click placement as the touch/keyboard fallback.

**2026-07-13 post-MVP correction:** Shift multi-selection is a real group transform, not merely a selection highlight. Attach selected object roots to a shared 3D centroid pivot for translate/rotate/uniform-scale preview, then commit all world transforms as one history transaction. Convert world Y back to clearance above each object's new local terrain height, preserve IDs/quaternions, and regenerate every collider from the new size. Apply snapping to the pivot; independently snapping children after rotation breaks rigid spacing.

**2026-07-13 post-MVP correction:** Optimized flight assets must render every serialized collider primitive, including future compound additions. Decorative geometry that reads as solid may not project beyond its supporting collider silhouette; face decals may sit on the surface. Explicitly soft/non-solid fabric and painted ground markings remain pass-through. Keep the merged static/flag batches and prove every catalog primitive with a transformed Rapier surface-overlap regression.

**2026-07-13 post-MVP correction:** Compound editor prefabs must retain a validated factory identity so uniform resizing regenerates their original topology instead of reducing them to a generic base type. Multi-opening practice frames, tunnels, chicanes, and split-S structures are collision obstacles—not single timed gates. Procedurally author project-owned low-poly geometry from shared primitives; do not import old third-party/simulator asset libraries whose per-file rights cannot be proved.

**2026-07-13 post-MVP correction:** FPV rendering defaults to 150% supersampling rather than native resolution. Expose 50–200% sharpness and the resulting internal dimensions, but bound effective DPR to 2.5 and the scene/lens/MSAA target to 3840×2160 pixels. Migrate older lower-resolution values once while preserving lens/FOV/tilt; a 4K viewport stays native instead of allocating beyond 4K.

**2026-07-13 post-MVP correction:** Automatic render quality may reduce only internal resolution, never physics, Betaflight, input, or presentation timing. Treat pilot-selected sharpness as a ceiling. Require a sustained sub-55-fps interval before 10-point reductions and substantially longer healthy operation before 5-point recovery; ignore hidden-tab/clamped-timer samples. Expose effective/requested scale and allow a fixed-resolution opt-out. Preserve the 4K/DPR bounds and single scene/lens render path.

**2026-07-13 post-MVP correction:** Best-lap ghosts double as a bounded pilot-analysis replay. New 40 Hz samples include normalized roll/pitch/throttle/yaw while retaining legacy pose-only compatibility. Permit FPV playback only while disarmed and outside multiplayer, with scrub, pause, ¼×/½×/1× speed, elapsed time, and stick visualization. Playback is presentation-only: never inject its pose or controls into Betaflight, physics, collision, timing, or multiplayer.

**2026-07-13 post-MVP correction:** Structured pilot drills consume the existing deterministic race-event stream rather than adding another detector or modifying flight. Gate crossings may report signed center error normalized to the exact transformed aperture. Gate Precision scores 20 ordered non-start gates; Lap Consistency scores five Practice laps from relative fastest-to-slowest spread. Persist only the best bounded score per exact environment/aircraft/drill, show live objective/progress/feedback, and force open Practice timing so a lap target cannot outlive a shorter race session.

**2026-07-13 post-MVP correction:** Replay persistence retains the fastest compatible lap plus the five newest attempts for each exact track/environment/aircraft. Also cap the complete library at 16 runs and 24,000 samples, prioritizing per-environment fastest laps before recent attempts. The racing ghost always resolves fastest independently of the replay selector. Permit strict bounded JSON import/export and two-step deletion of one run; malformed, oversized, or incompatible data may not enter playback.

**2026-07-13 post-MVP correction:** Replay line analysis compares a selected attempt to the fastest compatible lap spatially, not only by normalized playback time. Match against a bounded forward-progress window so crossovers do not jump to the wrong branch. Show both top-down paths, synchronized markers, attempt-minus-PB time delta, and physical line offset during playback/scrub. Keep it presentation-only and pre-render static paths; do not add a scene draw or let comparison data enter flight.

**2026-07-13 post-MVP correction:** A session-local practice reset may capture the current disarmed NED location and yaw, then normal reset returns level at the correct terrain-relative clearance with repaired state. Refuse capture while armed, race timing is active, or multiplayer is joined. Authored race grids always override practice resets, and course/terrain changes invalidate them; never serialize a private practice point into a shared track or room.

**2026-07-13 post-MVP correction:** Track sharing includes an optional community catalog in addition to serverless compressed links and automatic room transfer. Publish immutable content-addressed copies of fully parsed current-version packages; deduplicate authored name/course/race/terrain content independently of local IDs/timestamps. List/search returns bounded metadata only, and a selected full package must pass the same parser again client-side before entering the editor. Bound the catalog, request body, results, author/query fields, and public submission rate. Anonymous publication must be visibly labeled as unmoderated; do not imply accounts, ownership, editing, or deletion authority that does not exist.

**2026-07-13 post-MVP correction:** Portable v5 tracks may carry one bounded 129×129 unsigned grayscale heightmap. Import images are center-cropped and resampled once; black is zero elevation and white is 30 m at 100% relief. The validated compact samples—not the source image—are authoritative for editor placement, rendering, physics, collision, RF occlusion, timing, replay/environment identity, and multiplayer. Never include the sample payload in community list/search metadata; fetch it only with the selected full track. Keep flat racing as the default and do not add per-tick image decoding or another terrain draw.

**2026-07-13 post-MVP correction:** Community discovery may expose a deterministic estimated difficulty only when a package has a valid authored race route. Derive D1–D5 on the server from validated checkpoint count, opening size, route corner/leg geometry, vertical span, special gates, and bounded terrain relief; never accept difficulty from an anonymous publisher. Unrouted packages are Unrated. Keep the continuous score bounded, summary-only, and filterable without returning geometry or heightmap samples. Older compatible catalog summaries degrade to Unrated in the browser rather than disappearing.

## Input

Gamepad API on main thread, rAF-cadence polling, axes mapped AETR with a mapping/calibration UI (min/center/max per axis, invert). Write normalized [-1,1]·1000+1500 style RC channels into SAB; FC worker converts to SITL RC input (SITL RC via fdm-adjacent RC packet or MSP RX — research the cleanest path; SITL supports RC via UDP 9004 in stock form, replace with the same in-memory mechanism).

Keyboard fallback (arrows/WASD at fixed rates) so the sim is testable without hardware.

## Agent tuning bridge (required for MVP)

The owner tunes by flying while a Claude Code agent adjusts parameters. He will not fiddle with sliders. The sim must therefore expose a live tuning interface driveable from the filesystem:

- **Params in:** all physics/feel tunables live in `tuning/params.json` (single source of truth; the debug panel reads/writes the same object). The dev server watches this file and pushes changes to the running sim over the Vite WS (or a small SSE endpoint). Changes apply live, mid-flight, without reload or re-arm. On apply, show a brief on-screen toast listing which params changed and to what, so the pilot knows the knob turned.
- **Telemetry out:** the sim continuously writes flight telemetry the agent can read: on disarm/crash/reset (and on a 10 s rolling basis while armed), POST a session summary to the dev server, which persists it as `tuning/telemetry/session-<n>.json`. Contents: timestamped param snapshot, hover throttle observed, peak/min V_batt, RPM step-response τ estimate from the last punch-out, max speed, descent events with V_d/v_h and gyro disturbance RMS, gyro FFT peak table (pre/post filter), crash events. Also expose "export blackbox" to `tuning/telemetry/` on demand.
- **Protocol file:** `tuning/README.md` documents every param (name, units, effect on feel, sane range) so the agent maps pilot language ("punch-out feels mushy", "too floaty in dives", "propwash too violent") to specific knobs. Write this doc as the params are implemented, not after.
- The dev server piece is a tiny Vite plugin or sidecar (chokidar watch + WS broadcast + POST handler writing JSON). Keep it under ~100 lines; no database, no UI.

This closes the loop: pilot flies and talks → agent reads telemetry, edits params.json → sim applies live → pilot reports → repeat. The manual debug panel stays (same param object) but is secondary.

## Licensing

Betaflight fork (WASM module + patches) is GPLv3: publish that repo with source. Keep physics/render/UI in a separate repo/work communicating across the SAB/function boundary. Include license files and a source-offer link in the app footer.

## Known-good fallbacks (pre-authorized, use without asking)

- Can't hit 8 kHz gyro loop in WASM → 4 kHz, then 2 kHz. Note it.
- Lockstep patch fights the scheduler → adopt SimITL's direct-call architecture wholesale.
- Synthetic eRPM injection too invasive → ship MVP with dynamic notch only, RPM filter documented as inactive, leave the patch as a TODO with findings.
- OffscreenCanvas unavailable → main-thread rendering.
- crossOriginIsolated false in dev server → fix headers first (coi-serviceworker acceptable for static hosting).
