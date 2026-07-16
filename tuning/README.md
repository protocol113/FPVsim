# Tuning bridge — how to tune the sim by feel

**Workflow:** fly → describe the feel in plain language → the tuning agent edits
`tuning/params.json` → the running sim applies it live (toast shows what
changed, no reload, no re-arm) → fly again. Telemetry lands in
`tuning/telemetry/session-<n>.json` on every disarm (flight stats + the exact
params in force), so the agent can verify effects objectively.

## Blind adaptive experiment mode

Open **FLY → PHYSICS LAB** for rapid A/B discovery without editing
`params.json` between flights. Five bounded families are available:

- Momentum & corner bite
- Motor response & punch
- Rotational weight & arrest
- Battery sag & recovery
- Propwash onset & character

Each family begins with one-factor symmetric brackets so early results remain
identifiable. After every factor has been bracketed once, the engine uses
simultaneous random ± directions (an episodic SPSA/extremum-seeking pattern) so
one A/B comparison informs the whole small family. Strong/slight preferences
move the center by different learning rates; SAME shrinks the bracket toward
the pilot's just-noticeable difference; NEITHER records rejection without
pretending either candidate is an improvement. Every sixth round silently
repeats an earlier bracket with new A/B assignment and records consistency.

Use **Evidence** protocol for decisions that should update confidence: it
counterbalances which anonymous label is flown first, runs one concealed A/A
calibration comparison per five-family campaign, pauses metric collection for
1.5 seconds after each switch, and pairs proving-ground sectors by maneuver.
Use **Feel** protocol for rapid hypothesis generation where unmatched course
position and switch transients are acceptable.

Candidate values and knob identities are sealed in the flying UI. Space or the
calibrated radio control switches A/B in place without disarming or resetting.
M switches among prewarmed native Betaflight/aircraft profiles while preserving
the shared position, attitude, linear/angular velocity, and battery charge.
Standalone **“switch physics”** and **“next drone”** flight utterances invoke the
same actions after local MacWhisper transcription; longer utterances remain
ordinary tagged notes. Disarm telemetry is attached to the
active anonymous candidate. Journals under `tuning/experiments/` contain the
baseline, every sealed pair, raw transcript, AI interpretation, explicit pilot
decision, telemetry, adaptive center and hidden-repeat consistency result.

After the five families and combined validation, the authenticated GPT-5.6 Sol
strategist runs the versioned **Reality Convergence** prompt. It may either
approve the next bounded five-family round or stop it with one blocking evidence
request. Each saved strategy separates:

- the provisional flight plan;
- the smallest pilot/data/instrumentation request that changes a decision;
- testable engine-development recommendations for the primary development model;
- bounded prior-art research questions for optional Luna retrieval; and
- a carried-forward hypothesis ledger with calibrated evidence status.

`collect-evidence-first` strategies do not start a provisional mutation round.
The idle Physics Lab panel can launch the exact requested capture, save its
telemetry and note, and re-run the strategist against that additional evidence.
The worker's instrumentation path waits until the aircraft is armed, excludes
the first 1.5 seconds, and records a bounded 1 kHz synchronized trace for up to
10 seconds. Its channel manifest covers gyro input and Betaflight pre/post
filter output, analytic vibration, motor command/RPM, phase current/clamping,
and propwash torque/thrust. The trace is losslessly Float32/base64 packed, and
its `unavailableChannels` field discloses requested signals the current WASM
bridge cannot provide (axis PID terms today).
Old journals remain runnable: strategies without a mode retain their original
next-round behavior. Strategy files record the source round, generation time,
requested model, Codex version, prompt/schema hashes, platform, and
`promptVersion` so prompt changes can
be replayed against saved rounds and evaluated instead of judged by wording.

**VOICE NOTE** records a short browser audio clip. The dev server invokes the
local MacWhisper `mw transcribe` command; no cloud transcription is used. The
transcript is then classified/extracted by Apple's on-device Foundation Model
on macOS 26. The model never sees the sealed parameter values. Hands-free mode
stages a sufficiently confident explicit verdict for three seconds, with Esc
cancel and one-step journal-backed undo; low-confidence or one-candidate notes
cannot advance. **Finish & restore baseline** reapplies the exact session baseline
before resetting the aircraft.

`params.json` is a **partial override** of the built-in defaults in
`sim/src/physics/params.ts`. Only put keys you want to change. Invalid JSON is
ignored (dev server logs a warning, sim keeps last good values).

The config panel selects a complete aircraft loadout: Justin's tuned 310 g
5-inch, MultiGP Pro Spec 7-inch, AER Aero Elite 11-inch, or the provisional
VelociDrone OZR-5X comparison model. `params.json` is a
partial live override applied on top of whichever aircraft is selected. Keep it
empty except for the knobs under active testing; component values and loadouts
live in `sim/src/physics/aircraft-components.ts`, while
`sim/src/physics/aircraft.ts` exposes resolved profiles. Switching aircraft
cannot inherit the previous model's mass, inertia, motor, prop, battery, or drag.

For durable model changes, edit the owning component instead of
`tuning/params.json`. Use the loadout's `calibration` only for cross-component
effects or values not yet supported by measured component data, and keep its
`calibrationEvidence` honest. Live tuning remains intentionally last so a pilot
can A/B one knob without rewriting the component library.

Justin's 5-inch profile preserves the current tuned values: xy rotor drag 0.72
1/s, prop-drag cap 3.5x hover RPM, propwash onset 0.9 V_d/v_h, and light rate
damping. The 7-inch and 11-inch profiles are explicitly labeled engineering
baselines until measured build inertia and thrust-stand data are available.
The AER profile keeps its published official FC tune fixed as the reference;
its provisional aerodynamic `rateDamping` is intentionally light so the
physics model does not duplicate Betaflight's D-term damping.
Its component-derived body inertia carries a 1.55 pilot-feel scale for the
unpublished outboard distribution of LEDs, bumpers, wiring, hardware, and pack
mounting. This makes turn entry and arrest less unnaturally snappy without
altering the official FC tune or translational drag.
Its lateral RPM-scaled drag is 0.28 1/s, intentionally below the earlier 0.42
fit so race-speed vectors and pre-turn arcs decay more slowly. Top speed is
held separately by one-sided prop unloading rather than adding braking drag.
Its inertia is component-derived from the measured 1.94 kg AUW, published
129 g motors and 17 g props, two central 254 g packs, distributed arms, and
the exact remaining central mass—not a uniformly scaled generic quad tensor.
Every aircraft runs motor, thrust, gyro coupling, and rigid-body physics at
8 kHz: exactly one physics integration per Betaflight gyro/PID tick. Rate
mismatches are rejected instead of falling back to sample holds or prediction.

Betaflight-side tuning (PIDs, rates, filters) is separate: paste CLI commands
in the debug panel (backtick key) — same syntax as a real FC, `save` persists.

## Param dictionary — feel language → knob

### "Punch-out feels mushy / too violent" — motor response
| Param | Default | Units | Effect |
|---|---|---|---|
| `rotorInertia` | 3.4e-6 | kg·m² | Higher = slower spool both ways and more control-loop phase lag. AER uses a component-derived 1.1e-4; 1.8e-4 caused a reproducible full-throttle snap oscillation with its official tune. |
| `maxPhaseCurrent` | 60 | A | Caps accel/brake torque. Lower = weaker punch, gentler throttle. |
| `motorKvRpmPerVolt` | 1900 | rpm/V | Higher = more top-end RPM, more violent everything. |
| `motorRpmLimit` | 0 | rpm | Betaflight average-RPM target stored with the aircraft profile. It configures the real FC limiter; physics does not clamp individual motors. Pro Spec uses 13,000 and AER uses 10,400. |
| `motorResistance` | 0.05 | Ω | Higher = more heat-soak feel, softer under load. |

### "Feels heavy / floaty" — mass & thrust
| Param | Default | Units | Effect |
|---|---|---|---|
| `mass` | 0.772 | kg | Directly: heavier = more momentum, slower direction changes. |
| `cT` | 8.9e-7 | N/(rad/s)² | Prop thrust constant. Higher = hover at lower throttle, more total grunt. Hover throttle currently ≈ 31%. |
| `cV` | 1.5e-5 | N/(rad/s)/(m/s) | One-sided prop unloading: higher = thrust falls faster under forward/climb axial inflow. Descent inflow never adds thrust; VRS/propwash handles that regime. AER uses this to set top speed without fake disk braking. |
| `inertia` | [0.0025, 0.0021, 0.0043] | kg·m² | Body inertia [roll, pitch, yaw]. Higher = lazier rotations for the same rates (FC compensates; shows up as PID strain/overshoot). |
| `groundHalfExtents` | [0.083,0.083,0.025] | m | Oriented airframe/bumper contact footprint. Determines CG height at rest and when an arm hits first. |
| `collisionCenterOffsetBody` | [0,0,0] | m | Collision-hull center from CG in body NED. Negative z means an underslung pack lowered the CG, making upright rest lower-energy without adding a self-righting force. Aircraft-profile owned. |
| `cameraOffsetBody` | [0.03,0,-0.015] | m | FPV camera mount from CG in body NED [forward,right,down]. Negative z raises the camera. Profile-owned from aircraft geometry. |

### "Too floaty in dives / glides forever" — drag
| Param | Default | Units | Effect |
|---|---|---|---|
| `rotorDragCoeff` | [0.3, 0.3, 0.08] | 1/s | Prop-induced linear drag [x fwd, y right, z through rotor disk]. THE translational-feel knob: higher xy = quad "bites" and stops sooner, lower = icy/slippery. The z term controls powered, steep-pitch top speed without changing motors-off terminal dive. Scales with prop speed (vanishes motors-off). |
| `bodyDragCdA` | [0.015, 0.015, 0.0061] | m² | Quadratic frame drag per body axis. z entry sets motors-off terminal speed (~160 km/h). x/y matter at speed: higher = lower top speed, harder wind-braking. |
| `poweredDiskDragCdA` | 0 | m² | Retired powered axial-drag approximation. Keep zero for every model: large values can falsely arrest downward momentum while pitched forward. Top speed is fitted with one-sided prop unloading instead. |

### "Battery feels wrong" — sag & endurance
The CONFIG panel also has three pack behaviors. **Realistic** uses the full
model below and depletes. **Infinite · no sag** holds 4.20 V/cell regardless
of current and never loses charge. **Infinite · lap-two feel** holds its SoC
at a recovered ~4.05 V/cell while keeping the two polarization branches live:
short throttle hits stay healthy, sustained maximum load can cross Betaflight's
low-voltage warning, and backing off lets the voltage rebound. These modes do
not bypass Betaflight—each still feeds real virtual VBAT/IBAT into the FC—and
the selected mode is part of ghost and multiplayer configuration identity.

2-RC LiPo model: sag = instant ohmic part (per amp, right now) + two
polarization parts that BUILD under sustained amp load and relax after.
Feel-language: "pack feels tired / sags on every punch" → raise `cellR0`.
"Sag builds too fast on long straights" → raise `batteryTau2S` (slower build)
or lower `cellR2` (less total droop). "Voltage cliff at the end too
soft/harsh" → `lowSocRScale` / `lowSocKnee`.

| Param | Default | Units | Effect |
|---|---|---|---|
| `cellR0` | 0.002 | Ω/cell | Instant sag per amp. Fresh 120C race cell ≈ 0.002; tired pack 0.004+. |
| `packWiringR` | 0.008 | Ω | Fixed wiring/connector/ESC path (doesn't age with the pack). |
| `cellR1` + `batteryTau1S` | 0.0011 / 1.5 | Ω/cell / s | Charge-transfer polarization: sag that appears over ~1–2 s of load. |
| `cellR2` + `batteryTau2S` | 0.0024 / 22 | Ω/cell / s | Diffusion polarization: the slow droop through a long full-throttle pull, and the slow partial recovery after. |
| `lowSocRScale` / `lowSocKnee` | 2.5 / 0.25 | – | Resistance climb as the pack empties (end-of-pack sag cliff). |
| `batteryCapacityAh` | 1.4 | Ah | Endurance (also sets how fast sustained amps eat SoC). |
| `batteryCells` | 6 | – | Pack voltage (with Kv sets the whole power envelope). |

OCV vs charge is a fixed real-LiPo curve (flat ≈3.79 V/cell mid-pack, cliff
below ~15%), anchored by `cellVoltageFull`/`cellVoltageEmpty` (4.20/3.30).

### "Ground behavior" 
| Param | Default | Units | Effect |
|---|---|---|---|
| `groundEffectMaxRatio` | 1.25 | – | Thrust bonus ceiling near ground. Higher = more cushion/wobble on low hovers. `groundEffectEnabled` to kill it. |
| `restitution` | 0.3 | – | Crash bounciness. |
| `friction` | 0.6 | – | Coulomb coefficient for the paper-equivalent contact impulse (`|jt| ≤ μjn`). The tangent solve includes contact-point angular velocity and directional effective mass, so grab and tumble are one momentum reset rather than separate effects. |
| `propStrikeImpulse` | 0.5 | N·s | Impact impulse that counts as a crash (kills motors until R). Higher = more forgiving landings. |
| `propStrikeMinSpeed` | 1.0 | m/s | Minimum inward normal speed before an impact can permanently kill motors. Prevents low-height settling/contact-solver impulses from being mistaken for destructive strikes. |
| `groundArmCatchScale` | 1.0 | – | How strongly a fast shallow ground hit couples the leading arm's impulse into a tumble. Higher = more nose-over rotation and a harder Betaflight recovery; zero returns to center-of-mass sliding. Normal-impact crash threshold remains separate. |
| `groundArmCatchGrip` | 0.6 | – | Localized tangential snag at the leading arm/prop. It matches the strong bulk impact grab so one momentum change drives translation loss, tumble angular momentum, and temporary prop RPM loss together. |
| `groundCatchSpacing` | 0.45 | m | Grounded travel before deterministic roughness snags the leading arm/prop again. Lower = more frequent end-over-end/cartwheel events. |
| `groundCatchCooldown` | 0.12 | s | Minimum time between roughness snags. Prevents an 8 kHz contact manifold from replaying the tumble impulse continuously. |
| `groundAngularDecel` | 20 | rad/s² | Rolling/revolving resistance while physically touching the ground. Higher makes disarmed tumbles settle sooner; implemented as angular deceleration, not multiplicative per-tick damping. |

The panel's debug-only impact playback buttons launch repeatable 12 m/s forward,
lateral, or diagonal ground strikes. They are intended for visual comparison of
end-over-end, cartwheel, and mixed-axis behavior across aircraft profiles.
The adjacent prop-damage buttons inject an upward bend, downward arm-striking
bend, full bind, crumpled prop, or missing blade into motor 1 so each persistent failure mode can be evaluated
without waiting for the correct blade phase during a real impact.
`random flyable damage` replaces all current prop damage with a new seeded mix
of moderate bends and occasional partial crumpling across four motors. It never
snaps a blade, reaches arm-strike/bind severity, or kills a motor; each numbered
pattern is reproducible for feel comparisons.
| `courseArmCatchScale` | 1.0 | – | How strongly an off-center gate/flag clip becomes roll, pitch, or yaw spin using Rapier's actual hull contact point. Higher = more violent single-arm spins. Hard-impact motor kill remains governed separately by `propStrikeImpulse`. |
| `recoverablePropStrikeScale` | 0.7 | per (m/s) | Temporary RPM loss on the prop nearest a recoverable arm/prop impact. Higher makes armed recovery less perfect and more asymmetric; the motor spins back up through its real torque/inertia model. This does not permanently kill the motor. |
| `propBladeCount` | 3 | – | Actual blade count used for impact exposure, thrust ripple, and arm-strike cadence. AER bi-blades use 2; both tri-blade racers use 3. |
| `propBendThreshold` | 1.5 | m/s equivalent | Contact severity before an exposed blade permanently bends. Blade azimuth makes damage phase-dependent and deterministic rather than a random dice roll. |
| `propBendGain` | 0.11 | bend/(m/s) | Permanent deformation accumulated above the threshold. Signed bend is positive upward and negative down toward the arm; reset represents replacing props. |
| `propThrustLossMax` | 0.45 | – | Maximum local thrust loss at full bend. Bent props also create blade-pass thrust ripple. |
| `propArmStrikeBend` / `propBindBend` | 0.42 / 0.88 | bend | Downward bend where periodic arm strikes begin / where the motor becomes mechanically bound. |
| `propDamageVibrationGain` | 12 | – | Extra gyro vibration at full bend, before the real Betaflight filters: dominant RPM 1/rev imbalance, smaller blade-pass content, and harmonic-rich blade/arm contact pulses for downward bends. All components track each motor's analytic phase at 8 kHz. |
| `propCrumpleThreshold` | 4.5 | m/s equivalent | Oblique exposed-blade impact severity where a blade folds/crumples. Crumpling reduces thrust and spreads gyro energy across multiple RPM harmonics. |
| `propBladeBreakThreshold` | 7.5 | m/s equivalent | Near-direct exposed-blade impact severity that snaps a blade. Each missing blade removes its share of disk thrust and creates severe 1/rev imbalance. |
| `propBrittleness` | 0 | – | Material failure blend: 0 keeps flexible bend/crumple behavior; 1 fractures exposed blade area before appreciable bending. The AER carbon-filled APC-E profile uses 1. |
| `propChunkLossGain` | 0.12 | blade fraction/(m/s) | Brittle fracture growth above the break threshold. Lost area is a continuous fraction of one blade, reducing local thrust and creating RPM² imbalance without pretending the whole blade vanished. |
| `propImbalanceForceScale` | 0.012 | – | Fraction of theoretical rotor mass-imbalance force transmitted through blade flex, bearings, and frame compliance into the rigid body. Higher makes damaged props visibly shake the camera/body; force follows actual rotor phase and RPM², so filters cannot remove the physical motion. |
| `armDelaminationThreshold` | 4.0 | m/s equivalent | Arm impact severity where carbon laminate starts becoming locally compliant. Delamination is persistent until reset/repair. |
| `armDelaminationGain` | 0.09 | damage/(m/s) | How quickly a hard arm impact accumulates delamination. A loose arm lowers its structural mode from about 380 toward 190 Hz and increases resonance when motor RPM crosses it. |
| `lensCrackThreshold` | 5.5 | m/s equivalent | Forward/nose impact severity before the FPV lens can crack or shift focus. Side/rear impacts cannot damage the optics. Probability remains very low just above threshold and rises quadratically with impact excess. |
| `lensCrackChance` | 0.10 | – | Maximum probability of a persistent lens crack even on the hardest eligible strike. The roll is deterministic for repeatable replays. |
| `cameraDefocusChance` | 0.01 | – | Maximum probability that a hard eligible strike shifts the threaded lens focus. Defocus remains deliberately exceptional. |
| `cameraDamageCooldown` | 0.25 | s | Collapses the several collider/arm callbacks produced by one crash into one optical-damage roll. Prevents a single impact from multiplying its nominal probability. |

Camera shake is not an arbitrary screen effect. The rigid-body imbalance and
correlated gyro-rate disturbance reach real Betaflight first; a separate small
RPM/phase-locked angle represents camera plate, arm, and mount flex relative to
the rigid body. Fixed light/moderate/severe debug patterns measure approximately
0.065°/0.269°/0.950° camera RMS and 2.4°/s/3.9°/s/6.1°/s actual body-rate RMS at
the automated hover point. Delamination also removes 8–28% cyclic local thrust
and wobbles its thrust vector, preventing severe visual shake from retaining
healthy tracking authority.

Damage excitation follows each affected motor independently, not collective
throttle: gyro vibration and rigid imbalance scale approximately with that
rotor's RPM², relative camera/arm flex scales with its RPM and resonance Q, and
the arm-mode gain rises/falls as that rotor crosses the delaminated arm's local
190–380 Hz mode. In the fixed severe closed-loop gate, reducing the damaged
motor from 25.0k to 6.7k RPM reduced camera RMS 0.605°→0.155° and actual body-rate
error 2.54°/s→0.69°/s. Backing out is therefore a real recovery strategy.

The AER has construction-specific crash behavior. Its tubular arms use a
10 m/s delamination threshold and only 0.012 damage/(m/s), making local arm
compliance far less likely than on a plate-arm racer. Its stiff carbon-filled
APC-E bi-blades use brittle fracture at 4.6 m/s exposed-blade severity, almost
no bend gain, and no plausible crumple path. A qualifying hit removes roughly
22–95% of one blade's area in chunks; repeated hits can finish that blade.
That lost area feeds thrust, 1/rev imbalance, gyro noise, rigid motion, and
camera flex using the damaged motor's actual RPM.

Short grass is visual only. Shared deterministic tall patches are 0.30–0.42 m
high and can wrap individual props below the canopy. A snagged motor remains at
zero RPM under normal drive. Press `T` while disarmed to enable Betaflight FLIP
OVER AFTER CRASH on AUX2, arm, and hold the appropriate roll/pitch stick for at
least 120 ms to reverse and clear that prop; press `T` again before normal arm.
Crash-flip drive is physically reversed and limited to 20% electrical command,
so partial stick produces a controllable roll instead of full-flight authority.

### "Propwash too violent / too tame" — VRS disturbance
| Param | Default | Units | Effect |
|---|---|---|---|
| `propwashOnset` | 0.7 | – | Descent ratio V_d/v_h where shake begins. Lower = propwash appears in gentler descents. |
| `propwashGain` | 0.15 | – | Max disturbance as a fraction of hover thrust. THE violence knob. |
| `propwashBandLowHz` / `propwashBandHighHz` | 5 / 30 | Hz | Character of the shake: narrow low band = slow wallow, wider/higher = angrier buzz. |

### "Feels too clean / too noisy" — gyro vibration (feeds the real filters)
| Param | Default | Units | Effect |
|---|---|---|---|
| `vibAmp1DegS` | 5 | deg/s | Motor 1st-harmonic vibration at full-send RPM. What the dyn notch + RPM filter chew on. |
| `vibHarm2Scale` / `vibHarm3Scale` | 0.5 / 0.25 | – | Relative 2nd/3rd harmonic content. |
| `vibNoiseDegS` | 0.3 | deg/s | White noise floor RMS. |

Aircraft profiles may narrow this spectrum: the AER APC-E bi-blade profile
sets `vibHarm3Scale` to zero and retains only two RPM-tracked harmonics.

### "Forward flight pitch behavior"
| Param | Default | Units | Effect |
|---|---|---|---|
| `aeroMomentCoeff` | [0, 0.002, 0] | N·m/(m/s) | Lumped velocity-dependent moments [roll←sideslip, pitch←fwd speed, yaw←sideslip]. `[1]` positive = nose-up with speed (the classic forward-flight pitch-up); 0.002 ≈ 13% of hover authority at 30 m/s. |
| `rateDamping` | [0,0,0] | N·m/(rad/s) | Raw aerodynamic damping on body rates. Small values calm oscillation without touching PIDs. |

### Loop rates (don't touch casually)
| Param | Default | Effect |
|---|---|---|
| `physicsRateHz` | 8000 | Body integration rate; must exactly match `sitlRateHz`. |
| `sitlRateHz` | 8000 | Betaflight gyro/PID virtual rate; must exactly match `physicsRateHz`. |
| `rcFrameIntervalUs` | 4000 | Virtual radio frame interval (250 Hz, ELRS-class). rc_smoothing derives its cutoffs from this — lower rate = mushier sticks. Must stay strictly periodic. |

## Telemetry session contents

Each `session-<n>.json`: timestamp, flight duration, full param snapshot,
`minVbat`, `maxSpeedMs`, `maxRpm`, `maxCurrentA`, `crashes`,
`hoverThrottlePct` (mean throttle while altitude-stable — compare to the
28–35% target band).

## Live Betaflight Blackbox evidence

While the development server is running, every armed flight automatically
streams the active native Betaflight controller's newly appended log bytes to
`tuning/telemetry/blackbox/blackbox-<session>.BF`. The matching `.jsonl` file
contains 250 ms envelopes for decoded gyro, PID, RC, motor, voltage, and
current fields, tagged with aircraft/controller and exact byte offsets. A
mid-flight aircraft switch begins a separately tagged stream. Disarming flushes
the final bytes; no panel action is required.

Static builds keep the complete log in Betaflight's browser MEMFS. Use
CONFIG → **Download latest .BF** when no local tuning bridge is available.

## Reference numbers (defaults)

Hover ≈ 30% throttle · punch-out spool τ ≈ 15 ms · full-stick roll = 670°/s
(ACTUAL rates 20/54/67) · motors-off terminal dive ≈ 160 km/h · fresh 6S
race pack: brief spool spikes dip a couple of volts for tens of ms, steady
full throttle sits ~2–2.5 V down, and a >5 s continuous pull droops
progressively further (diffusion + charge burn); sag deepens sharply below
~25% charge.
