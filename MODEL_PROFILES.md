# Aircraft model profiles

Status: implemented as typed component libraries plus immutable loadouts. The
three pre-existing models are compatibility-pinned; OZR-5X is a provisional
comparison test bed pending runtime measurements.

This document records the next aircraft options requested by the owner. The
published class rules below were supplied on 2026-07-12 and must be checked
against the current organizer rules immediately before implementation. A class
limit is not automatically a good simulated build value: maximum weight,
motor-stator volume, and battery capacity are legality envelopes, not a complete
aircraft definition.

## Product behavior

The `Aircraft` selector currently exposes four loadouts:

1. Justin 5-inch racer (current tuned model; default)
2. MultiGP Pro Spec 7-inch
3. AER Aero Elite 11-inch
4. VelociDrone OZR-5X comparison model

Changing aircraft must reset the quad to the launch point, apply one complete
physics profile atomically, and show a toast naming the selected model. A profile
must own every airframe-dependent value so no mass, inertia, prop, motor, battery,
drag, vibration, or propwash value leaks from the previously selected aircraft.
The same real Betaflight firmware remains in the loop. Aircraft-specific FC
configuration, including RPM limits, must be applied as a documented profile
diff without changing the EEPROM seed key.

Tune/filter settings are stored independently per aircraft in IndexedDB and
captured before every switch. Rates remain global and are never overwritten by
an aircraft preset. AER seeds from the official IO26 reference tune on first
selection. MultiGP ProSpec publishes an RPM-limiter requirement but no mandatory
PID/filter tune, so its first selection inherits the pilot's current tune and
then evolves as an independent saved profile.

Keep `tuning/params.json` as a final partial override over the selected model.
That preserves the existing live pilot-tuning workflow while making the base
aircraft explicit and repeatable. Telemetry must record the profile ID as well
as the resolved physics parameters.

## Component/loadout architecture

The runtime physics engine still receives one complete `PhysicsParams` object.
It does not know about menus or component catalogs. `component-model.ts`
resolves, in order: engine defaults → world → frame → motor → prop → ESC →
battery → loadout calibration → live tuning overrides. That boundary preserves
the working 8 kHz physics/SITL path while making model construction reusable.

Each component carries source evidence (`manufacturer`, `measured`, `derived`,
`velocidrone-extracted`, `engineering-baseline`, or `pilot-tuned`) separately
from its physical values. Optional component mass, size, intrinsic inertia, and
loadout placement data can derive AUW, CG, and principal inertia with the
parallel-axis theorem. Incomplete builds must use an explicit measured or
provisional loadout calibration; the resolver fails loudly if mass derivation
is requested while a selected component lacks mass.

Every resolved loadout has a deterministic fingerprint over its world/component
IDs, FC limit, and complete runtime physics values. Labels and documentation do
not perturb it. Ghost environment identity and multiplayer configuration hashes
include that fingerprint, so changed component physics cannot silently compare
or race as the old model.

## Profile 1 — Justin 5-inch racer

This is the current feel baseline, not a generic 5-inch preset.

| Item | Current value |
|---|---:|
| All-up mass | 0.310 kg |
| Propeller | 5-inch tri-blade model (0.0635 m radius) |
| Motor | 1900 KV |
| Battery | 6S 1400 mAh |
| Collision hull center from CG | `[0, 0, -0.016]` m (underslung pack; body NED) |
| Inertia | `[0.001004, 0.000843, 0.001726]` kg·m² |
| Lateral rotor drag | 0.72 /s |
| Prop-drag scale cap | 3.5× hover omega |
| Rate damping | `[0.00015, 0.00015, 0.0001]` N·m/(rad/s) |
| Propwash onset | 0.9 Vd/vh |

Preserve its flight profile exactly when introducing the selector; owner-directed
ground/contact geometry corrections remain explicit fingerprinted changes.

## Profile 2 — MultiGP Pro Spec 7-inch

### Supplied class constraints

| Item | Rule/target supplied by owner |
|---|---|
| Frame | MultiGP Pro SPEC Frame or 399 Practice Rig, original arms |
| Lighting | LEDs required |
| ESC | Bidirectional DShot and RPM limiting |
| Flight controller | Betaflight, KAACK firmware |
| Motor | Stator volume no greater than 2808 |
| Propeller | Event-specific; recommended 7×4×3 |
| Battery | 6S, 2200 mAh or less |
| Weight | 1200 g AUW |
| Intended use | Equal-performance professional LED racing |

### Engineering baseline to establish

Do not simply set every maximum. Build a representative legal stock model and
record the exact build chosen. Before coding, obtain or verify:

- representative ready-to-race AUW rather than assuming the 1200 g limit;
- motor-to-motor geometry and CG for inertia, preferably measured CAD or a
  bifilar-pendulum estimate;
- exact 2808 motor KV, winding resistance, rotor inertia, and pole count;
- the event prop selected for the reference profile (start with 7×4×3 only if
  no official prop is specified);
- KAACK RPM-limit value and relevant Betaflight diff;
- representative 6S pack capacity, resistance, and mass.

Fit `cT` and `cQ` from static-thrust data for the exact motor/prop combination;
do not radius-scale the 5-inch coefficients. Fit prop-on lateral drag and body
CdA independently. Expected feel is substantially more mass and rotational
inertia than the 5-inch, strong high-speed authority, slower direction changes,
and more energy carried through the course—not a uniformly slowed 5-inch.

## Profile 3 — AER Aero Elite 11-inch

### Supplied stock-build constraints

| Item | Rule/target supplied by owner |
|---|---|
| League intent | Identical stock build; no acceleration or top-speed advantage |
| Frame | Complete AER frame parts, bumpers, pod, and LEDs |
| Motor | Demon 3120, 700 KV |
| Propeller | APC-E 11×4.5 bi-blade |
| Battery | Two 6S packs in parallel; 1480 mAh recommended, 2200 mAh maximum |
| Firmware limit | AER Betaflight firmware, 10,400 RPM limit (the official OSD labels the spec “10400kv”) |
| Alternate legacy motor | 900 KV with 77% motor-output limit and 900 KV RPM-limiter setting |
| Lighting | Required along front/back or top/bottom of every arm |
| Weight | Event minimum TBD/on-site in supplied rules |

Owner-supplied ready-to-race AUW for the simulation baseline is **1.94 kg**.
This supersedes the initial 2.50 kg engineering estimate. The inertia tensor is
now derived from a component-level mass distribution rather than scaling the
old generic geometry tensor:

| Component | Modeled mass | Placement/source |
|---|---:|---|
| Demon 3120 motors ×4 | 4 × 129 g | Published DinDrones motor weight, 255 mm motor radius |
| APC 11×4.5MR props ×4 | 4 × 17 g | Published APC product weight, at motor radius plus local blade inertia |
| T700 arms/LEDs/hardware ×4 | 4 × 90 g | Uniform radial rods; engineering residual allocation |
| Recommended-size 6S packs ×2 | 2 × 254 g | Nearest published Tattu 1550 pack: 78×37×52 mm, symmetric central mount |
| Plates, pod, stack, VTX, wiring, remaining hardware | 488 g | 180×140×60 mm central box; exact residual to 1.94 kg |

The resulting tensor is approximately `[0.0247, 0.0249, 0.0491]` kg·m².
Published references: DinDrones AER frame/stock-parts page and Demon 3120 motor
page, APC's 11×4.5MR product data, and Gens Ace/Tattu's 1550 mAh 6S dimensions.
The arm/central split and 255 mm radius remain engineering estimates until an
AER CAD export or physical component weigh/bifilar-pendulum measurement is
available; they are explicit in `AER_MASS_MODEL` rather than hidden constants.

The rotating prop+bell inertia is modeled separately at `1.1e-4 kg·m²`, based
on the published 17 g APC prop and 139.7 mm radius plus bell allowance. The
earlier `1.8e-4` estimate introduced enough motor/thrust phase lag to make the
real official tune oscillate after alternating full-throttle roll snaps; the
deterministic AER transient gate now prevents that regression.

Ground/camera geometry uses the same component approximation: AER's X-layout
arm/bumpers and central underside give a `[0.180,0.180,0.065]` m oriented
support footprint, placing the level CG 65 mm above ground. The central FPV pod
camera is modeled 55 mm forward and 55 mm above the CG, for a level resting
lens height of about 120 mm. When an arm/motor touches first, the oriented
support projection raises the CG/lens further rather than letting the CG sink
to the grass plane.

The primary simulation profile should use the current 700 KV stock build. The
legacy 900 KV equivalence is a verification case, not another menu item.

The official AER Google Drive diff supplied in the IO26 handbook is based on
Betaflight 4.5.3 KAACK. Only its master filter and PID-profile tune fields are
ported, exactly as the handbook instructs; rates, resources, board alignment,
VTX, OSD, names, and hardware settings are excluded. The 4.5 `d_min` values are
equal to the configured D gains (dynamic D disabled), translated on 2025.12 to
equal `d_max` values. `simplified_dmax_gain` is translated to the current
`simplified_d_max_gain` spelling.

### Engineering baseline to establish

The supplied IO 2026 handbook confirms that the recommended 1480 mAh capacity
is per pack: two 6S packs are used in parallel. Before final calibration, verify
the complete stock-build AUW, frame geometry, pack resistance, 3120 motor
resistance/inertia/pole count, and APC prop thrust/torque curves. The 10,400 RPM
limit must operate in the real FC profile rather than being approximated only by
lowering motor KV in physics. The handbook specifies the 4.5.0-KAACK special
release with `AER-Limiter`, selected as AER in its spec OSD; the simulator's
newer pinned firmware exposes the same generic RPM-limiter CLI settings, which
must be read back during browser verification.

The large bi-blade requires its own `cT`, `cQ`, inflow, rotor inertia, gyroscopic
torque, drag, propwash, and vibration values. Expected feel is not merely
“slower”: it should carry much more translational and rotational energy, produce
stronger gyroscopic coupling, spool differently, and have a distinct wide-line
racing rhythm while matching the stock acceleration and top-speed ceiling.

## Profile 4 — VelociDrone OZR-5X

This is the first simulator-to-simulator comparison loadout. High-confidence
numeric fields extracted from VelociDrone 1.17 model 122 define the component
chain: shared frame 501, EMAX motor 301 at numeric 2500 KV and 41.42 mΩ, Gemfan
5045 tri-blade 405, SimonK ESC 201 with an internal 50 A limit, and CNHL battery
104 at numeric 4S/1.3 Ah/3 mΩ per cell/176 g.

The database's stale labels are not treated as physics: the battery says “6S”
while every numeric cell/voltage field says 4S, and the motor label says 2300 KV
while both numeric KV fields say 2500. Total mass, frame geometry/inertia, prop
thrust/torque coefficients, and the meaning of VelociDrone's opaque aero/time
constants remain unresolved. Until runtime measurement, those values live in a
clearly labeled 5-inch engineering calibration overlay rather than being
presented as extracted truth. The current provisional straight-line
characterization is about 111 km/h; it is not yet an acceptance target.

## Course scale note

The current square gates have a **1.70 m clear opening**. For comparison, the
owner-supplied MultiGP table lists:

| Class | Published clear opening |
|---|---:|
| Open | 1.52 × 1.52 m (5 × 5 ft) |
| 7-inch | 2.13 × 1.83 m (7 × 6 ft) |

So the current gates are about 12% wider/taller than a 5-foot Open gate; they
are not undersized by that rule. They are much smaller than the supplied
7-inch opening. The “too fast or gates too small” perception should therefore
be tested with explicit course scale, speed, and FOV controls rather than
silently resizing the existing map. A future course/profile pairing may select
class-correct gates, but aircraft selection must not unexpectedly mutate the
world.

## Implementation and verification order

1. Preserve the three established resolved-parameter hashes exactly. **Done.**
2. Resolve typed world/frame/motor/prop/ESC/battery components into the existing
   runtime object, with provenance and optional derived mass properties. **Done.**
3. Add OZR-5X as a provisional component loadout and characterize it. **Done.**
4. Bind ghost/multiplayer identity to resolved loadout fingerprints. **Done.**
5. Measure OZR runtime behavior in VelociDrone: loaded voltage, hover point,
   static punch RPM/sag, rates, acceleration/top speed, and total mass response.
6. Replace each provisional calibration field only when its evidence is known.
7. Pilot A/B both simulators on the same imported track before changing gates,
   scale, camera geometry, or controller settings.
8. Only after that A/B pass, decide whether the remaining mismatch
   is aircraft top speed, course dimensions, FOV/lens projection, or a mixture.

All profiles must retain the existing 8 kHz physics/gyro/PID lockstep and 60 fps
integrated-graphics performance gates.
