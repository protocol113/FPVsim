# FPVsim — real Betaflight in the browser

A web-based FPV drone simulator that runs **actual Betaflight firmware**
(SITL compiled to WebAssembly, pinned at `2025.12.5`) against a
first-principles quadrotor physics model, in lockstep, in a Web Worker —
acro only, judged by feel.

No reimplemented PID controller anywhere: the rate loop, filters (including
the RPM filter fed by synthetic bidirectional-DShot eRPM), rc smoothing,
feedforward, mixer, and CLI are the firmware's own code.

## Run it

```sh
cd sim
npm install
npm run dev          # http://localhost:5173  (Chrome recommended)
```

- **Enter** — arm/disarm (throttle must be low to arm, like a real quad)
- **W/S** — throttle up/down · **arrows** — roll/pitch · **A/D** — yaw
- **Gamepad** — plug in and wiggle sticks; mapping/calibration in the panel
- **R** — reset after a crash
- **L** — save the current disarmed location/heading as the practice reset point
- **`** (backtick) — debug panel: view settings, gamepad mapping,
  **Betaflight CLI paste box** (paste your own diff, `save` persists),
  blackbox `.BFL` download

Rendering defaults to 150% supersampling, and existing lower saved settings
migrate once to that sharper baseline. **Render sharpness** ranges from 50–200%
and shows the actual internal pixel dimensions. Device pixel ratio is bounded
at 2.5× and the full lens/MSAA pipeline at 8.3 megapixels, so high-DPI or 4K
displays cannot accidentally request an unbounded render target.
**Automatic quality** is enabled by default and treats that sharpness value as
the maximum: after a sustained drop below 55 fps it reduces internal scale in
10-point steps, then recovers in slower 5-point steps after ten healthy
seconds. It ignores hidden-tab throttling and can be disabled for a fixed
resolution; physics and Betaflight rates never change with graphics quality.

For repeated freestyle or obstacle practice, disarm at a location and press
**L** (or CONFIG → Set here). Subsequent **R** resets return there level,
repaired, and resting at the correct local terrain height. Clear restores the
default pad. Practice resets are session-local, invalidated by world changes,
and never override an authored race grid or multiplayer room.

Damage is independently configurable from bounce/crash behavior. Choose **Off**
(immediately repairs and prevents prop, arm, and optical failures), **Forgiving**
(75% harder onset and 45% lower physical severity), **Realistic**, or use the
threshold/severity/camera sliders for a custom policy. It persists and uses the
same validated policy message that multiplayer lobbies can later lock.

Terrain defaults to the original **Flat racing field**, but CONFIG can switch to
deterministic **Rolling meadow**, **Alpine landscape**, or **Desert dunes**
heightmaps, independently choose mowed-grass/dry-field/rock/sand generated
surface textures, scale relief from 25–200%, and change the seed. This is not a
render-only backdrop: the same bilinear heightfield drives the mesh, slope
normals, ground contact and sliding, ground effect, grass clearance, gate and
Rapier placement, timing apertures, race-grid elevation, and AGL telemetry.
The visible surface is physical too: grass retains the pilot-tuned contact
baseline, dry field is slightly looser, exposed rock is livelier and less
snaggy, and sand absorbs impacts with higher grip and tumbling resistance.
The track editor can also import a PNG/JPEG/WebP grayscale heightmap. It
center-crops and downsamples once to the shared 129×129 field (black = 0 m,
white = 30 m at 100% relief), then stores the compact samples in the track so
files, links, community downloads, replays, and multiplayer reproduce the same
landscape without adding runtime image work.

Wind is optional and defaults to calm. CONFIG sets travel heading, speed,
gust strength, and deterministic seed. It changes the actual relative airspeed
seen by rotor/body drag, inflow, and aerodynamic moments; merged flag cloth
points downwind and scales its motion with speed. Multiplayer rooms transfer
the exact wind settings, and best-lap ghosts are scoped to the matching
terrain/wind/damage environment.

Optional analog-video effects model the link back to the start/finish receiver.
Signal quality responds to VTX power, distance, terrain blocking, exact authored
box/cylinder obstructions, range scaling, and ambient interference. Degradation
adds desaturation, scan-line tearing, sync bands, and snow inside the existing
lens post-process—there is no extra scene render, and the default clean-link
branch bypasses the effect.

The physics battery is also connected to Betaflight as a virtual VBAT/IBAT ADC.
The firmware—not the HUD—performs voltage/current filtering, six-cell state and
warning detection, mAh integration, sag-compensation input, and blackbox battery
logging. CONFIG shows the resulting FC-side voltage/current/mAh/state so it can
be compared with the physics pack; these same values are ready for the genuine
Betaflight OSD renderer.

Your FC config persists in the browser (IndexedDB). First boot applies a sane
default: ARM on AUX1, ACTUAL rates 20/54/67, `dshot_bidir = ON`,
`blackbox_device = VIRTUAL`.

### Controller calibration across dev servers

Stick calibration is saved per browser origin, and every dev-server port is a
different origin — so the dev server also keeps a machine-wide copy at
`~/.fpvsim-work/gamepad-profiles.json` (`FPVSIM_GAMEPAD_PATH` to relocate).
On load the sim adopts that store (newest per-device calibration wins,
preset guesses never beat a real calibration) and every calibration save,
preset, or device selection pushes back to it. Calibrate once on any port;
every other dev server on the machine inherits it. Static builds have no
endpoint and keep plain per-origin behavior.
The RadioMaster Boxer additionally ships with a field-measured built-in
profile (sticks, arm switch on axis 4, reset on axis 6), so it flies
correctly even in a fresh browser with no calibration anywhere; running the
wizard still overrides it.

### Tuning by feel (the agent bridge)

With the dev server running, edit **`tuning/params.json`** — changes apply
to the running sim in under a second, mid-flight, with an on-screen toast.
Every disarm writes a flight summary to **`tuning/telemetry/`**.
**`tuning/README.md`** maps feel language ("punch feels mushy") to specific
parameters. This is the intended tuning workflow: fly, describe, let the
tuning agent edit, fly again.

### Blind physics experiments

With the development server running, enter **FLY** and open **PHYSICS LAB**.
Choose one feel family, then fly anonymous A and B candidates using the same
displayed micro-maneuver. **Evidence** protocol counterbalances AB/BA starts,
inserts one concealed A/A calibration comparison per campaign, and excludes
the first 1.5 seconds of metrics after a live switch. **Feel** protocol omits
those controls for the fastest free-form exploration. Candidate order and values are sealed; switching a
candidate hot-applies a physically bounded symmetric mutation without resetting
position, attitude, or momentum. The first rounds isolate one factor, later rounds use
simultaneous perturbations for faster convergence, and every sixth round is a
hidden consistency repeat.

During an experiment, **Space** (or the calibrated radio switch) changes only
physics A/B, while **M** cycles aircraft. Both work in flight. Aircraft cycling gates
motor output to a prewarmed native Betaflight controller, loads that model's
frame, mass, motor, prop, pack, camera, and FC tune, then projects only
the experiment-controlled physics deltas onto it. Flight notes are tagged with
both candidate and aircraft. Damage stays off; non-battery families use the
infinite/no-sag pack, while Battery sag & recovery resets a fresh realistic
pack for every candidate so voltage dip, depletion, and recovery remain visible.

While the automatic flight-note recorder is active, say **“switch physics”**
or **“next drone”** as a standalone phrase to perform the same live switches.
Longer speech remains a tagged note and cannot accidentally trigger a command.

Use **VOICE NOTE** to record feedback. Audio is sent only to the local
development server, transcribed by the installed MacWhisper CLI and saved under
`tuning/experiments/audio/`. The transcript is interpreted by macOS's on-device
Foundation Model. In a hands-free campaign, an explicit interpretation at 65%
or greater confidence is displayed for three seconds before it advances; Esc
cancels it, and **Undo last AI decision** or the standalone **“undo decision”**
voice command restores the preceding comparison. Manual sessions retain the
A, B, SAME, and NEITHER controls. Every applied decision writes a sealed,
parameter-complete journal to
`tuning/experiments/`. **Finish & restore baseline** always reapplies the exact
starting physics.

When the strategist blocks mutation for missing evidence, **Start requested
evidence capture** applies the accepted baseline, records the requested bounded
telemetry/note, saves it, and automatically asks the strategist to re-evaluate.
Instrumentation captures wait for arming, discard a 1.5-second launch wash-in,
then record up to 10 seconds at 1 kHz. Gyro input, Betaflight pre/post-filter
gyro, analytic vibration, motor commands/RPM, phase-current clamp state, and
propwash contributions are synchronized into a compact Float32 journal trace.
Channels unavailable in the pinned WASM bridge—currently axis PID terms—are
named explicitly in the artifact instead of being inferred.

Voice and AI integration are local-development features. The first browser
voice note will request microphone permission. MacWhisper's supported CLI can
be installed from MacWhisper → Settings → Advanced, although the bridge also
detects the executable bundled inside `/Applications/MacWhisper.app`.

### Static build

```sh
cd sim && npm run build   # dist/ is a servable static site
npm run preview           # serves dist/ with the required COOP/COEP headers
```

Any static host works **if** it sends `Cross-Origin-Opener-Policy:
same-origin` and `Cross-Origin-Embedder-Policy: require-corp`
(SharedArrayBuffer requirement). The tuning bridge and telemetry are
dev-server features and are inert in static builds. The current Physics Lab
voice, journal, evidence, and strategist integrations are likewise local
development features until a public service boundary is implemented.

### Multiplayer relay

The development server includes a room relay at `/__multiplayer`. A deployed
static build can run the same lightweight service separately:

```sh
cd sim
npm run multiplayer     # port 5174 by default
```

Set `FPVSIM_MULTIPLAYER_PORT` to change its port. For a public relay, set
`FPVSIM_ALLOWED_ORIGINS` to a comma-separated list of permitted `https://`
site origins. The relay also enforces global/per-address connection limits,
payload and message-rate bounds, and heartbeat cleanup. Flight control and
physics remain local to each pilot, so network jitter never enters
Betaflight's 8 kHz loop.

Race snapshots are constrained to the modeled fleet's physical speed and body
rate envelope. During armed flight the relay rejects impossible position jumps
using both server and client elapsed time, including across reconnects. For
standing starts, the relay timing authority also verifies each roster slot
against the exact authored grid during the final two seconds before GO. A grid
packet must be received by the relay and be no older than 500 ms at GO. The
exact aperture tracker sweeps from that pre-GO pose into the first post-GO pose,
so a crossing between network samples is interpolated and remains a false start
if it occurred even a few milliseconds early. A reported crash, false start,
off-grid start, disarm, or disconnect becomes a DNF. These checks protect
timing/presentation without steering local flight.

The relay validates the configuration hash, decompresses and parses the exact
portable track package, conforms it to the shared terrain, and runs the same
ordered swept-aperture tracker used by solo timing. It derives standings from
accepted pilot poses at 10 Hz; finish and DNF transitions publish immediately.
Host-published result arrays are rejected, so lobby ownership is not timing
authority. The browser still runs Betaflight and physics locally.

The same service exposes the community track catalog at `/api/tracks`; the Vite
development server embeds an equivalent local catalog. Standalone persistence
defaults to `~/.fpvsim-work/community-tracks.json` and can be changed with
`FPVSIM_CATALOG_PATH`. A static build hosted separately from the service should
set `VITE_COMMUNITY_URL=https://relay.example/api/tracks` at build time. Public
publishing is currently anonymous, immutable, content-deduplicated, capped at
500 entries and 20 submissions/hour/IP, with no account moderation yet.
Catalog summaries include a server-derived D1–D5 difficulty estimate and the
editor can filter by it. The estimate uses only the validated authored route—
gate openings, hard corners, leg spacing, verticality, special gates, and
landscape relief—so publishers cannot label their own track deceptively.
Packages without an authored route remain explicitly Unrated.

Creating a room packages the exact collider-complete track plus its race route,
terrain seed/theme/relief, aircraft, damage policy, mode, laps, and starting
grid. Joining pilots verify and install that package before Ready is enabled;
the room is rejected if its landscape differs from the landscape embedded in
the track. Roster order assigns a distinct grid slot to every admitted pilot.

Unexpected connection loss reserves that pilot's identity and grid slot for
30 seconds and the client reconnects automatically with a private resume
token. A disconnect during a live heat remains a DNF, even if the pilot
reconnects; if the host drops, the heat is aborted and the next connected
pilot becomes host for a clean restart. A guest who chooses Leave mid-heat is
shown as `LEFT · DNF` through the final board, but no longer consumes lobby
capacity or blocks readiness; that retired result is discarded when the next
grid starts or the host changes rules.

Choose **Watch** instead of Join to spectate without consuming a starting-grid
slot or blocking Ready. The camera follows the leading active pilot by
default; click any connected pilot in the room roster to switch FPV feeds.
Spectators receive presentation snapshots and standings, but the relay rejects
their readiness, pose, rule, and timing authority.

The room card includes ephemeral plain-text chat for pilots and spectators.
Messages use server-owned pilot names, are sanitized and rate-limited at the
relay, and only the newest 50 are retained for reconnecting or late-arriving
members. Chat never enters flight controls, Betaflight, physics, or replay data.

During a heat, a compact head-to-head board stays visible without reopening the
room: fixed-lap modes show live lap/gate order, finish times, winner-relative
gaps, and DNFs; Practice shows best lap; Qualifying ranks best consecutive
three then best lap. It becomes a final board when every grid pilot finishes or
DNFs. Late spectators and reconnecting clients receive the room's latest
authoritative standings immediately. New grid pilots and rule changes wait
until the current heat ends; spectators may join while it is live. The host can
stop a hung heat for everyone; this clears relay timing, returns every connected
pilot to the lobby, and requires guests to Ready again before a fresh start.
The host can also remove one lobby member. Before GO this frees the slot; during
a live heat an unfinished racer receives a relay-owned DNF while everyone else
continues. Completed results remain immutable and keep the pilot's name through
the final board. Removed sockets and reconnect tokens cannot reclaim the slot.

The room also shows a shared top-ten board for its **exact** configuration.
Only terminal results emitted by the relay's own swept-aperture race authority
can enter it; clients have no result-submission message or HTTP write route.
Aircraft, route/package hash, terrain, damage, wind, video rules, mode, and
lap count are bound by the configuration hash, and each display alias keeps
only its fastest result. Names are deliberately labeled as unauthenticated
display aliases until an account system exists. The standalone service stores
up to 5,000 bounded records atomically in
`~/.fpvsim-work/verified-leaderboard.json` (override with
`FPVSIM_LEADERBOARD_PATH`); `GET /api/leaderboard?configurationHash=<sha256>`
returns at most 100 ranked rows.

CONFIG → Pilot training adds two structured Practice drills. Gate Precision
scores 20 ordered gate passes by normalized distance from the aperture center;
Lap Consistency scores five clean laps by fastest-to-slowest spread. Progress
stays in the race HUD and the best score is retained per exact track/setup and
aircraft. Drills reuse the real race checkpoint stream and never alter flight.

## Tests

```sh
cd sim && npm test
```

The full automated suite covers SITL arming/RC/latency/perf, closed-loop hover
(28–35% throttle), punch-out (spool τ 15–50 ms, battery sag, back-EMF
bounds), rate accuracy (±5%), free-fall terminal speed, determinism,
gyro-spectrum pre/post filter with RPM-filter A/B, propwash drop test,
CLI-diff-changes-flight, collision/damage, terrain/editor portability, race
timing/results, and real-WebSocket multiplayer authority.

## Architecture (short version)

- `sim/` — TypeScript app (MIT-able, no Betaflight code): physics
  (8 kHz semi-implicit Euler, torque-balance motors, 1-RC battery),
  render (Three.js FPV), input, SAB seqlock protocol, sim worker.
- `betaflight-sitl-wasm/` — **GPLv3** — Emscripten build of Betaflight SITL
  with a ~120-line upstream patch (lockstep scheduler, PG registry for
  wasm-ld, synthetic eRPM injection point) + an overlay platform layer
  (virtual clock, ring-buffer serial, host-mediated reboot). Builds in
  `~/.fpvsim-work` (this project path contains a space, which GNU make
  cannot cope with); artifacts are published to `sim/public/bf/`.
- The firmware runs 8 kHz gyro/PID with gyro vibration synthesized
  analytically per tick (motor harmonics + noise) so the dynamic notch and
  RPM filter operate on realistic spectra.

`DECISIONS.md` is the full build log. `SPEC.md` is the authoritative design.

## Track editor

Press **TRACK** in the lower-right corner. Drag any asset card directly onto the
3D terrain; a cyan ghost shows its exact snapped collider footprint before the
drop. Clicking a card and then terrain remains the keyboard/touch-friendly
fallback. The editor also supports orbit/pan/zoom, raycast selection, Shift multi-selection with a
real shared 3D pivot, W/E/S translate/rotate/uniform-scale gizmos, configurable pivot snapping,
atomic group undo/redo, copy/paste,
exact X/Y/Z plus pitch/yaw/roll/size fields, duplicate/delete, default or blank tracks, browser
library save/load, portable `.fpvtrack.json` import/export, compressed
self-contained share links, and **Fly this track**. A shared link opens directly
in a friend's editor without an account or server; its versioned, size-bounded
data is deeply validated first. Track files also carry the exact landscape
shape, surface, relief, and seed; v1–v3 tracks migrate to flat terrain. The
editor renders that same deterministic heightfield, places assets by raycast
onto its surface, and treats authored Y as clearance above local ground.
Drop previews and editor objects are built directly from each
object's collider primitives. Applying a track then rebuilds
the optimized merged race assets and Rapier colliders from the same serialized
item array, so every solid-looking primitive has a matching collision surface.
Fabric flags and painted ground markings are deliberately pass-through; decals
stay inside their supporting solid's silhouette. The palette includes
standard, 4 m, raised, and pitched dive gates; flags, pylons, crates,
start/finish arches, sponsor walls, and low limbo hurdles; plus a double
practice frame, three-panel chicane, five-rib tunnel, and split-S tower.
Compound multi-opening practice structures remain ordinary obstacles rather
than ambiguous one-checkpoint race gates.

**Authentic gate assets.** Imported VelociDrone tracks render the real
VelociDrone gate meshes (`sim/public/velo/*.glb`) where available — currently
the MultiGP 5 ft square gate and the MGP 4 m flag. The GLB is the visual;
physics uses primitive colliders measured from the same mesh (fabric columns,
header band, pole), and the race checkpoint uses the measured aperture — the
5 ft square's floor-to-1.52 m opening, and the flag's 4 m crossing zone beside
the pole. Prefabs without a bundled asset keep the procedural primitives.
These assets were provided by the VelociDrone creator for this project; they
are NOT covered by this repository's code license and must not be
redistributed separately.

**VelociDrone import.** The same *import track* button also accepts a
VelociDrone track in its plaintext JSON form (the `{"gates":[...],"barriers":[...]}`
document VelociDrone stores for unprotected/user tracks — on macOS in
`~/Library/Application Support/com.velocidrone.velocidrone/user*.db`, table
`tracks`, column `value`; save one row's value to a `.json` file). The importer
converts centimetre fixed-point transforms and Unity's left-handed frame into
sim space, rebuilds the checkpoint sequence (start/finish arch plus gates in
VelociDrone gate-number order) as a ready-to-fly authored race, and maps cones
to pylons, `Block*` barriers to exact-size walls/platforms, and flag props to
flags. Props without trustworthy base dimensions (trees, cars, buildings,
spline curves, carpets) are skipped and counted in the status line rather than
imported as wrong-sized invisible colliders. Protected/encrypted VelociDrone
tracks are not supported, by design. The prefab id catalog lives in
`sim/src/map/velocidrone-prefabs.ts` with the SQL to regenerate it from a
current VelociDrone install.

With the dev server running on a machine that has VelociDrone installed, no
export is needed at all: a **VelociDrone tracks on this machine** list appears
under the import button, populated by a read-only dev-server endpoint
(`/__velocidrone/tracks`) that scans the client's `user*.db`/`settings.db`
SQLite files for plaintext tracks. Pick one and press *import selected*.
Encrypted (protected) tracks never appear in the list and are never decrypted.
Set `FPVSIM_VELOCIDRONE_DIR` if the install lives somewhere other than the
default macOS application-support path. The section hides itself in static
builds and on machines without VelociDrone.

The **Community** section searches published tracks by track or pilot name,
shows compact object/checkpoint/terrain metadata, and downloads full geometry
only after selection. Every downloaded package passes the same strict parser as
file imports and multiplayer transfer before entering the editor. Publishing
creates an immutable content-addressed copy; duplicate authored content resolves
to the existing entry instead of creating spam. Direct compressed links remain
the private, serverless sharing path.

Race setup lives in the same 3D workspace. **Detect route** converts the first
arch/circuit into an editable authored route, or **Author route** lets you click
the start arch and then every gate in flown order. Cyan **S** and numbered orange
markers show sequence, while arrows show the exact direction the timer enforces.
Lap count and a 1–16 pilot line-abreast starting grid (spacing and setback) are
stored inside the track. Gate/arch openings are editor click targets, so selecting
an aperture is easy even though only the visible frame collides during flight.

## Race timing

Choose **Practice**, **Qualify**, **Time Trial**, or **Race**, then press
**RACE**. Practice is an open flying-start session. Qualifying is a two-minute
flying-start window scored by best lap and fastest consecutive three. Time Trial
and Race place the quad in grid slot one, require arming, and use an authoritative
3–2–1 start tone; moving through the line early is a false start and resets the
quad to the grid. Tone-to-finish time includes the holeshot reaction, while lap
timing begins at the start-line crossing. The HUD shows
the current lap, required next gate, running time, last lap, best lap, and final
result. Disarming an active fixed-lap session records a DNF. Results are retained
per exact track, aircraft, and mode; the HUD compares against the matching PB,
and qualifying tracks fastest consecutive-three pace. **RESULTS** opens a
filterable personal leaderboard with PBs, recent sessions, CSV export, and a
two-step history clear that is locked during active timing. Timing uses the 8 kHz
physics trajectory rather than render frames: each
gate is a directional aperture and crossings are swept/interpolated within the
physics step, so fast passes cannot skip a checkpoint and backward or out-of-
opening passes do not count. Legacy tracks without authored race metadata still
derive a conservative three-lap route from the first arch and gates before the
next arch.

Every completed lap records a bounded 40 Hz pose plus normalized pilot sticks.
The per-setup library keeps the fastest lap plus five newest attempts, under a
global 24,000-sample/16-run ceiling. CONFIG can select and **Watch FPV** through
the aircraft's normal camera/lens profile while disarmed, with pause, scrub,
¼×/½×/1× speed, elapsed time, and live stick indicators. Individual runs can be
exported/imported as strictly validated `.fpvreplay.json` files or removed with
a two-step delete. A compact top-down line view overlays the selected attempt
against the PB, synchronizes both positions while scrubbing, and reports live
time gain/loss plus spatial line offset. Older pose-only ghosts remain compatible. Arming exits
analysis immediately; replay never feeds pose or controls back into Betaflight
or physics. The translucent race ghost always remains the fastest compatible lap.

## Licensing

- `betaflight-sitl-wasm/` and the shipped `bf_sitl.wasm`/`bf_sitl.mjs` are
  **GPLv3** (Betaflight derivative). That directory is its own git repo and
  is the corresponding source for the binary.
- The `sim/` app communicates with the firmware only through exported C
  functions / typed-array buffers and contains no Betaflight code.
- Betaflight is © the Betaflight team, GPLv3, github.com/betaflight/betaflight.
- The OSD character set `sim/public/bf/osd_font_default.mcm` is the default
  MAX7456 font from betaflight-configurator (GPLv3, © the Betaflight team):
  https://github.com/betaflight/betaflight-configurator (resources/osd/1/).
- Calibrated FPV lens coefficients in `sim/src/render/lensProfiles.ts` are from
  Gyroflow's `lens_profiles` database, CC0-1.0:
  https://github.com/gyroflow/lens_profiles.
