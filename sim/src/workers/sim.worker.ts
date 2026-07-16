/**
 * Sim worker — hosts Betaflight SITL (WASM) + physics in lockstep, paced to
 * wall clock with a fixed-timestep accumulator (never stepped from rAF).
 *
 * main thread → worker: RC via SAB seqlock, params via postMessage,
 *   reset via CONTROL flag.
 * worker → main: pose + telemetry via SAB seqlocks, status via CONTROL.
 */
import { CTRL_I32, REGION, POSE_F64, TELEM_F32, RC_CHANNELS } from '../sab/layout';
import { SeqlockReader, SeqlockWriter } from '../sab/seqlock';
import { Betaflight, StateIndex } from '../fc/betaflight';
import { SimLoop } from '../sim/loop';
import { PhysicsParams } from '../physics/params';
import {
  AIRCRAFT_PROFILE_LIST,
  AIRCRAFT_PROFILES,
  AircraftProfileId,
  FC_TUNE_SETTING_NAMES,
  aircraftFcConfigCommands,
  isAircraftProfileId,
  resolveAircraftParams,
} from '../physics/aircraft';
import { COURSE, cloneCourse, type CourseItem } from '../map/course';
import { validAuthoredRace, validCourse, type AuthoredRace, type RaceStartGrid } from '../map/track-package';
import {
  conformCourseToTerrain, DEFAULT_TERRAIN, sanitizeTerrainSettings, TerrainField, type TerrainSettings,
} from '../map/terrain';
import {
  checkpointProgressNed, definitionFromAuthoredRace, deriveRaceDefinition, deriveStartGridPoses,
  RaceTracker, type RaceDefinition, type RaceEvent,
} from '../race/tracker';
import { QUALIFYING_DURATION_US, type RaceMode } from '../race/results';
import { DAMAGE_PRESETS, sanitizeDamagePolicy, type DamagePolicy } from '../physics/damage-policy';
import { DEFAULT_WIND, sanitizeWindSettings, type WindSettings } from '../physics/wind';
import {
  DEFAULT_BATTERY_MODE, sanitizeBatteryMode, type BatteryMode,
} from '../physics/battery-mode';
import { PhysicsEvidenceTraceRecorder } from '../experiments/physics-evidence-trace';
import { LiveBlackboxStream } from '../fc/blackbox-stream';

const EEPROM_DB = 'fpvsim';
const EEPROM_STORE = 'kv';
const EEPROM_KEY = 'eeprom-v4'; // bump when applyDefaultSimConfig changes
const HOST_ARM_AUX = 'aux 0 0 0 1700 2100 0 0';
const HOST_TURTLE_AUX = 'aux 1 35 1 1700 2100 0 0';
// One-time OSD seed marker: seeds run once so later user edits to the OSD
// layout (CLI/CMS) are never stomped on boot.
const OSD_SEED_KEY = 'osd-seeded-v1';

// Betaflight OSD position encoding: x | y<<5, bit 11 = visible in profile 1.
const osdPos = (x: number, y: number): number => (x | (y << 5)) | 0x800;
// Default racing layout on the 30x16 SD grid (positions are user-tunable
// afterwards via CLI `set osd_*_pos` or the CMS stick menu).
const OSD_SEED_COMMANDS = [
  'feature OSD',
  // top rows stay clear of the app's debug HUD text
  `set osd_flymode_pos = ${osdPos(1, 13)}`,
  `set osd_tim_2_pos = ${osdPos(23, 1)}`, // fly time, top right
  `set osd_crosshairs_pos = ${osdPos(13, 7)}`,
  `set osd_warnings_pos = ${osdPos(9, 10)}`,
  `set osd_vbat_pos = ${osdPos(1, 14)}`,
  `set osd_current_pos = ${osdPos(11, 14)}`,
  `set osd_mah_drawn_pos = ${osdPos(21, 14)}`,
];

let ctrl: Int32Array;
let rcReader: SeqlockReader;
let poseWriter: SeqlockWriter;
let telemWriter: SeqlockWriter;
let osdWriter: SeqlockWriter;
let osdFramePrev = -1;
let fcPoweredPrev = true;
let loop: SimLoop | null = null;
let activeProfileId: AircraftProfileId = 'justin-5';
let tuningOverrides: Partial<PhysicsParams> = {};
let params: PhysicsParams = resolveAircraftParams(activeProfileId);
let pendingParams: PhysicsParams | null = null;
let pendingAircraftReset = false;
let pendingAircraftTransition = false;
const controllerTuneSources = new Map<AircraftProfileId, string>();
let crashEnabled = true;
let damagePolicy: DamagePolicy = { ...DAMAGE_PRESETS.realistic };
let terrainSettings: TerrainSettings = { ...DEFAULT_TERRAIN };
let terrainField = new TerrainField(terrainSettings);
let windSettings: WindSettings = { ...DEFAULT_WIND };
let batteryMode: BatteryMode = DEFAULT_BATTERY_MODE;
let evidenceRecorder: PhysicsEvidenceTraceRecorder | null = null;
let evidenceStartUs = 0;
let evidenceStepCounter = 0;
let evidenceArmedStepCounter = 0;
const liveBlackbox = new LiveBlackboxStream(`${Date.now().toString(36)}`);
let blackboxNextPollMs = 0;
let blackboxStreamError = false;
let sourceCourse: CourseItem[] = cloneCourse(COURSE);
let sourceAuthoredRace: AuthoredRace | null = null;
let sourceTrackName = 'Default GP';
let worldGeneration = 0;
let raceEnabled = false;
let raceDefinition: RaceDefinition | null = deriveRaceDefinition(COURSE, 'Default GP');
let raceStartGrid: RaceStartGrid = { slots: 1, spacingM: 1.5, setbackM: 4 };
let raceGridSlot = 0;
let raceTrackId = 'default-course-v1';
let raceMode: RaceMode = 'practice';
let raceSessionRunning = false;
let qualifyingEndUs = 0;
let countdown: { goUs: number; nextCount: number } | null = null;
let practiceReset: { north: number; east: number; yaw: number } | null = null;
const raceTracker = new RaceTracker(raceDefinition, handleRaceTrackerEvent);
type FcTuneSnapshot = Record<string, string | number>;

const rcScratch = new Float32Array(RC_CHANNELS);

// ---------------- IndexedDB persistence for eeprom.bin ----------------

function idbOpen(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(EEPROM_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(EEPROM_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key: string): Promise<Uint8Array | undefined> {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(EEPROM_STORE, 'readonly');
    const req = tx.objectStore(EEPROM_STORE).get(key);
    req.onsuccess = () => resolve(req.result as Uint8Array | undefined);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key: string, value: Uint8Array): Promise<void> {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(EEPROM_STORE, 'readwrite');
    tx.objectStore(EEPROM_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGetValue<T>(key: string): Promise<T | undefined> {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(EEPROM_STORE, 'readonly');
    const req = tx.objectStore(EEPROM_STORE).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

async function idbSetValue(key: string, value: unknown): Promise<void> {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(EEPROM_STORE, 'readwrite');
    tx.objectStore(EEPROM_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ---------------- FC boot + default sim config ----------------

function post(msg: object): void {
  (self as unknown as Worker).postMessage(msg);
}

function finishEvidenceTrace(): void {
  if (!evidenceRecorder) return;
  post({ type: 'physics-evidence-trace', trace: evidenceRecorder.finish() });
  evidenceRecorder = null;
  evidenceStepCounter = 0;
  evidenceArmedStepCounter = 0;
}

function handleRaceTrackerEvent(event: RaceEvent): void {
  if (event.type === 'start') {
    raceSessionRunning = true;
    if (raceMode === 'qualifying' && qualifyingEndUs === 0) {
      qualifyingEndUs = event.atUs + QUALIFYING_DURATION_US;
      post({ type: 'race-session-started', mode: raceMode, atUs: event.atUs, endUs: qualifyingEndUs });
    }
  } else if (event.type === 'finish') {
    raceSessionRunning = false;
  }
  post({ type: 'race-event', event });
}

/** Apply the sim's default config on a factory-fresh FC and save. */
function applyDefaultSimConfig(bf: Betaflight): void {
  bf.cliEnter();
  bf.cliCommand(HOST_ARM_AUX); // ARM on AUX1
  bf.cliCommand(HOST_TURTLE_AUX); // FLIP OVER AFTER CRASH on AUX2
  // Owner's rates: ACTUAL, center 200 across the board,
  // max R540/P340/Y240, expo R0.1/P0.1/Y0.
  bf.cliCommand('set rates_type = ACTUAL');
  bf.cliCommand('set roll_rc_rate = 20');
  bf.cliCommand('set roll_expo = 10');
  bf.cliCommand('set roll_srate = 54');
  bf.cliCommand('set pitch_rc_rate = 20');
  bf.cliCommand('set pitch_expo = 10');
  bf.cliCommand('set pitch_srate = 34');
  bf.cliCommand('set yaw_rc_rate = 20');
  bf.cliCommand('set yaw_expo = 0');
  bf.cliCommand('set yaw_srate = 24');
  bf.cliCommand('set motor_poles = 14');
  bf.cliCommand('set dshot_bidir = ON'); // enables synthetic eRPM -> RPM filter
  bf.cliCommand('set blackbox_device = VIRTUAL'); // in-memory logs, downloadable
  bf.cliCommand('set battery_meter = ADC'); // physics-driven virtual VBAT ADC
  bf.cliCommand('set current_meter = ADC'); // physics-driven virtual IBAT ADC
  bf.cliCommand('set ibata_scale = 100'); // 10 mV/A, 0-330 A range
  bf.cliCommand('set force_battery_cell_count = 6');
  bf.cliCommand('set small_angle = 180'); // allow arming at any attitude
  for (const cmd of OSD_SEED_COMMANDS) bf.cliCommand(cmd);
  bf.cliCommand('save', 500);
}

/** Seed the default OSD layout once on eeproms that predate the feature. */
function applyOsdSeed(bf: Betaflight): void {
  bf.cliEnter();
  for (const cmd of OSD_SEED_COMMANDS) bf.cliCommand(cmd);
  bf.cliCommand('save', 500);
}

/** Reassert settings required by the host protocol without wiping user config. */
function repairHostRequiredConfig(bf: Betaflight): void {
  bf.cliEnter();
  bf.cliCommand(HOST_ARM_AUX);
  bf.cliCommand(HOST_TURTLE_AUX);
  bf.cliCommand('set small_angle = 180');
  bf.cliCommand('set battery_meter = ADC');
  bf.cliCommand('set current_meter = ADC');
  bf.cliCommand('set ibata_scale = 100');
  bf.cliCommand('save', 500);
}

async function bootFC(): Promise<Betaflight> {
  const bfUrl = new URL('/bf/bf_sitl.mjs', self.location.origin).href;
  const factory = (await import(/* @vite-ignore */ bfUrl)).default;
  const savedEeprom = await idbGet(EEPROM_KEY).catch(() => undefined);
  const bf = await Betaflight.create(factory, {
    eeprom: savedEeprom,
    onPrint: () => {},
    onPrintErr: (t: string) => console.warn('[bf!]', t),
  });

  // level, still state for gyro calibration
  bf.state.fill(0);
  bf.state[StateIndex.ACC_Z] = -9.81;
  bf.state[StateIndex.QUAT_W] = 1;
  bf.state[StateIndex.BARO_PA] = 101325;
  bf.rc.fill(1000);
  bf.rc[0] = bf.rc[1] = bf.rc[3] = 1500;
  bf.rcFrame();
  bf.run(4000); // boot + gyro cal

  if (!savedEeprom) {
    post({ type: 'status', text: 'first boot: applying default sim config' });
    applyDefaultSimConfig(bf);
    bf.run(2000);
    await idbSet(EEPROM_KEY, bf.readEeprom());
    await idbSetValue(OSD_SEED_KEY, 1);
  } else {
    // Persisted EEPROM predates or may have lost the required ARM range. Do
    // not bump the seed (that wipes user config); repair only host-owned keys.
    repairHostRequiredConfig(bf);
    bf.run(6000); // complete reboot grace before declaring the sim ready
    if (!(await idbGetValue<number>(OSD_SEED_KEY).catch(() => undefined))) {
      post({ type: 'status', text: 'enabling Betaflight OSD (one-time layout seed)' });
      applyOsdSeed(bf);
      bf.run(6000);
      await idbSetValue(OSD_SEED_KEY, 1);
    }
    await idbSet(EEPROM_KEY, bf.readEeprom());
  }
  return bf;
}

function initializeStill(bf: Betaflight): void {
  bf.state.fill(0);
  bf.state[StateIndex.ACC_Z] = -9.81;
  bf.state[StateIndex.QUAT_W] = 1;
  bf.state[StateIndex.BARO_PA] = 101325;
  bf.rc.fill(1000);
  bf.rc[0] = bf.rc[1] = bf.rc[3] = 1500;
  bf.rcFrame();
  bf.run(4000);
}

// ---------------- CLI passthrough (diff paste box, debug console) ----------------

function runCliTextOn(bf: Betaflight, text: string): string {
  let out = bf.cliEnter();
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    out += bf.cliCommand(line, 60);
  }
  out += bf.cliCommand('exit', 400);
  return out;
}

function runCliText(text: string): string {
  if (!loop) return 'FC not ready';
  const bf = loop.bf;
  if (text.trim() === 'rcprobe') {
    return JSON.stringify({
      rcIn: [...bf.rc.slice(0, 5)],
      rcCommand: [0, 1, 2, 3].map((i) => Math.round(bf.rcCommand(i))),
      armed: bf.armed,
      flags: bf.armingDisableFlags.toString(16),
    });
  }
  const out = runCliTextOn(bf, text);
  void idbSet(EEPROM_KEY, bf.readEeprom());
  return out;
}

// v2 adds the current dynamic-notch/simplified-D field names. Old snapshots
// can contain missing keys that serialize as `set name = undefined`.
const tuneKey = (id: AircraftProfileId): string => `fc-tune-v2:${id}`;

function isCompleteTuneSnapshot(value: unknown): value is FcTuneSnapshot {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as FcTuneSnapshot;
  return FC_TUNE_SETTING_NAMES.every(
    (name) => candidate[name] !== undefined && candidate[name] !== null && candidate[name] !== '',
  );
}

function captureFcTune(bf = loop?.bf): FcTuneSnapshot {
  if (!bf) return {};
  let output = bf.cliEnter();
  for (const name of FC_TUNE_SETTING_NAMES) output += bf.cliCommand(`get ${name}`, 30);
  output += bf.cliCommand('exit', 400);
  const snapshot: FcTuneSnapshot = {};
  for (const name of FC_TUNE_SETTING_NAMES) {
    const match = output.match(new RegExp(`(?:^|\\n)${name} = ([^\\r\\n]+)`));
    if (match) snapshot[name] = match[1].trim();
  }
  if (Object.keys(snapshot).length !== FC_TUNE_SETTING_NAMES.length) {
    throw new Error(`FC tune capture incomplete (${Object.keys(snapshot).length}/${FC_TUNE_SETTING_NAMES.length})`);
  }
  return snapshot;
}

function applyAircraftFcConfig(bf: Betaflight, id: AircraftProfileId, tune: FcTuneSnapshot): void {
  const output = runCliTextOn(
    bf,
    [
      ...FC_TUNE_SETTING_NAMES.map((name) => `set ${name} = ${tune[name]}`),
      HOST_ARM_AUX,
      HOST_TURTLE_AUX,
      ...aircraftFcConfigCommands(id),
      'save',
    ].join('\n'),
  );
  if (output.includes('###ERROR')) throw new Error(`FC rejected ${AIRCRAFT_PROFILES[id].label} tune`);
}

async function bootFlightControllerPool(): Promise<Map<AircraftProfileId, Betaflight>> {
  post({ type: 'status', text: 'warming native flight controllers for instant model switching' });
  const primary = await bootFC();
  const primaryEeprom = primary.readEeprom();
  const bfUrl = new URL('/bf/bf_sitl.mjs', self.location.origin).href;
  const factory = (await import(/* @vite-ignore */ bfUrl)).default;
  const inheritedTune = captureFcTune(primary);
  const controllers = new Map<AircraftProfileId, Betaflight>();

  for (const profile of AIRCRAFT_PROFILE_LIST) {
    const controller = profile.id === 'justin-5'
      ? primary
      : await Betaflight.create(factory, {
        eeprom: primaryEeprom,
        onPrint: () => {},
        onPrintErr: (t: string) => console.warn(`[bf:${profile.id}!]`, t),
      });
    if (controller !== primary) initializeStill(controller);

    let tune = await idbGetValue<FcTuneSnapshot>(tuneKey(profile.id)).catch(() => undefined);
    let source = 'saved';
    if (!isCompleteTuneSnapshot(tune)) {
      tune = profile.fcTuneSeed ? { ...profile.fcTuneSeed } : { ...inheritedTune };
      source = profile.fcTuneSeed ? 'official' : 'inherited';
      await idbSetValue(tuneKey(profile.id), tune);
    }
    applyAircraftFcConfig(controller, profile.id, tune);
    controller.run(6000);
    controllers.set(profile.id, controller);
    controllerTuneSources.set(profile.id, source);
  }
  await idbSet(EEPROM_KEY, primary.readEeprom());
  return controllers;
}

// ---------------- real-time loop ----------------

let lastWall = 0;
let telemAccumUs = 0;
let statSteps = 0;
let statWindowStart = 0;
let physHzAchieved = 0;
let armedPrev = false;

// session telemetry accumulators (for the tuning bridge)
const session = {
  startUs: 0,
  minVbat: 99,
  maxSpeed: 0,
  maxRpm: 0,
  maxCurrent: 0,
  crashes: 0,
  throttleSamplesNearHover: [] as number[],
};

function resetSessionStats(): void {
  session.startUs = loop ? loop.virtualUs : 0;
  session.minVbat = 99;
  session.maxSpeed = 0;
  session.maxRpm = 0;
  session.maxCurrent = 0;
  session.crashes = 0;
  session.throttleSamplesNearHover = [];
}

function placeOnRaceGrid(slot = 0): void {
  if (!loop || !raceDefinition) return;
  const poses = deriveStartGridPoses(raceDefinition, raceStartGrid);
  const pose = poses[Math.max(0, Math.min(poses.length - 1, slot))];
  loop.quad.reset(0.05);
  const q = loop.quad.s;
  q.position[0] = -pose.position[2];
  q.position[1] = pose.position[0];
  q.position[2] = -pose.position[1];
  const nedYaw = -pose.yaw;
  q.quat[0] = Math.cos(nedYaw / 2);
  q.quat[1] = q.quat[2] = 0;
  q.quat[3] = Math.sin(nedYaw / 2);
}

function placeAtPracticeReset(): void {
  if (!loop || !practiceReset) return;
  loop.quad.resetAt(practiceReset.north, practiceReset.east, practiceReset.yaw);
}

function activeDefinitionForMode(): RaceDefinition | null {
  if (!raceDefinition) return null;
  return {
    ...raceDefinition,
    laps: raceMode === 'practice' || raceMode === 'qualifying' ? 9_999 : raceDefinition.laps,
    checkpoints: raceDefinition.checkpoints,
  };
}

function postRaceConfig(): void {
  post({
    type: 'race-config', enabled: Boolean(raceDefinition), authored: Boolean(sourceAuthoredRace),
    trackId: raceTrackId, name: raceDefinition?.name, laps: raceDefinition?.laps,
    checkpoints: raceDefinition?.checkpoints.length ?? 0, startSlots: raceStartGrid.slots,
  });
}

async function rebuildTerrainAndCourse(): Promise<boolean> {
  if (!loop) return false;
  const generation = ++worldGeneration;
  const adjusted = conformCourseToTerrain(sourceCourse, terrainField);
  const { initCollision } = await import('../physics/collision');
  const collision = await initCollision(adjusted);
  if (generation !== worldGeneration || !loop) return false;
  loop.quad.setTerrain(terrainField);
  loop.quad.setCollisionWorld(collision);
  raceDefinition = sourceAuthoredRace
    ? definitionFromAuthoredRace(adjusted, sourceAuthoredRace, sourceTrackName)
    : deriveRaceDefinition(adjusted, sourceTrackName);
  raceTracker.setDefinition(activeDefinitionForMode());
  countdown = null; qualifyingEndUs = 0; raceSessionRunning = false;
  if (!raceDefinition) raceEnabled = false;
  postRaceConfig();
  return true;
}

function cancelStandingStart(text: string, falseStart = false): void {
  countdown = null;
  raceSessionRunning = false;
  raceTracker.reset();
  placeOnRaceGrid(raceGridSlot);
  post({ type: falseStart ? 'race-false-start' : 'race-countdown-cancelled', text });
}

function updateRaceSessionAfterStep(): void {
  if (!loop) return;
  const armed = loop.fcPowered && loop.bf.armed;
  if (countdown) {
    if (!armed) {
      cancelStandingStart('start cancelled — arm switch went low');
    } else if ((raceMode === 'race' || raceMode === 'time-trial') && raceDefinition
      && checkpointProgressNed(loop.quad.s.position, raceDefinition.checkpoints[0]) > 0.08) {
      cancelStandingStart('FALSE START — reset to grid and try again', true);
    } else if (loop.virtualUs >= countdown.goUs) {
      const goUs = countdown.goUs;
      countdown = null;
      raceSessionRunning = true;
      if (raceMode === 'race' || raceMode === 'time-trial') {
        raceTracker.beginAt(goUs);
      } else if (raceMode === 'qualifying') {
        qualifyingEndUs = goUs + QUALIFYING_DURATION_US;
        post({ type: 'race-session-started', mode: raceMode, atUs: goUs, endUs: qualifyingEndUs });
      }
    } else {
      const remaining = Math.ceil((countdown.goUs - loop.virtualUs) / 1_000_000);
      if (remaining <= countdown.nextCount) {
        post({ type: 'race-countdown', count: countdown.nextCount });
        countdown.nextCount--;
      }
    }
  }

  if (!countdown && raceSessionRunning && !armed) {
    raceSessionRunning = false;
    qualifyingEndUs = 0;
    raceTracker.stop();
    post({
      type: 'race-session-ended', mode: raceMode,
      status: raceMode === 'race' || raceMode === 'time-trial' ? 'dnf' : 'timed',
      atUs: loop.virtualUs,
    });
  }

  raceTracker.update(loop.quad.s.position, loop.virtualUs,
    raceEnabled && armed && raceSessionRunning);

  if (raceMode === 'qualifying' && qualifyingEndUs > 0 && loop.virtualUs >= qualifyingEndUs) {
    qualifyingEndUs = 0;
    raceSessionRunning = false;
    raceTracker.stop();
    post({ type: 'race-session-ended', mode: raceMode, status: 'timed', atUs: loop.virtualUs });
  }
}

function sessionSummary(): object {
  const hover = session.throttleSamplesNearHover;
  const hoverThrottle =
    hover.length > 20 ? hover.reduce((a, b) => a + b, 0) / hover.length : null;
  return {
    at: new Date().toISOString(),
    aircraftProfileId: activeProfileId,
    durationS: loop ? (loop.virtualUs - session.startUs) / 1e6 : 0,
    params,
    minVbat: session.minVbat,
    maxSpeedMs: session.maxSpeed,
    maxRpm: session.maxRpm,
    maxCurrentA: session.maxCurrent,
    crashes: session.crashes,
    hoverThrottlePct: hoverThrottle,
  };
}

function emitBlackboxChunk(final = false): void {
  if (!loop || blackboxStreamError) return;
  try {
    const packet = liveBlackbox.poll(activeProfileId, loop.bf, final);
    if (!packet) return;
    post({
      type: 'blackbox-stream',
      ...packet,
      data: packet.data.buffer,
    });
  } catch (error) {
    blackboxStreamError = true;
    post({ type: 'status', text: `Blackbox stream paused: ${String(error)}` });
  }
}

function tick(): void {
  if (!loop || !ctrl) return;
  const now = performance.now();
  let wallDtMs = now - lastWall;
  lastWall = now;
  if (wallDtMs > 50) wallDtMs = 50; // stall clamp: sim slows instead of spiraling

  // params hot-apply between macro ticks
  if (pendingParams) {
    params = pendingParams;
    pendingParams = null;
    if (pendingAircraftTransition) loop.applyAircraftParams(params);
    else loop.applyParams(params);
    pendingAircraftTransition = false;
  }
  if (pendingAircraftReset) {
    loop.quad.reset(0.05);
    raceTracker.reset();
    resetSessionStats();
    pendingAircraftReset = false;
  }

  // RC in
  rcReader.read(() => {
    for (let i = 0; i < RC_CHANNELS; i++) rcScratch[i] = rcReader.payloadF32[i];
  });
  loop.setRCChannels(rcScratch);

  // reset request
  if (Atomics.load(ctrl, CTRL_I32.RESET_REQUEST) === 1) {
    if (raceEnabled) placeOnRaceGrid(raceGridSlot);
    else if (practiceReset) placeAtPracticeReset();
    else loop.quad.reset(0.05);
    raceTracker.reset();
    Atomics.store(ctrl, CTRL_I32.RESET_REQUEST, 0);
  }

  // fixed-timestep accumulator
  const steps = Math.round((wallDtMs / 1000) * params.physicsRateHz);
  for (let i = 0; i < steps; i++) {
    loop.stepPhysics();
    if (evidenceRecorder && loop.bf.armed) {
      const decimation = Math.max(1, Math.round(params.physicsRateHz / evidenceRecorder.sampleRateHz));
      const warmupSteps = Math.round(params.physicsRateHz * 1.5);
      evidenceArmedStepCounter++;
      if (evidenceArmedStepCounter > warmupSteps && evidenceStepCounter++ % decimation === 0) {
        if (evidenceStepCounter === 1) evidenceStartUs = loop.virtualUs;
        const q = loop.quad;
        const bf = loop.bf;
        evidenceRecorder.record({
          timeS: (loop.virtualUs - evidenceStartUs) / 1e6,
          gyroInput: loop.gyroInput,
          gyroPrefilter: [bf.gyroPrefilter(0), bf.gyroPrefilter(1), bf.gyroPrefilter(2)],
          gyroPostfilter: [bf.gyroPostfilter(0), bf.gyroPostfilter(1), bf.gyroPostfilter(2)],
          analyticVibration: loop.analyticVibration,
          motorCommand: bf.motors.subarray(0, 4),
          motorRpm: [
            q.s.motorOmega[0] * 60 / (2 * Math.PI), q.s.motorOmega[1] * 60 / (2 * Math.PI),
            q.s.motorOmega[2] * 60 / (2 * Math.PI), q.s.motorOmega[3] * 60 / (2 * Math.PI),
          ],
          phaseCurrentA: q.phaseCurrentA,
          phaseCurrentClamped: q.phaseCurrentClamped,
          propwashLevel: q.propwashLevel,
          propwashTorqueNm: q.propwashTorqueNm,
          propwashThrustN: q.propwashThrustN,
        });
        if (evidenceRecorder.complete) finishEvidenceTrace();
      }
    }
    updateRaceSessionAfterStep();
    Atomics.add(ctrl, CTRL_I32.PHYS_STEP_COUNT, 1);
  }
  statSteps += steps;
  telemAccumUs += steps * (1e6 / params.physicsRateHz);
  // achieved physics rate over a rolling ~1 s wall window
  if (statWindowStart === 0) statWindowStart = now;
  if (now - statWindowStart >= 1000) {
    physHzAchieved = (statSteps * 1000) / (now - statWindowStart);
    statSteps = 0;
    statWindowStart = now;
  }

  const q = loop.quad.s;

  let grassSnagMask = 0;
  for (let i = 0; i < 4; i++) if (q.grassSnagged[i]) grassSnagMask |= 1 << i;
  if (grassSnagMask !== grassSnagMaskPrev) {
    const motors = [0, 1, 2, 3].filter((i) => grassSnagMask & (1 << i)).map((i) => i + 1);
    post({
      type: 'status',
      text: grassSnagMask
        ? `grass snag: motor${motors.length > 1 ? 's' : ''} ${motors.join(', ')} — disarm, T turtle, re-arm + stick`
        : 'props clear',
    });
    grassSnagMaskPrev = grassSnagMask;
  }

  for (let i = 0; i < 4; i++) {
    const bend = q.propBend[i];
    if (Math.abs(bend - propBendPrev[i]) >= 0.02 || q.propBound[i] !== propBoundPrev[i]
      || q.propBladesMissing[i] !== propBladesMissingPrev[i]
      || Math.abs(q.propChunkLoss[i] - propChunkLossPrev[i]) >= 0.02
      || Math.abs(q.propCrumple[i] - propCrumplePrev[i]) >= 0.02
      || Math.abs(q.armDelamination[i] - armDelaminationPrev[i]) >= 0.02) {
      const direction = bend < 0 ? 'down' : 'up/twisted';
      post({
        type: 'status',
        text: q.armDelamination[i] > 0.01
          ? `arm ${i + 1} delaminated ${Math.round(q.armDelamination[i] * 100)}% — resonant vibration`
          : q.propBladesMissing[i]
          ? `prop ${i + 1} snapped ${q.propBladesMissing[i]} blade — severe imbalance`
          : q.propChunkLoss[i] > 0.01
          ? `prop ${i + 1} shattered — ${Math.round(q.propChunkLoss[i] * 100)}% of one blade lost`
          : q.propCrumple[i] > 0.01
          ? `prop ${i + 1} crumpled ${Math.round(q.propCrumple[i] * 100)}%`
          : Math.abs(bend) < 0.01
          ? 'props replaced — damage clear'
          : q.propBound[i]
          ? `prop ${i + 1} bound against arm — reset to replace`
          : `prop ${i + 1} bent ${direction} ${Math.round(Math.abs(bend) * 100)}%`,
      });
      propBendPrev[i] = bend;
      propBoundPrev[i] = q.propBound[i];
      propBladesMissingPrev[i] = q.propBladesMissing[i];
      propChunkLossPrev[i] = q.propChunkLoss[i];
      propCrumplePrev[i] = q.propCrumple[i];
      armDelaminationPrev[i] = q.armDelamination[i];
    }
  }

  // session accumulators
  const speed = Math.hypot(q.velocity[0], q.velocity[1], q.velocity[2]);
  session.minVbat = Math.min(session.minVbat, q.batteryVterm);
  session.maxSpeed = Math.max(session.maxSpeed, speed);
  session.maxCurrent = Math.max(session.maxCurrent, q.batteryCurrentLp);
  for (let i = 0; i < 4; i++) {
    session.maxRpm = Math.max(session.maxRpm, (q.motorOmega[i] * 60) / (2 * Math.PI));
  }
  if (loop.fcPowered && loop.bf.armed && Math.abs(q.velocity[2]) < 0.3 && -q.position[2] > 0.5) {
    if (session.throttleSamplesNearHover.length < 5000) {
      session.throttleSamplesNearHover.push((loop.bf.rc[2] - 1000) / 10);
    }
  }

  // pose out (every macro tick)
  poseWriter.write(() => {
    const p = poseWriter.payloadF64;
    p[POSE_F64.T_VIRTUAL_US] = loop!.virtualUs;
    p[POSE_F64.POS_N] = q.position[0];
    p[POSE_F64.POS_E] = q.position[1];
    p[POSE_F64.POS_D] = q.position[2];
    p[POSE_F64.QUAT_W] = q.quat[0];
    p[POSE_F64.QUAT_X] = q.quat[1];
    p[POSE_F64.QUAT_Y] = q.quat[2];
    p[POSE_F64.QUAT_Z] = q.quat[3];
    p[POSE_F64.VEL_N] = q.velocity[0];
    p[POSE_F64.VEL_E] = q.velocity[1];
    p[POSE_F64.VEL_D] = q.velocity[2];
    p[POSE_F64.OMEGA_X] = q.omega[0];
    p[POSE_F64.OMEGA_Y] = q.omega[1];
    p[POSE_F64.OMEGA_Z] = q.omega[2];
    p[POSE_F64.CAMERA_SHAKE_X] = loop!.cameraShakeAngle[0];
    p[POSE_F64.CAMERA_SHAKE_Y] = loop!.cameraShakeAngle[1];
    p[POSE_F64.CAMERA_SHAKE_Z] = loop!.cameraShakeAngle[2];
    p[POSE_F64.LENS_CRACK] = q.lensCrackSeverity;
    p[POSE_F64.CAMERA_DEFOCUS] = q.cameraDefocus;
    p[POSE_F64.LENS_CRACK_UV_X] = q.lensCrackUvX;
    p[POSE_F64.LENS_CRACK_UV_Y] = q.lensCrackUvY;
    p[POSE_F64.LENS_CRACK_PATTERN] = q.lensCrackPattern;
  });

  // A browned-out FC's memory still reads "armed"; the aircraft is not.
  Atomics.store(ctrl, CTRL_I32.ARMED, loop.fcPowered && loop.bf.armed ? 1 : 0);
  Atomics.store(ctrl, CTRL_I32.CRASHED, q.crashed ? 1 : 0);
  Atomics.store(ctrl, CTRL_I32.FC_REBOOTS, loop.bf.rebootCount);

  if (loop.fcPowered !== fcPoweredPrev) {
    fcPoweredPrev = loop.fcPowered;
    post({
      type: 'status',
      text: loop.fcPowered
        ? 'FC power restored — flight controller rebooting'
        : 'FC BROWNOUT — pack collapsed below the regulator dropout',
    });
    if (!loop.fcPowered) {
      // the OSD chip lost power with the FC: blank the goggle overlay
      osdWriter.write(() => {
        osdWriter.payloadU32[0] = 0xffffffff;
        osdWriter.payloadU32[1] = (loop!.bf.osdRows << 8) | loop!.bf.osdCols;
        osdWriter.payloadU8.fill(0x20, 8);
      });
      osdFramePrev = -1; // republish the firmware grid on power-up
    }
  }

  // OSD grid out — only when the firmware actually changed a cell
  const osdFrame = loop.fcPowered ? loop.bf.osdFrame : osdFramePrev;
  if (osdFrame !== osdFramePrev) {
    osdFramePrev = osdFrame;
    const grid = loop.bf.osdGrid();
    const rows = loop.bf.osdRows;
    const cols = loop.bf.osdCols;
    osdWriter.write(() => {
      osdWriter.payloadU32[0] = osdFrame;
      osdWriter.payloadU32[1] = (rows << 8) | cols;
      osdWriter.payloadU8.set(grid, 8);
    });
  }

  // crash bookkeeping (rising edge)
  if (q.crashed && !crashedPrev) session.crashes++;
  crashedPrev = q.crashed;

  // telemetry out at ~20 Hz
  if (telemAccumUs >= 50_000) {
    telemAccumUs = 0;
    telemWriter.write(() => {
      const t = telemWriter.payloadF32;
      t[TELEM_F32.PHYS_HZ] = physHzAchieved;
      t[TELEM_F32.REALTIME_FACTOR] = physHzAchieved / params.physicsRateHz;
      t[TELEM_F32.VBAT] = q.batteryVterm;
      t[TELEM_F32.SOC] = Math.max(0, q.batterySoC); // over-discharge shows as 0%
      t[TELEM_F32.CURRENT] = q.batteryCurrentLp;
      t[TELEM_F32.MAH] = q.mahDrawn;
      for (let i = 0; i < 4; i++) {
        t[TELEM_F32.RPM_0 + i] = (q.motorOmega[i] * 60) / (2 * Math.PI);
        t[TELEM_F32.MOTOR_0 + i] = loop!.bf.motors[i];
      }
      t[TELEM_F32.SPEED] = speed;
      t[TELEM_F32.ALTITUDE] = -q.position[2]
        - terrainField.heightAtWorld(q.position[1], -q.position[0]);
      t[TELEM_F32.ARMING_FLAGS] = loop!.bf.armingDisableFlags;
      t[TELEM_F32.FC_VBAT] = loop!.bf.batteryVoltageCentiVolts / 100;
      t[TELEM_F32.FC_CURRENT] = loop!.bf.batteryCurrentCentiAmps / 100;
      t[TELEM_F32.FC_MAH] = loop!.bf.batteryMahDrawn;
      t[TELEM_F32.FC_BATTERY_STATE] = loop!.bf.batteryState;
    });
  }

  // disarm edge → emit tuning session summary
  const armedNow = loop.fcPowered && loop.bf.armed;
  if (!armedPrev && armedNow) {
    liveBlackbox.begin(activeProfileId);
    blackboxNextPollMs = 0;
    blackboxStreamError = false;
  }
  if (armedNow && now >= blackboxNextPollMs) {
    emitBlackboxChunk();
    blackboxNextPollMs = now + 250;
  }
  if (armedPrev && !armedNow) {
    emitBlackboxChunk(true);
    post({ type: 'telemetry-session', summary: sessionSummary() });
    void idbSet(EEPROM_KEY, loop.bf.readEeprom());
    resetSessionStats();
  }
  armedPrev = armedNow;
}

let crashedPrev = false;
let grassSnagMaskPrev = 0;
const propBendPrev = new Float64Array(4);
const propBoundPrev = [false, false, false, false];
const propBladesMissingPrev = new Uint8Array(4);
const propChunkLossPrev = new Float64Array(4);
const propCrumplePrev = new Float64Array(4);
const armDelaminationPrev = new Float64Array(4);
let flyableDamagePattern = 0;
let timer: ReturnType<typeof setInterval> | null = null;

self.onmessage = async (e: MessageEvent) => {
  const msg = e.data;
  if (msg?.type === 'init' && msg.sab instanceof SharedArrayBuffer) {
    ctrl = new Int32Array(msg.sab, REGION.CONTROL.byteOffset, 16);
    rcReader = new SeqlockReader(msg.sab, REGION.RC_INPUT.byteOffset, REGION.RC_INPUT.byteLength);
    poseWriter = new SeqlockWriter(msg.sab, REGION.POSE.byteOffset, REGION.POSE.byteLength);
    telemWriter = new SeqlockWriter(
      msg.sab,
      REGION.TELEMETRY.byteOffset,
      REGION.TELEMETRY.byteLength,
    );
    osdWriter = new SeqlockWriter(msg.sab, REGION.OSD.byteOffset, REGION.OSD.byteLength);
    Atomics.store(ctrl, CTRL_I32.RUN, 1);
    try {
      const controllers = await bootFlightControllerPool();
      const primary = controllers.get('justin-5');
      if (!primary) throw new Error('primary flight controller failed to boot');
      loop = new SimLoop(primary, params, 'justin-5');
      for (const [id, controller] of controllers) {
        if (id !== 'justin-5') loop.addFlightController(id, controller);
      }
      loop.quad.crashEnabled = crashEnabled;
      loop.quad.setDamagePolicy(damagePolicy);
      loop.quad.setTerrain(terrainField);
      loop.quad.setWindSettings(windSettings);
      loop.quad.setBatteryMode(batteryMode);
      // Course-object collision (Rapier). Failure must not brick the sim:
      // catch, report, and fly with ground-plane-only physics.
      try {
        const { initCollision } = await import('../physics/collision');
        loop.quad.setCollisionWorld(await initCollision(conformCourseToTerrain(sourceCourse, terrainField)));
      } catch (err) {
        post({
          type: 'status',
          text: `course collision unavailable (flying without): ${String(err)}`,
        });
        console.warn('[collision]', err);
      }
      loop.quad.reset(0.05);
      resetSessionStats();
      lastWall = performance.now();
      timer = setInterval(tick, 4);
      post({ type: 'sim-ready' });
      post({ type: 'status', text: `${loop.flightControllerCount} native flight controllers ready` });
      postRaceConfig();
    } catch (err) {
      post({ type: 'sim-error', error: String(err) });
      console.error(err);
    }
  } else if (msg?.type === 'params' && msg.params) {
    tuningOverrides = msg.params as Partial<PhysicsParams>;
    pendingParams = resolveAircraftParams(activeProfileId, tuningOverrides);
    post({ type: 'params-applied', changed: msg.changed ?? [] });
  } else if (msg?.type === 'physics-evidence-trace-start' && loop) {
    const durationMs = Math.max(1_000, Math.min(Number(msg.durationMs) || 10_000, 12_000));
    evidenceRecorder = new PhysicsEvidenceTraceRecorder(1_000, durationMs);
    evidenceStartUs = loop.virtualUs;
    evidenceStepCounter = 0;
    evidenceArmedStepCounter = 0;
    post({ type: 'physics-evidence-trace-started', sampleRateHz: 1_000, durationMs, armedWarmupMs: 1_500 });
  } else if (msg?.type === 'physics-evidence-trace-stop') {
    finishEvidenceTrace();
  } else if (msg?.type === 'aircraft-profile' && isAircraftProfileId(msg.id)) {
    const nextProfileId: AircraftProfileId = msg.id;
    const previousProfileId = activeProfileId;
    let tuneSource = controllerTuneSources.get(nextProfileId) ?? 'retained';
    const seamless = msg.preserveFlight === true;
    try {
      if (msg.applyFc === true && loop && previousProfileId !== nextProfileId) {
        const previousTune = captureFcTune(loop.bf);
        await idbSetValue(tuneKey(previousProfileId), previousTune);
      }
      if (loop && !loop.activateFlightController(nextProfileId)) {
        throw new Error(`flight controller not ready: ${nextProfileId}`);
      }
    } catch (err) {
      post({
        type: 'aircraft-profile-error',
        error: String(err),
        activeId: activeProfileId,
        activeLabel: AIRCRAFT_PROFILES[activeProfileId].label,
        mass: params.mass,
      });
      return;
    }
    activeProfileId = nextProfileId;
    pendingParams = resolveAircraftParams(activeProfileId, tuningOverrides);
    pendingAircraftTransition = seamless;
    pendingAircraftReset = !seamless;
    post({
      type: 'aircraft-profile-applied',
      id: activeProfileId,
      label: AIRCRAFT_PROFILES[activeProfileId].label,
      mass: pendingParams.mass,
      rebooting: false,
      seamless,
      tuneSource,
    });
  } else if (msg?.type === 'crash-mode' && typeof msg.enabled === 'boolean') {
    crashEnabled = msg.enabled;
    if (loop) loop.quad.crashEnabled = crashEnabled;
    post({
      type: 'status',
      text: msg.enabled ? 'crashing enabled' : 'debug bounce mode — motor kill disabled',
    });
  } else if (msg?.type === 'damage-policy') {
    damagePolicy = sanitizeDamagePolicy(msg.policy);
    loop?.quad.setDamagePolicy(damagePolicy);
    post({ type: 'damage-policy-applied', policy: damagePolicy });
  } else if (msg?.type === 'practice-reset-set' && loop) {
    if (loop.bf.armed || raceEnabled) {
      post({ type: 'practice-reset', active: Boolean(practiceReset), text: 'disarm and leave race timing before setting a practice reset' });
    } else {
      const q = loop.quad.s.quat;
      const yaw = Math.atan2(2 * (q[0] * q[3] + q[1] * q[2]), 1 - 2 * (q[2] * q[2] + q[3] * q[3]));
      practiceReset = { north: loop.quad.s.position[0], east: loop.quad.s.position[1], yaw };
      post({ type: 'practice-reset', active: true, text: 'practice reset saved — R returns here level' });
    }
  } else if (msg?.type === 'practice-reset-clear') {
    practiceReset = null;
    post({ type: 'practice-reset', active: false, text: 'practice reset cleared' });
  } else if (msg?.type === 'terrain-settings' && loop) {
    terrainSettings = sanitizeTerrainSettings(msg.settings);
    terrainField = new TerrainField(terrainSettings);
    practiceReset = null;
    if (await rebuildTerrainAndCourse()) {
      loop.quad.reset(0.05);
      resetSessionStats();
      post({ type: 'terrain-applied', settings: terrainSettings });
    }
  } else if (msg?.type === 'wind-settings' && loop) {
    windSettings = sanitizeWindSettings(msg.settings);
    loop.quad.setWindSettings(windSettings);
    post({ type: 'wind-applied', settings: windSettings });
  } else if (msg?.type === 'battery-mode' && loop) {
    batteryMode = sanitizeBatteryMode(msg.mode);
    loop.quad.setBatteryMode(batteryMode);
    post({ type: 'battery-mode-applied', mode: batteryMode });
  } else if (msg?.type === 'race-enabled' && typeof msg.enabled === 'boolean') {
    if (['practice', 'qualifying', 'time-trial', 'race'].includes(msg.mode)) raceMode = msg.mode as RaceMode;
    raceGridSlot = Number.isInteger(msg.gridSlot) ? Math.max(0, Math.min(15, msg.gridSlot)) : 0;
    if (!msg.enabled && raceSessionRunning) {
      post({
        type: 'race-session-ended', mode: raceMode,
        status: raceMode === 'practice' || raceMode === 'qualifying' ? 'timed' : 'dnf',
        atUs: loop?.virtualUs ?? 0,
      });
    }
    raceEnabled = msg.enabled && Boolean(raceDefinition);
    countdown = null; qualifyingEndUs = 0;
    raceSessionRunning = raceEnabled && (raceMode === 'practice' || raceMode === 'qualifying');
    raceTracker.setDefinition(activeDefinitionForMode());
    if (raceEnabled) placeOnRaceGrid(raceGridSlot);
    post({
      type: 'race-status', enabled: raceEnabled, mode: raceMode, gridSlot: raceGridSlot,
      text: !raceEnabled ? 'race timing off'
        : raceMode === 'practice' || raceMode === 'qualifying'
          ? `${raceMode} ready — arm and cross start / finish`
          : `${raceMode === 'race' ? 'race' : 'time trial'} grid ready — arm, then press START`,
    });
  } else if (msg?.type === 'race-countdown-start' && loop) {
    if (!raceEnabled || (raceMode !== 'race' && raceMode !== 'time-trial')) {
      post({ type: 'race-countdown-cancelled', text: 'select Race or Time Trial mode first' });
    } else if (!loop.bf.armed) {
      post({ type: 'race-countdown-cancelled', text: 'arm before starting the countdown' });
    } else if (!countdown && !raceSessionRunning) {
      countdown = { goUs: loop.virtualUs + 3_000_000, nextCount: 2 };
      raceTracker.reset();
      post({ type: 'race-countdown', count: 3 });
    }
  } else if (msg?.type === 'race-countdown-scheduled' && loop && Number.isFinite(msg.delayMs)) {
    if (!raceEnabled) {
      post({ type: 'race-countdown-cancelled', text: 'multiplayer timing is not ready' });
    } else if (!loop.bf.armed) {
      post({ type: 'race-countdown-cancelled', text: 'arm before the scheduled start' });
    } else if (!countdown && !raceSessionRunning) {
      const delayUs = Math.round(Math.max(3_000, Math.min(15_000, msg.delayMs)) * 1_000);
      countdown = { goUs: loop.virtualUs + delayUs, nextCount: 3 };
      raceTracker.reset();
      post({ type: 'race-countdown-scheduled', goUs: countdown.goUs });
    } else if (!countdown && (raceMode === 'practice' || raceMode === 'qualifying')) {
      raceSessionRunning = false;
      qualifyingEndUs = 0;
      const delayUs = Math.round(Math.max(3_000, Math.min(15_000, msg.delayMs)) * 1_000);
      countdown = { goUs: loop.virtualUs + delayUs, nextCount: 3 };
      raceTracker.reset();
      post({ type: 'race-countdown-scheduled', goUs: countdown.goUs });
    }
  } else if (msg?.type === 'impact-playback' && loop
    && ['forward', 'lateral', 'diagonal'].includes(msg.direction)) {
    const q = loop.quad.s;
    loop.quad.reset(0.3);
    const component = msg.direction === 'diagonal' ? 12 / Math.SQRT2 : 12;
    q.velocity[0] = msg.direction === 'lateral' ? 0 : component;
    q.velocity[1] = msg.direction === 'forward' ? 0 : component;
    q.velocity[2] = 3;
    post({ type: 'status', text: `impact playback: ${msg.direction}` });
  } else if (msg?.type === 'prop-damage-playback' && loop && damagePolicy.enabled
    && Number.isInteger(msg.motor) && msg.motor >= 0 && msg.motor < 4) {
    const q = loop.quad.s;
    if (typeof msg.bend === 'number') q.propBend[msg.motor] = Math.max(-1, Math.min(1, msg.bend));
    if (typeof msg.crumple === 'number') q.propCrumple[msg.motor] = Math.max(0, Math.min(1, msg.crumple));
    if (typeof msg.armDelamination === 'number') {
      q.armDelamination[msg.motor] = Math.max(0, Math.min(1, msg.armDelamination));
    }
    if (Number.isInteger(msg.bladesMissing)) {
      q.propBladesMissing[msg.motor] = Math.max(0, Math.min(params.propBladeCount - 1, msg.bladesMissing));
    }
    q.propBound[msg.motor] = q.propBend[msg.motor] <= -params.propBindBend;
    post({
      type: 'status',
      text: q.armDelamination[msg.motor] > 0.01
        ? `debug: arm ${msg.motor + 1} delaminated ${Math.round(q.armDelamination[msg.motor] * 100)}%`
        : q.propBladesMissing[msg.motor]
        ? `debug: prop ${msg.motor + 1} missing ${q.propBladesMissing[msg.motor]} blade`
        : q.propCrumple[msg.motor] > 0
        ? `debug: prop ${msg.motor + 1} crumpled ${Math.round(q.propCrumple[msg.motor] * 100)}%`
        : q.propBound[msg.motor]
        ? `debug: prop ${msg.motor + 1} bound against arm`
        : `debug: prop ${msg.motor + 1} bent ${q.propBend[msg.motor] < 0 ? 'down' : 'up/twisted'}`,
    });
  } else if (msg?.type === 'prop-damage-random-flyable' && loop && damagePolicy.enabled) {
    const q = loop.quad.s;
    flyableDamagePattern++;
    let seed = (0x9e3779b9 ^ Math.imul(flyableDamagePattern, 0x85ebca6b)) >>> 0;
    const next = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), 1 | t);
      t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const summary: string[] = [];
    for (let i = 0; i < 4; i++) {
      // Stay below arm-strike/bind and blade-loss territory. At least one
      // rotor receives noticeable damage; the remaining mix can be subtle.
      const magnitude = i === flyableDamagePattern % 4 ? 0.28 + 0.18 * next() : 0.04 + 0.3 * next();
      q.propBend[i] = (next() < 0.5 ? -1 : 1) * magnitude;
      q.propCrumple[i] = next() < 0.38 ? 0.12 + 0.28 * next() : 0;
      q.armDelamination[i] = next() < 0.32 ? 0.08 + 0.24 * next() : 0;
      q.propBladesMissing[i] = 0;
      q.propChunkLoss[i] = 0;
      q.propBound[i] = false;
      // This action already reports the complete four-prop pattern; sync the
      // edge detectors so four individual notices do not overwrite it.
      propBendPrev[i] = q.propBend[i];
      propCrumplePrev[i] = q.propCrumple[i];
      armDelaminationPrev[i] = q.armDelamination[i];
      propBladesMissingPrev[i] = 0;
      propChunkLossPrev[i] = 0;
      propBoundPrev[i] = false;
      summary.push(`P${i + 1} ${Math.round(q.propBend[i] * 100)}%${q.propCrumple[i] ? `+C${Math.round(q.propCrumple[i] * 100)}` : ''}${q.armDelamination[i] ? `+A${Math.round(q.armDelamination[i] * 100)}` : ''}`);
    }
    post({ type: 'status', text: `flyable prop damage #${flyableDamagePattern}: ${summary.join(' ')}` });
  } else if (msg?.type === 'damage-fixed-playback' && loop && damagePolicy.enabled
    && ['light', 'moderate', 'severe'].includes(msg.level)) {
    const q = loop.quad.s;
    const scale = msg.level === 'light' ? 0.22 : msg.level === 'moderate' ? 0.55 : 1;
    const bend = [0.48, -0.38, 0.22, -0.12];
    const crumple = [0.55, 0.25, 0, 0.12];
    const delam = [0.65, 0.28, 0.08, 0];
    for (let i = 0; i < 4; i++) {
      q.propBend[i] = bend[i] * scale;
      q.propCrumple[i] = crumple[i] * scale;
      q.armDelamination[i] = delam[i] * scale;
      q.propBladesMissing[i] = 0;
      q.propChunkLoss[i] = 0;
      q.propBound[i] = false;
      propBendPrev[i] = q.propBend[i];
      propCrumplePrev[i] = q.propCrumple[i];
      armDelaminationPrev[i] = q.armDelamination[i];
      propBladesMissingPrev[i] = 0;
      propChunkLossPrev[i] = 0;
      propBoundPrev[i] = false;
    }
    post({ type: 'status', text: `fixed ${msg.level} flyable damage — prop + arm resonance` });
  } else if (msg?.type === 'camera-damage-playback' && loop && damagePolicy.enabled && damagePolicy.opticalScale > 0) {
    loop.quad.s.lensCrackSeverity = msg.kind === 'crack' ? 0.72 : loop.quad.s.lensCrackSeverity;
    loop.quad.s.lensCrackUvX = msg.kind === 'crack' ? 0.28 : loop.quad.s.lensCrackUvX;
    loop.quad.s.lensCrackUvY = msg.kind === 'crack' ? 0.66 : loop.quad.s.lensCrackUvY;
    loop.quad.s.lensCrackPattern = msg.kind === 'crack' ? 2 : loop.quad.s.lensCrackPattern;
    loop.quad.s.cameraDefocus = msg.kind === 'defocus' ? 0.62 : loop.quad.s.cameraDefocus;
    post({ type: 'status', text: msg.kind === 'crack' ? 'debug: FPV lens cracked' : 'debug: FPV camera focus shifted' });
  } else if (msg?.type === 'course-update' && loop && Array.isArray(msg.course)) {
    if (!validCourse(msg.course) || (msg.race != null && !validAuthoredRace(msg.race, msg.course))) {
      post({ type: 'status', text: 'track rejected — invalid or over 500 items' });
    } else {
      const authored = msg.race != null && validAuthoredRace(msg.race, msg.course) ? msg.race : null;
    sourceCourse = cloneCourse(msg.course);
    practiceReset = null;
      sourceAuthoredRace = authored;
      sourceTrackName = typeof msg.name === 'string' ? msg.name : 'Custom Race';
      raceStartGrid = authored?.startGrid ?? { slots: 1, spacingM: 1.5, setbackM: 4 };
      raceTrackId = typeof msg.trackId === 'string' && /^[a-zA-Z0-9_-]{6,80}$/.test(msg.trackId)
        ? msg.trackId : 'local-track';
      if (await rebuildTerrainAndCourse()) {
        post({ type: 'status', text: `track applied — ${msg.course.length} objects, visuals/colliders/terrain synced` });
      }
    }
  } else if (msg?.type === 'cli' && typeof msg.text === 'string') {
    const output = runCliText(msg.text);
    post({ type: 'cli-output', output });
  } else if (msg?.type === 'download-blackbox') {
    const log = loop?.bf.readLatestBlackbox() ?? null;
    if (log) {
      post({ type: 'blackbox', name: log.name, data: log.data.buffer });
    } else {
      post({ type: 'status', text: 'no blackbox log yet (arm + fly first)' });
    }
  } else if (msg?.type === 'request-telemetry-session') {
    post({ type: 'telemetry-session', summary: sessionSummary() });
  } else if (msg?.type === 'stop') {
    if (timer) clearInterval(timer);
    Atomics.store(ctrl, CTRL_I32.RUN, 0);
  }
};
