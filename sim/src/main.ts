/**
 * Main thread: orchestration, input polling, rendering, HUD, debug panel,
 * tuning-bridge client. Physics/FC live in the sim worker.
 */
import './ui/styles/base.css';
import './ui/styles/screens.css';
import './ui/styles/results.css';
import './ui/styles/lobby.css';
import './ui/styles/flight.css';
import './ui/styles/physics-lab.css';
import { ScreenManager } from './ui/screens';
import { LandingScreen } from './ui/landing';
import { PilotProfileDialog } from './ui/profile-dialog';
import { RaceSelectScreen, type RaceTrackInfo } from './ui/race-select';
import { loadPilotProfile, migrateLegacyPilotName, savePilotProfile } from './pilot/profile';
import { AVATAR_SVGS } from './ui/icons';
import { loadTrackLibrary } from './map/track-library';
import { estimateTrackDifficulty } from './map/track-difficulty';
import { createSAB, CTRL_I32, REGION, POSE_F64, TELEM_F32, OSD_GRID_BYTES } from './sab/layout';
import { SeqlockWriter, SeqlockReader } from './sab/seqlock';
import { OsdOverlay } from './render/osd';
import { InputManager } from './input/input';
import { startCalibration } from './input/wizard';
import { SimRenderer, defaultRenderSettings } from './render/scene';
import {
  DEFAULT_VIDEO_LINK, sanitizeVideoLinkSettings, VideoLinkModel,
  type VideoLinkSettings, type VideoLinkState,
} from './render/video-link';
import { LENS_PROFILES, type LensProfileId } from './render/lensProfiles';
import {
  AdaptiveResolutionController, DEFAULT_RESOLUTION_SCALE, sanitizeResolutionScale,
} from './render/render-quality';
import { TrackEditor } from './map/editor';
import { COURSE, cloneCourse, type CourseItem } from './map/course';
import {
  PHYSICS_TEST_COURSE, PHYSICS_TEST_RACE, PHYSICS_TEST_SECTORS,
  PHYSICS_TEST_TRACK_ID, PHYSICS_TEST_TRACK_NAME, physicsTestSectorAt,
} from './map/physics-test-track';
import {
  createTrackPackage, inferRaceCheckpointIds, TRACK_PACKAGE_VERSION, type AuthoredRace, type TrackPackage,
} from './map/track-package';
import {
  clearRaceResults, loadRaceResults, personalBests, RaceScorer, storeRaceResult, summarizeRaceHistory,
  type RaceMode, type RaceResult,
} from './race/results';
import {
  bestGhost, compareGhostLines, compatibleGhosts, GhostRecorder, loadGhosts, removeGhostLap, sampleGhost,
  storeGhostLap, validGhostLap, type GhostLap, type GhostLinePoint,
} from './race/ghost';
import { buildVelocidroneInputTrace } from './race/velocidrone-input-trace';
import {
  AIRCRAFT_PROFILE_LIST,
  AIRCRAFT_PROFILES,
  AircraftProfileId,
  isAircraftProfileId,
  resolveAircraftParams,
} from './physics/aircraft';
import type { PhysicsParams } from './physics/params';
import { PhysicsLab } from './experiments/physics-lab-ui';
import {
  DAMAGE_PRESETS, damagePresetFor, sanitizeDamagePolicy, type DamagePolicy, type DamagePresetId,
} from './physics/damage-policy';
import { DEFAULT_WIND, sanitizeWindSettings, type WindSettings } from './physics/wind';
import { sanitizeBatteryMode, type BatteryMode } from './physics/battery-mode';
import {
  DEFAULT_TERRAIN, sanitizeTerrainSettings, TERRAIN_PROFILES, TERRAIN_THEMES, TerrainField,
  type TerrainProfileId, type TerrainSettings, type TerrainThemeId,
} from './map/terrain';
import { compileStructures } from './map/snap/compile';
import type { SnapStructureJSON } from './map/snap/serialize';
import { defaultMultiplayerUrl, MultiplayerClient, type MultiplayerState } from './multiplayer/client';
import { RemotePilotBuffer, type RemotePose } from './multiplayer/interpolation';
import type { LobbyRules, PilotSnapshot } from './multiplayer/protocol';
import { buildLeaderboardRows, visibleLeaderboardRows } from './multiplayer/leaderboard';
import { listVerifiedRecords, type VerifiedRecord } from './multiplayer/verified-records';
import {
  decodeLobbyTrack, encodeLobbyTrack, hashLobbyConfiguration, verifyLobbyConfiguration,
} from './multiplayer/configuration';
import {
  loadTrainingRecords, storeTrainingRecord, TrainingSession, trainingRecordKey,
  type TrainingMode, type TrainingProgress,
} from './race/training';

function fatal(message: string): never {
  const el = document.getElementById('fatal')!;
  el.style.display = 'grid';
  el.textContent = `FATAL\n\n${message}`;
  throw new Error(message);
}

if (!crossOriginIsolated) {
  fatal(
    'crossOriginIsolated === false.\n' +
      'SharedArrayBuffer is unavailable, so the sim workers cannot run.\n' +
      'Serve with COOP: same-origin and COEP: require-corp.',
  );
}

// ---------------- SAB + worker ----------------

const sab = createSAB();
const ctrl = new Int32Array(sab, REGION.CONTROL.byteOffset, 16);
const rcWriter = new SeqlockWriter(sab, REGION.RC_INPUT.byteOffset, REGION.RC_INPUT.byteLength);
const poseReader = new SeqlockReader(sab, REGION.POSE.byteOffset, REGION.POSE.byteLength);
const telemReader = new SeqlockReader(sab, REGION.TELEMETRY.byteOffset, REGION.TELEMETRY.byteLength);
const osdReader = new SeqlockReader(sab, REGION.OSD.byteOffset, REGION.OSD.byteLength);

const worker = new Worker(new URL('./workers/sim.worker.ts', import.meta.url), { type: 'module' });

// ---------------- UI elements ----------------

const hudTL = document.getElementById('hud-tl')!;
const hudTR = document.getElementById('hud-tr')!;
const armedBanner = document.getElementById('armed-banner')!;
const throttleFill = document.getElementById('throttle-fill')!;
const toastEl = document.getElementById('toast')!;
const panel = document.getElementById('panel')!;
const configToggle = document.getElementById('config-toggle') as HTMLButtonElement;
const raceToggle = document.getElementById('race-toggle') as HTMLButtonElement;
const raceModeSelect = document.getElementById('race-mode') as HTMLSelectElement;
const raceStart = document.getElementById('race-start') as HTMLButtonElement;
const raceHud = document.getElementById('race-hud')!;
const multiplayerRaceHud = document.getElementById('multi-race-hud')!;
const multiToggle = document.getElementById('multi-toggle') as HTMLButtonElement;
const multiplayerEl = document.getElementById('multiplayer')!;
const resultsEl = document.getElementById('race-results')!;
const resultsTrack = document.getElementById('results-track') as HTMLSelectElement;
const resultsAircraft = document.getElementById('results-aircraft') as HTMLSelectElement;
const resultsMode = document.getElementById('results-mode') as HTMLSelectElement;
const resultsSummary = document.getElementById('results-summary')!;
const resultsTable = document.getElementById('results-table') as HTMLTableElement;
const resultsBody = resultsTable.tBodies[0];
const resultsEmpty = document.getElementById('results-empty')!;
const resultsClear = document.getElementById('results-clear') as HTMLButtonElement;
const replayHud = document.getElementById('replay-hud')!;
const replayPlay = document.getElementById('replay-play') as HTMLButtonElement;
const replayProgress = document.getElementById('replay-progress') as HTMLInputElement;
const replayTime = document.getElementById('replay-time')!;
const replaySpeedSelect = document.getElementById('replay-speed') as HTMLSelectElement;
const replayLeftStick = document.getElementById('replay-left-stick')!;
const replayRightStick = document.getElementById('replay-right-stick')!;
const replayLineCanvas = document.getElementById('replay-line-map') as HTMLCanvasElement;
const replayLineDelta = document.getElementById('replay-line-delta')!;

const RATE_AXES = ['roll', 'pitch', 'yaw'] as const;
const RATE_COLS = [
  { key: 'rc_rate', label: 'CENTER °/s', scale: 10, max: 2000 },
  { key: 'srate', label: 'MAX °/s', scale: 10, max: 2000 },
  { key: 'expo', label: 'EXPO %', scale: 1, max: 100 },
] as const;
const rateName = (key: string, axis: string): string => `${axis}_${key}`;
const rateScale = (name: string): number => (name.endsWith('_expo') ? 1 : 10);
const AIRCRAFT_KEY = 'fpvsim-aircraft-v1';
const savedAircraft = localStorage.getItem(AIRCRAFT_KEY);
let activeAircraftId: AircraftProfileId = isAircraftProfileId(savedAircraft) ? savedAircraft : 'justin-5';
let confirmedAircraftId: AircraftProfileId | null = null;

function requestAircraftProfile(id: AircraftProfileId, applyFc: boolean, preserveFlight = false): void {
  activeAircraftId = id;
  localStorage.setItem(AIRCRAFT_KEY, id);
  if (preserveFlight) {
    worker.postMessage({ type: 'aircraft-profile', id, applyFc, preserveFlight: true });
    return;
  }
  input.forceDisarmUntilSwitchOff();
  setTimeout(() => worker.postMessage({ type: 'aircraft-profile', id, applyFc, preserveFlight: false }), 100);
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;
function toast(text: string, ms = 2600): void {
  toastEl.textContent = text;
  toastEl.style.opacity = '1';
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.style.opacity = '0'), ms);
}

// ---------------- input ----------------

const input = new InputManager(rcWriter);
input.onReset = () => {
  input.armed = false;
  Atomics.store(ctrl, CTRL_I32.RESET_REQUEST, 1);
  toast('reset');
};
input.onStatus = (text) => toast(text, 3500);
// Adopt the machine-wide calibration store (dev server only) so a new
// dev-server port never demands a recalibration.
void input.syncWithDevServer();
input.onArmToggle = (armed) => {
  if (armed && replayActive) stopReplay();
  if (armed && input.throttlePct > 5) {
    toast(`arm requested, but throttle is ${input.throttlePct.toFixed(0)}% — lower throttle`, 4500);
  }
  if (armed && Atomics.load(ctrl, CTRL_I32.CRASHED) === 1) {
    Atomics.store(ctrl, CTRL_I32.RESET_REQUEST, 1);
  }
};

function setPracticeReset(): void {
  if (Atomics.load(ctrl, CTRL_I32.ARMED) === 1) { toast('disarm before setting a practice reset'); return; }
  if (raceTimingEnabled || multiplayer.state.status === 'lobby') {
    toast('turn race timing off and leave multiplayer before setting a practice reset'); return;
  }
  worker.postMessage({ type: 'practice-reset-set' });
}
window.addEventListener('keydown', (event) => {
  if (event.code !== 'KeyL' || event.repeat || ['INPUT', 'TEXTAREA', 'SELECT'].includes((event.target as HTMLElement)?.tagName)) return;
  event.preventDefault(); setPracticeReset();
});

// ---------------- renderer ----------------

const SETTINGS_KEY = 'fpvsim-render-settings-v4';
const LEGACY_SETTINGS_KEYS = ['fpvsim-render-settings-v3', 'fpvsim-render-settings-v2', 'fpvsim-render-settings-v1'];
function loadRenderSettings(): Partial<typeof defaultRenderSettings> {
  try {
    const current = localStorage.getItem(SETTINGS_KEY);
    if (current) return JSON.parse(current);
    const stored = LEGACY_SETTINGS_KEYS.map((key) => localStorage.getItem(key)).find(Boolean);
    const legacy = JSON.parse(stored ?? '{}');
    // One-time quality migration: preserve lens/tilt/FOV, while raising old
    // 80–100% feeds to the new supersampled default requested by the owner.
    if (legacy && typeof legacy === 'object') {
      legacy.resolutionScale = Math.max(
        sanitizeResolutionScale(Number(legacy.resolutionScale)), DEFAULT_RESOLUTION_SCALE,
      );
    }
    return legacy;
  } catch {
    return {};
  }
}
// owner default: 55° camera tilt (racer); saved values win
const settings = { ...defaultRenderSettings, cameraTiltDeg: 55, ...loadRenderSettings() };
settings.resolutionScale = sanitizeResolutionScale(settings.resolutionScale);
settings.autoQuality = settings.autoQuality !== false;
let crashModeEnabled = true;
function saveRenderSettings(): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}
const DAMAGE_KEY = 'fpvsim-damage-policy-v1';
let damagePolicy: DamagePolicy = (() => {
  try { return sanitizeDamagePolicy(JSON.parse(localStorage.getItem(DAMAGE_KEY) ?? 'null')); }
  catch { return { ...DAMAGE_PRESETS.realistic }; }
})();
function applyDamagePolicy(policy: DamagePolicy): void {
  damagePolicy = sanitizeDamagePolicy(policy);
  localStorage.setItem(DAMAGE_KEY, JSON.stringify(damagePolicy));
  worker.postMessage({ type: 'damage-policy', policy: damagePolicy });
}
const TERRAIN_KEY = 'fpvsim-terrain-v1';
let terrainSettings: TerrainSettings = (() => {
  try { return sanitizeTerrainSettings(JSON.parse(localStorage.getItem(TERRAIN_KEY) ?? 'null')); }
  catch { return { ...DEFAULT_TERRAIN }; }
})();
function applyTerrainSettings(next: TerrainSettings): void {
  terrainSettings = sanitizeTerrainSettings(next);
  localStorage.setItem(TERRAIN_KEY, JSON.stringify(terrainSettings));
  renderer.setTerrain(terrainSettings);
  videoLinkModel.setTerrain(terrainSettings);
  worker.postMessage({ type: 'terrain-settings', settings: terrainSettings });
  trackEditor?.setTerrain(terrainSettings);
  // Snap-structure clearances are pre-compensated against a specific terrain;
  // re-derive them whenever terrain changes so rigid builds cannot bend.
  if (currentStructures.length > 0) {
    const flightCourse = courseWithStructures(currentCourse, terrainSettings);
    videoLinkModel.setCourse(flightCourse);
    renderer.setCourse(flightCourse);
    worker.postMessage({
      type: 'course-update', course: flightCourse, name: currentRaceTrackName,
      race: currentAuthoredRace, trackId: currentRaceTrackId,
    });
  }
}
const VIDEO_LINK_KEY = 'fpvsim-video-link-v1';
let videoLinkSettings: VideoLinkSettings = (() => {
  try { return sanitizeVideoLinkSettings(JSON.parse(localStorage.getItem(VIDEO_LINK_KEY) ?? 'null')); }
  catch { return { ...DEFAULT_VIDEO_LINK }; }
})();
function applyVideoLinkSettings(next: VideoLinkSettings): void {
  videoLinkSettings = sanitizeVideoLinkSettings(next);
  localStorage.setItem(VIDEO_LINK_KEY, JSON.stringify(videoLinkSettings));
  videoLinkModel.setSettings(videoLinkSettings);
}
const WIND_KEY = 'fpvsim-wind-v1';
let windSettings: WindSettings = (() => {
  try { return sanitizeWindSettings(JSON.parse(localStorage.getItem(WIND_KEY) ?? 'null')); }
  catch { return { ...DEFAULT_WIND }; }
})();
function applyWindSettings(next: WindSettings): void {
  windSettings = sanitizeWindSettings(next);
  localStorage.setItem(WIND_KEY, JSON.stringify(windSettings));
  renderer.setWind(windSettings);
  worker.postMessage({ type: 'wind-settings', settings: windSettings });
}
const BATTERY_MODE_KEY = 'fpvsim-battery-mode-v1';
let batteryMode: BatteryMode = sanitizeBatteryMode(localStorage.getItem(BATTERY_MODE_KEY));
function applyBatteryMode(next: BatteryMode): void {
  batteryMode = sanitizeBatteryMode(next);
  localStorage.setItem(BATTERY_MODE_KEY, batteryMode);
  worker.postMessage({ type: 'battery-mode', mode: batteryMode });
  refreshActiveGhost();
}
const renderer = new SimRenderer(document.getElementById('app')!, settings);
const adaptiveResolution = new AdaptiveResolutionController(settings.resolutionScale);

// Betaflight OSD overlay: genuine MAX7456 font (GPL asset served with the
// firmware in /bf/), drawn by render/osd.ts from the SAB character grid.
let osdOverlay: OsdOverlay | null = null;
const osdScratch = new Uint8Array(OSD_GRID_BYTES);
const osdHeader = new Uint32Array(2);
void (async () => {
  try {
    const res = await fetch('/bf/osd_font_default.mcm');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    osdOverlay = new OsdOverlay(await res.text());
    renderer.setOsdCanvas(osdOverlay.canvas);
    renderer.setOsdEnabled(settings.osdEnabled !== false);
  } catch (err) {
    console.warn('[osd] font unavailable, OSD overlay disabled:', err);
  }
})();
renderer.setTerrain(terrainSettings);
renderer.setWind(windSettings);
let currentCourse: CourseItem[] = cloneCourse(COURSE);
let currentAuthoredRace: AuthoredRace | null = null;
/** Snap-built PVC structures: authored graphs, kept OUT of currentCourse. */
let currentStructures: SnapStructureJSON[] = [];

/**
 * The course the renderer/physics/video-link actually consume: the authored
 * items plus the collider items derived from snap structures. The authored
 * list stays clean for packaging/hashing; derived items are appended here at
 * every application point so what you see is exactly what you hit.
 */
function courseWithStructures(course: CourseItem[], terrain: TerrainSettings): CourseItem[] {
  if (currentStructures.length === 0) return course;
  const field = new TerrainField(sanitizeTerrainSettings(terrain));
  return [...course, ...compileStructures(currentStructures, (x, z) => field.heightAtWorld(x, z))];
}

const videoLinkModel = new VideoLinkModel(currentCourse, terrainSettings, videoLinkSettings);
let videoLinkState: VideoLinkState = { quality: 1, distanceM: 0, obstacleHits: 0, terrainBlocked: false };
let lastVideoLinkEvaluationMs = -Infinity;
function applyTrackToSim(
  course: CourseItem[], name: string, race: AuthoredRace | null, trackId: string, trackTerrain: TerrainSettings,
  structures: SnapStructureJSON[] = [],
): void {
  currentCourse = cloneCourse(course);
  currentAuthoredRace = race ? { ...race, checkpointIds: [...race.checkpointIds], startGrid: { ...race.startGrid } } : null;
  currentStructures = structures;
  const flightCourse = courseWithStructures(currentCourse, trackTerrain);
  videoLinkModel.setCourse(flightCourse);
  renderer.setCourse(flightCourse);
  worker.postMessage({ type: 'course-update', course: flightCourse, name, race, trackId });
  applyTerrainSettings(trackTerrain);
  Atomics.store(ctrl, CTRL_I32.RESET_REQUEST, 1);
  toast(`track applied: ${name} · ${flightCourse.length} objects`);
}
const trackEditor = new TrackEditor(applyTrackToSim, terrainSettings);
// Track editing is reached from the landing BUILD tile (which guards the
// multiplayer-room lock); no dedicated flight-chrome button anymore.

let raceTimingEnabled = false;
let raceAvailable = false;
let raceMode: RaceMode = 'practice';
let raceLaps = 0;
let raceCheckpoints = 0;
let raceStartUs = 0;
let raceLap = 0;
let raceNextCheckpoint = 0;
let raceLastLapUs = 0;
let raceBestLapUs = 0;
let physicsSectorStartSplitUs = 0;
let physicsSectorAccuracy: number[] = [];
let physicsLastSectorText = '';
let raceFinishedUs = 0;
let raceQualifyingEndUs = 0;
let raceReactionUs = 0;
let currentRaceTrackId = 'default-course-v1';
let currentRaceTrackName = 'Default GP';
let raceScorer: RaceScorer | null = null;
let racePersonalBestLapUs = 0;
let raceGridSlot = 0;
const TRAINING_MODE_KEY = 'fpvsim-training-mode-v1';
const savedTrainingMode = localStorage.getItem(TRAINING_MODE_KEY);
let trainingMode: TrainingMode = savedTrainingMode === 'precision' || savedTrainingMode === 'consistency'
  ? savedTrainingMode : 'off';
let trainingSession: TrainingSession | null = null;
let trainingProgress: TrainingProgress | null = null;
const GHOST_ENABLED_KEY = 'fpvsim-ghost-enabled-v1';
let ghostEnabled = localStorage.getItem(GHOST_ENABLED_KEY) !== 'false';
let activeGhost: GhostLap | null = null;
let replayGhost: GhostLap | null = null;
let replayChoices: GhostLap[] = [];
let ghostLapStartMs = 0;
let ghostRecording = false;
const ghostRecorder = new GhostRecorder();
let replayActive = false;
let replayPaused = false;
let replayElapsedMs = 0;
let replayAnchorWallMs = 0;
let replaySpeed = 1;
let replayLineComparison: GhostLinePoint[] = [];
let replayLineBackground: HTMLCanvasElement | null = null;
let replayLineProject: ((position: readonly number[]) => [number, number]) | null = null;

function prepareReplayLineAnalysis(): void {
  if (!activeGhost || !replayGhost) return;
  replayLineComparison = compareGhostLines(activeGhost, replayGhost);
  const background = document.createElement('canvas');
  background.width = replayLineCanvas.width; background.height = replayLineCanvas.height;
  const context = background.getContext('2d');
  if (!context) return;
  const positions = [...activeGhost.samples, ...replayGhost.samples].map((sample) => sample.position);
  const north = positions.map((position) => position[0]), east = positions.map((position) => position[1]);
  const minNorth = Math.min(...north), maxNorth = Math.max(...north);
  const minEast = Math.min(...east), maxEast = Math.max(...east);
  const padding = 12;
  const scale = Math.min(
    (background.width - padding * 2) / Math.max(1, maxEast - minEast),
    (background.height - padding * 2) / Math.max(1, maxNorth - minNorth),
  );
  replayLineProject = (position) => [
    padding + (position[1] - minEast) * scale,
    background.height - padding - (position[0] - minNorth) * scale,
  ];
  const drawPath = (ghost: GhostLap, color: string, width: number): void => {
    context.beginPath();
    ghost.samples.forEach((sample, index) => {
      const [x, y] = replayLineProject!(sample.position);
      if (index === 0) context.moveTo(x, y); else context.lineTo(x, y);
    });
    context.strokeStyle = color; context.lineWidth = width; context.globalAlpha = 0.82; context.stroke();
  };
  context.fillStyle = '#03090d'; context.fillRect(0, 0, background.width, background.height);
  drawPath(activeGhost, '#ff9b43', 3);
  if (replayGhost !== activeGhost) drawPath(replayGhost, '#61e7ff', 2);
  context.globalAlpha = 1; context.font = '9px monospace';
  context.fillStyle = '#ff9b43'; context.fillText('PB', 5, 10);
  if (replayGhost !== activeGhost) { context.fillStyle = '#61e7ff'; context.fillText('ATTEMPT', 25, 10); }
  replayLineBackground = background;
  updateReplayLineAnalysis();
}

function updateReplayLineAnalysis(): void {
  if (!replayGhost || !activeGhost || !replayLineBackground || !replayLineProject || !replayLineComparison.length) return;
  let low = 0, high = replayGhost.samples.length - 1;
  while (low + 1 < high) {
    const middle = (low + high) >> 1;
    if (replayGhost.samples[middle].tMs <= replayElapsedMs) low = middle; else high = middle;
  }
  if (replayElapsedMs >= replayGhost.samples[high].tMs) low = high;
  const point = replayLineComparison[low];
  const context = replayLineCanvas.getContext('2d');
  if (!context || !point) return;
  context.clearRect(0, 0, replayLineCanvas.width, replayLineCanvas.height);
  context.drawImage(replayLineBackground, 0, 0);
  const dot = (position: readonly number[], color: string, radius: number): void => {
    const [x, y] = replayLineProject!(position);
    context.beginPath(); context.arc(x, y, radius, 0, Math.PI * 2);
    context.fillStyle = color; context.fill();
  };
  dot(activeGhost.samples[point.referenceIndex].position, '#ff9b43', 4);
  dot(replayGhost.samples[point.attemptIndex].position, '#61e7ff', 3);
  if (replayGhost === activeGhost) {
    replayLineDelta.textContent = 'PB reference'; replayLineDelta.style.color = '#ffb36f';
  } else {
    const sign = point.deltaMs >= 0 ? '+' : '−';
    replayLineDelta.textContent = `${sign}${(Math.abs(point.deltaMs) / 1_000).toFixed(3)} s vs PB · ${point.distanceM.toFixed(1)} m line offset`;
    replayLineDelta.style.color = point.deltaMs <= 0 ? '#75e69b' : '#ff8b7b';
  }
}

function setReplayElapsed(elapsedMs: number, now = performance.now()): void {
  replayElapsedMs = Math.max(0, Math.min(replayGhost?.lapMs ?? 0, elapsedMs));
  replayAnchorWallMs = now;
}

function startReplay(): void {
  replayGhost ??= activeGhost;
  if (!replayGhost) { toast('No replay recorded for this track and aircraft.'); return; }
  if (Atomics.load(ctrl, CTRL_I32.ARMED) === 1) { toast('Disarm before watching a replay.'); return; }
  if (multiplayer.state.status === 'lobby') { toast('Leave the multiplayer room before replay analysis.'); return; }
  replayActive = true; replayPaused = false; replaySpeed = Number(replaySpeedSelect.value) || 1;
  setReplayElapsed(0);
  prepareReplayLineAnalysis();
  replayPlay.textContent = 'PAUSE'; replayHud.classList.add('open');
  setPanelOpen(false);
}

function stopReplay(): void {
  replayActive = false; replayPaused = false; replayHud.classList.remove('open');
}

function updateReplayHud(sample: ReturnType<typeof sampleGhost>): void {
  if (!replayGhost || !sample) return;
  replayProgress.value = String(Math.round(replayElapsedMs / replayGhost.lapMs * 1000));
  replayTime.textContent = `${formatRaceTime(replayElapsedMs * 1_000)} / ${formatRaceTime(replayGhost.lapMs * 1_000)}`;
  const controls = sample.controls ?? [0, 0, 0, 0];
  replayLeftStick.style.left = `${50 + controls[3] * 45}%`;
  replayLeftStick.style.top = `${95 - controls[2] * 90}%`;
  replayRightStick.style.left = `${50 + controls[0] * 45}%`;
  replayRightStick.style.top = `${50 - controls[1] * 45}%`;
  updateReplayLineAnalysis();
}

replayPlay.addEventListener('click', () => {
  if (!replayActive) return;
  const now = performance.now();
  if (!replayPaused) replayElapsedMs += (now - replayAnchorWallMs) * replaySpeed;
  replayPaused = !replayPaused; replayAnchorWallMs = now;
  replayPlay.textContent = replayPaused ? 'PLAY' : 'PAUSE';
});
replayProgress.addEventListener('input', () => {
  if (replayGhost) setReplayElapsed(Number(replayProgress.value) / 1000 * replayGhost.lapMs);
});
replaySpeedSelect.addEventListener('change', () => {
  const now = performance.now();
  if (replayActive && !replayPaused) replayElapsedMs += (now - replayAnchorWallMs) * replaySpeed;
  replaySpeed = Number(replaySpeedSelect.value) || 1; replayAnchorWallMs = now;
});
document.getElementById('replay-close')!.addEventListener('click', stopReplay);

function refreshActiveGhost(): void {
  if (replayActive) stopReplay();
  const all = loadGhosts();
  const compatible = compatibleGhosts(all, currentGhostEnvironmentId(), activeAircraftId);
  activeGhost = bestGhost(compatible, currentGhostEnvironmentId(), activeAircraftId);
  const previous = replayGhost;
  replayChoices = activeGhost
    ? [activeGhost, ...compatible.filter((ghost) => ghost !== activeGhost)] : [];
  replayGhost = replayChoices.find((ghost) => previous && ghost.createdAt === previous.createdAt
    && ghost.lapMs === previous.lapMs) ?? activeGhost;
  const replaySelect = document.getElementById('p-replay-select') as HTMLSelectElement | null;
  if (replaySelect) {
    replaySelect.replaceChildren(...replayChoices.map((ghost, index) => {
      const delta = activeGhost ? ghost.lapMs - activeGhost.lapMs : 0;
      const label = index === 0
        ? `BEST · ${(ghost.lapMs / 1_000).toFixed(3)} s`
        : `${delta >= 0 ? '+' : ''}${(delta / 1_000).toFixed(3)} · ${new Date(ghost.createdAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`;
      return new Option(label, String(index));
    }));
    replaySelect.value = String(Math.max(0, replayChoices.indexOf(replayGhost!)));
    replaySelect.disabled = replayChoices.length === 0;
  }
  const status = document.getElementById('p-ghost-status');
  if (status) status.textContent = activeGhost
    ? `${compatible.length} saved · best ${(activeGhost.lapMs / 1_000).toFixed(3)} s` : 'no saved lap for this track/model';
}

function currentGhostEnvironmentId(): string {
  return JSON.stringify({
    trackId: currentRaceTrackId, terrain: terrainSettings, wind: windSettings,
    damage: damagePolicy, batteryMode,
    aircraftFingerprint: AIRCRAFT_PROFILES[activeAircraftId].fingerprint,
  });
}

function beginGhostLap(atUs: number): void {
  ghostLapStartMs = atUs / 1_000;
  ghostRecorder.start(ghostLapStartMs);
  ghostRecording = true;
}

const formatRaceTime = (us: number): string => {
  const totalMs = Math.max(0, Math.round(us / 1_000));
  const minutes = Math.floor(totalMs / 60_000);
  return `${minutes}:${String(Math.floor(totalMs / 1_000) % 60).padStart(2, '0')}.${String(totalMs % 1_000).padStart(3, '0')}`;
};

function resultTime(us: number | null): string { return us === null ? '—' : formatRaceTime(us); }

function refreshRaceResults(resetScope = false): void {
  const results = loadRaceResults();
  const tracks = new Map<string, string>([[currentRaceTrackId, currentRaceTrackName]]);
  for (const result of results) tracks.set(result.trackId, result.trackName);
  const selectedTrack = !resetScope && tracks.has(resultsTrack.value) ? resultsTrack.value : currentRaceTrackId;
  resultsTrack.replaceChildren(...[...tracks].map(([id, name]) => new Option(name, id)));
  resultsTrack.value = selectedTrack;

  if (!resultsAircraft.options.length) {
    resultsAircraft.replaceChildren(...AIRCRAFT_PROFILE_LIST.map((profile) => new Option(profile.label, profile.id)));
  }
  if (resetScope || !isAircraftProfileId(resultsAircraft.value)) resultsAircraft.value = activeAircraftId;
  if (resetScope || !['practice', 'qualifying', 'time-trial', 'race'].includes(resultsMode.value)) {
    resultsMode.value = raceMode;
  }

  const mode = resultsMode.value as RaceMode;
  const { summary, recent } = summarizeRaceHistory(results, resultsTrack.value, resultsAircraft.value, mode);
  const cards = [
    ['BEST LAP', resultTime(summary.bestLapUs)],
    ['BEST 3', resultTime(summary.bestThreeUs)],
    ['BEST TOTAL', resultTime(summary.bestRaceUs)],
    ['SESSIONS / LAPS', `${summary.sessions} / ${summary.laps}`],
  ];
  resultsSummary.replaceChildren(...cards.map(([label, value]) => {
    const card = document.createElement('div'); card.className = 'result-stat';
    const strong = document.createElement('strong'); strong.textContent = value;
    card.append(label, strong); return card;
  }));
  resultsBody.replaceChildren(...recent.slice(0, 50).map((result) => {
    const row = document.createElement('tr');
    const values = [
      new Date(result.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }),
      result.status.toUpperCase(), String(result.laps.length), resultTime(result.bestLapUs),
      resultTime(result.bestThreeUs), resultTime(result.raceUs),
    ];
    row.replaceChildren(...values.map((value) => { const cell = document.createElement('td'); cell.textContent = value; return cell; }));
    return row;
  }));
  resultsTable.style.display = recent.length ? '' : 'none';
  resultsEmpty.style.display = recent.length ? 'none' : '';
  resultsClear.disabled = raceTimingEnabled;
  resultsClear.textContent = raceTimingEnabled ? 'Finish session to clear' : 'Clear history';
  resultsClear.dataset.confirm = '';
}

function closeRaceResults(): void { resultsEl.classList.remove('open'); }

document.getElementById('results-close')!.addEventListener('click', closeRaceResults);
resultsEl.addEventListener('click', (event) => { if (event.target === resultsEl) closeRaceResults(); });
for (const select of [resultsTrack, resultsAircraft, resultsMode]) select.addEventListener('change', () => refreshRaceResults());
resultsClear.addEventListener('click', () => {
  if (raceTimingEnabled) return;
  if (resultsClear.dataset.confirm !== 'yes') {
    resultsClear.dataset.confirm = 'yes'; resultsClear.textContent = 'Click again to clear everything'; return;
  }
  clearRaceResults(); refreshRaceResults();
});
document.getElementById('results-export')!.addEventListener('click', () => {
  const { recent } = summarizeRaceHistory(
    loadRaceResults(), resultsTrack.value, resultsAircraft.value, resultsMode.value as RaceMode,
  );
  const quote = (value: unknown): string => `"${String(value ?? '').replaceAll('"', '""')}"`;
  const lines = [['date', 'track', 'aircraft', 'mode', 'status', 'laps', 'best_lap_s', 'best_three_s', 'total_s'],
    ...recent.map((result) => [
      result.at, result.trackName, result.aircraftId, result.mode, result.status, result.laps.length,
      result.bestLapUs === null ? '' : result.bestLapUs / 1e6,
      result.bestThreeUs === null ? '' : result.bestThreeUs / 1e6,
      result.raceUs === null ? '' : result.raceUs / 1e6,
    ])];
  const url = URL.createObjectURL(new Blob([lines.map((line) => line.map(quote).join(',')).join('\n')], { type: 'text/csv' }));
  const link = document.createElement('a'); link.href = url; link.download = 'fpvsim-race-results.csv'; link.click();
  URL.revokeObjectURL(url);
});
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && resultsEl.classList.contains('open')) {
    closeRaceResults();
    event.stopImmediatePropagation(); // closing the dialog must not also navigate to the menu
  }
});

// ---------------- multiplayer lobby ----------------

const multiplayer = new MultiplayerClient(defaultMultiplayerUrl());
const multiEntry = document.getElementById('multi-entry')!;
const multiRoom = document.getElementById('multi-room')!;
const multiName = document.getElementById('multi-name') as HTMLInputElement;
const multiCode = document.getElementById('multi-code') as HTMLInputElement;
const multiRoomCode = document.getElementById('multi-room-code')!;
const multiRule = document.getElementById('multi-rule')!;
const multiRoster = document.getElementById('multi-roster')!;
const multiError = document.getElementById('multi-error')!;
const multiReady = document.getElementById('multi-ready') as HTMLButtonElement;
const multiStart = document.getElementById('multi-start') as HTMLButtonElement;
const multiAbort = document.getElementById('multi-abort') as HTMLButtonElement;
const multiChatLog = document.getElementById('multi-chat-log')!;
const multiChatForm = document.getElementById('multi-chat-form') as HTMLFormElement;
const multiChatInput = document.getElementById('multi-chat-input') as HTMLInputElement;
const multiRecords = document.getElementById('multi-records')!;
const multiRecordsRefresh = document.getElementById('multi-records-refresh') as HTMLButtonElement;
const bootPilotProfile = migrateLegacyPilotName();
multiName.value = bootPilotProfile?.callsign ?? '';
let localReady = false;
let multiplayerSequence = 0;
const remotePilots = new Map<string, RemotePilotBuffer>();
let spectatorTargetId = '';
let appliedLobbyConfigurationHash = '';
let syncingLobbyConfigurationHash = '';
let aircraftArmReadyAtMs = 0;
let recordsConfigurationHash = '';
let recordsRaceWasActive = false;

function verifiedRecordTime(record: VerifiedRecord): string {
  return `${(record.metricMs / 1_000).toFixed(3)} s`;
}

async function refreshVerifiedRecords(force = false): Promise<void> {
  const rules = multiplayer.state.rules;
  if (!rules || (recordsConfigurationHash === rules.configurationHash && !force)) return;
  recordsConfigurationHash = rules.configurationHash;
  multiRecords.replaceChildren(document.createTextNode('Loading relay-verified records…'));
  try {
    const records = await listVerifiedRecords(rules.configurationHash);
    if (multiplayer.state.rules?.configurationHash !== rules.configurationHash) return;
    const title = document.createElement('strong');
    title.textContent = `RELAY-VERIFIED ${rules.raceMode === 'qualify' ? 'BEST 3 / LAP' : 'TOTAL'} RECORDS`;
    const rows = records.slice(0, 10).map((record, index) => {
      const row = document.createElement('div'); row.className = 'multi-record-row';
      const rank = document.createElement('span'); rank.textContent = String(index + 1);
      const name = document.createElement('span'); name.textContent = record.pilotName;
      const time = document.createElement('span'); time.textContent = verifiedRecordTime(record);
      row.append(rank, name, time); return row;
    });
    const note = document.createElement('div'); note.className = 'multi-record-note';
    note.textContent = records.length
      ? 'Times are relay-derived for this exact setup. Names are display aliases.'
      : 'No completed relay-authoritative heats for this exact setup yet.';
    multiRecords.replaceChildren(title, ...rows, note);
  } catch (error) {
    multiRecords.textContent = error instanceof Error ? error.message : 'Records unavailable.';
  }
}

multiRecordsRefresh.addEventListener('click', () => { void refreshVerifiedRecords(true); });

function lobbyConfigurationReady(): boolean {
  const rules = multiplayer.state.rules;
  return Boolean(rules) && (multiplayer.state.host || (appliedLobbyConfigurationHash === rules!.configurationHash
    && confirmedAircraftId === rules!.aircraft
    && performance.now() >= aircraftArmReadyAtMs
    && JSON.stringify(terrainSettings) === JSON.stringify(rules!.terrain)
    && JSON.stringify(damagePolicy) === JSON.stringify(rules!.damage)
    && JSON.stringify(windSettings) === JSON.stringify(rules!.wind)
    && batteryMode === rules!.batteryMode
    && JSON.stringify(videoLinkSettings) === JSON.stringify(rules!.videoLink)));
}

function refreshLobbyReadyControl(): void {
  if (multiplayer.state.status !== 'lobby') return;
  if (multiplayer.state.spectator) {
    multiReady.disabled = true;
    multiReady.textContent = 'Watching';
    return;
  }
  const compatible = lobbyConfigurationReady();
  multiReady.disabled = multiplayer.state.host || !compatible;
  if (!multiplayer.state.host && !compatible) {
    multiReady.textContent = 'Applying room setup…';
  } else if (!multiplayer.state.host) {
    multiReady.textContent = localReady ? 'Not ready' : 'Ready';
    if (!localReady) multiError.textContent = 'Setup verified. Ready when you are.';
  }
}

function setLobbyConfigurationLocked(locked: boolean): void {
  if (!raceTimingEnabled) raceModeSelect.disabled = locked;
  for (const id of [
    'p-aircraft', 'p-damage-preset', 'p-damage-threshold', 'p-damage-severity', 'p-damage-optical',
    'p-terrain-profile', 'p-terrain-theme', 'p-terrain-amplitude', 'p-terrain-seed',
    'p-wind-enabled', 'p-wind-direction', 'p-wind-speed', 'p-wind-gust', 'p-wind-seed',
    'p-battery-mode',
    'p-video-enabled', 'p-video-power', 'p-video-range', 'p-video-interference',
  ]) {
    const control = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
    if (control) control.disabled = locked;
  }
}

async function installLobbyConfiguration(rules: LobbyRules): Promise<void> {
  if (multiplayer.state.host) { appliedLobbyConfigurationHash = rules.configurationHash; return; }
  if (appliedLobbyConfigurationHash === rules.configurationHash
    || syncingLobbyConfigurationHash === rules.configurationHash) return;
  syncingLobbyConfigurationHash = rules.configurationHash;
  multiError.textContent = 'Validating and applying the host track…';
  try {
    await verifyLobbyConfiguration(rules);
    const track = await decodeLobbyTrack(rules);
    currentCourse = cloneCourse(track.course);
    currentAuthoredRace = track.race
      ? { ...track.race, checkpointIds: [...track.race.checkpointIds], startGrid: { ...track.race.startGrid } }
      : null;
    currentRaceTrackId = track.id;
    currentRaceTrackName = track.name;
    currentStructures = track.structures ?? [];
    const flightCourse = courseWithStructures(currentCourse, rules.terrain);
    videoLinkModel.setCourse(flightCourse);
    renderer.setCourse(flightCourse);
    worker.postMessage({
      type: 'course-update', course: flightCourse, name: track.name, race: currentAuthoredRace, trackId: track.id,
    });
    applyTerrainSettings(rules.terrain);
    applyDamagePolicy(rules.damage);
    applyWindSettings(rules.wind);
    applyBatteryMode(rules.batteryMode);
    applyVideoLinkSettings(rules.videoLink);
    raceMode = rules.raceMode === 'qualify' ? 'qualifying' : rules.raceMode;
    raceModeSelect.value = raceMode;
    raceLaps = rules.laps;
    if (activeAircraftId !== rules.aircraft || confirmedAircraftId !== rules.aircraft) {
      requestAircraftProfile(rules.aircraft, true);
      const select = document.getElementById('p-aircraft') as HTMLSelectElement | null;
      if (select) select.value = rules.aircraft;
    }
    appliedLobbyConfigurationHash = rules.configurationHash;
    localReady = false;
    if (!multiplayer.state.spectator) multiplayer.setReady(false);
    Atomics.store(ctrl, CTRL_I32.RESET_REQUEST, 1);
    multiError.textContent = confirmedAircraftId === rules.aircraft
      ? 'Room setup applied.' : 'Track applied; Betaflight is switching aircraft settings…';
  } catch (error) {
    multiError.textContent = error instanceof Error ? error.message : 'Could not apply the host setup.';
    appliedLobbyConfigurationHash = '';
  } finally {
    syncingLobbyConfigurationHash = '';
    refreshLobbyReadyControl();
  }
}

async function lobbyRules(): Promise<LobbyRules> {
  const timestamp = new Date().toISOString();
  const previous: TrackPackage = {
    format: 'fpvsim-track', version: TRACK_PACKAGE_VERSION, id: currentRaceTrackId, name: currentRaceTrackName,
    createdAt: timestamp, updatedAt: timestamp, course: cloneCourse(currentCourse), race: currentAuthoredRace,
    terrain: { ...terrainSettings },
    structures: currentStructures,
  };
  let track = createTrackPackage(currentRaceTrackName, currentCourse, previous, currentAuthoredRace, terrainSettings);
  const inferredIds = currentAuthoredRace ? [] : inferRaceCheckpointIds(track.course);
  if (!currentAuthoredRace && inferredIds.length < 2) {
    throw new Error('This track needs a start arch and at least one ordered gate.');
  }
  const laps = Math.max(1, raceLaps || currentAuthoredRace?.laps || 3);
  const raceForLobby: AuthoredRace = currentAuthoredRace
    ? { ...currentAuthoredRace, laps, checkpointIds: [...currentAuthoredRace.checkpointIds], startGrid: { ...currentAuthoredRace.startGrid } }
    : { laps, checkpointIds: inferredIds, startGrid: { slots: 12, spacingM: 1.5, setbackM: 4 } };
  track = createTrackPackage(currentRaceTrackName, track.course, track, raceForLobby, terrainSettings);
  currentCourse = cloneCourse(track.course);
  currentAuthoredRace = raceForLobby;
  const flightCourse = courseWithStructures(currentCourse, terrainSettings);
  videoLinkModel.setCourse(flightCourse);
  worker.postMessage({
    type: 'course-update', course: flightCourse, name: track.name, race: raceForLobby, trackId: track.id,
  });
  const trackFields = await encodeLobbyTrack(track);
  const raceModeRule: LobbyRules['raceMode'] = raceMode === 'qualifying' ? 'qualify' : raceMode;
  const fields: Omit<LobbyRules, 'configurationHash'> = {
    ...trackFields,
    raceMode: raceModeRule,
    laps,
    gridSlots: Math.min(12, raceForLobby.startGrid.slots),
    aircraft: activeAircraftId,
    batteryMode,
    terrain: { ...terrainSettings },
    damage: { ...damagePolicy },
    wind: { ...windSettings },
    videoLink: { ...videoLinkSettings },
  };
  return { ...fields, configurationHash: await hashLobbyConfiguration(fields) };
}

function pilotName(): string {
  const name = multiName.value.trim().slice(0, 24);
  if (name) savePilotProfile({ callsign: name });
  return name;
}

function openMultiplayer(): void {
  multiplayerEl.classList.add('open');
  multiCode.focus();
}
function closeMultiplayer(): void { multiplayerEl.classList.remove('open'); }
multiToggle.addEventListener('click', openMultiplayer);
document.getElementById('multi-close')!.addEventListener('click', closeMultiplayer);
multiplayerEl.addEventListener('click', (event) => { if (event.target === multiplayerEl) closeMultiplayer(); });

function requirePilot(): boolean {
  if (pilotName()) return true;
  multiError.textContent = 'Create your pilot profile first.';
  pilotDialog.open();
  return false;
}
document.getElementById('multi-create')!.addEventListener('click', () => {
  if (!requirePilot()) return;
  multiError.textContent = 'Packaging track…';
  void lobbyRules().then((rules) => multiplayer.create(pilotName(), rules)).catch((error) => {
    multiError.textContent = error instanceof Error ? error.message : 'Could not create room.';
  });
});
document.getElementById('multi-join')!.addEventListener('click', () => {
  if (!requirePilot()) return;
  void multiplayer.join(multiCode.value, pilotName()).catch(() => undefined);
});
document.getElementById('multi-watch')!.addEventListener('click', () => {
  if (!requirePilot()) return;
  const code = multiCode.value.trim();
  if (code.length !== 6) { multiError.textContent = 'Enter the six-character room code.'; return; }
  void multiplayer.join(code, pilotName(), true);
});
multiReady.addEventListener('click', () => {
  if (!lobbyConfigurationReady()) { multiError.textContent = 'Wait for the room setup to finish applying.'; return; }
  localReady = !localReady;
  multiplayer.setReady(localReady);
});
multiStart.addEventListener('click', () => multiplayer.start());
multiAbort.addEventListener('click', () => {
  if (window.confirm('Stop the current heat for everyone and return to the grid?')) multiplayer.abort();
});
document.getElementById('multi-leave')!.addEventListener('click', () => { multiplayer.leave(); localReady = false; });
document.getElementById('multi-copy')!.addEventListener('click', () => {
  const url = new URL(location.href);
  url.searchParams.set('room', multiplayer.state.roomCode);
  void navigator.clipboard.writeText(url.toString()).then(() => toast('multiplayer invite copied'));
});
multiChatForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = multiChatInput.value.trim();
  if (!text) return;
  multiplayer.sendChat(text);
  multiChatInput.value = '';
});

function renderMultiplayerRaceHud(state: Readonly<MultiplayerState>): void {
  const show = state.status === 'lobby' && (state.raceActive || state.standings.length > 0);
  multiplayerRaceHud.style.display = show ? 'block' : 'none';
  if (!show || !state.rules) { multiplayerRaceHud.replaceChildren(); return; }

  const head = document.createElement('div');
  head.id = 'multi-race-head';
  const title = document.createElement('span');
  title.textContent = 'HEAD TO HEAD';
  const phase = document.createElement('span');
  phase.textContent = `${state.raceActive ? '● LIVE' : 'FINAL'} · ${state.rules.raceMode === 'qualify' ? 'QUALIFY' : state.rules.raceMode.toUpperCase()}`;
  head.append(title, phase);

  const rows = visibleLeaderboardRows(buildLeaderboardRows(
    state.pilots, state.standings, state.rules.raceMode, state.pilotId,
  ));
  const children: HTMLElement[] = [head];
  if (rows.length === 0) {
    const waiting = document.createElement('div');
    waiting.className = 'multi-race-row local';
    waiting.textContent = 'Starting timing…';
    children.push(waiting);
  } else {
    for (const row of rows) {
      const line = document.createElement('div');
      line.className = `multi-race-row${row.local ? ' local' : ''}${row.dnf ? ' dnf' : ''}`;
      const rank = document.createElement('span');
      rank.className = 'multi-race-rank';
      rank.textContent = row.dnf ? '—' : String(row.rank);
      const name = document.createElement('span');
      name.className = 'multi-race-name';
      name.textContent = row.name;
      const value = document.createElement('span');
      value.className = 'multi-race-value';
      value.textContent = row.primary;
      if (row.secondary) {
        const sub = document.createElement('span');
        sub.className = 'multi-race-sub';
        sub.textContent = row.secondary;
        value.append(sub);
      }
      line.append(rank, name, value);
      children.push(line);
    }
  }
  multiplayerRaceHud.replaceChildren(...children);
}

multiplayer.onState((state) => {
  renderMultiplayerRaceHud(state);
  const inRoom = state.status === 'lobby';
  setLobbyConfigurationLocked(inRoom);
  multiEntry.style.display = inRoom ? 'none' : 'block';
  multiRoom.style.display = inRoom ? 'block' : 'none';
  multiError.textContent = state.error;
  multiToggle.textContent = inRoom ? `ROOM ${state.roomCode}` : 'MULTI';
  multiToggle.style.display = inRoom ? 'block' : 'none'; // status chip: only visible in a room
  if (!inRoom || !state.rules) {
    recordsConfigurationHash = ''; recordsRaceWasActive = false;
    return;
  }
  const rules = state.rules;
  const heatJustClosed = recordsRaceWasActive && !state.raceActive && state.standings.length > 0;
  recordsRaceWasActive = state.raceActive;
  void refreshVerifiedRecords(heatJustClosed || recordsConfigurationHash !== rules.configurationHash);
  multiRoomCode.textContent = state.roomCode;
  const modeRule = rules.raceMode === 'qualify' ? 'QUALIFY · 2 min'
    : rules.raceMode === 'practice' ? 'PRACTICE · open laps'
      : `${rules.raceMode.toUpperCase()} · ${rules.laps} laps`;
  const batteryRule = state.rules.batteryMode === 'ideal' ? 'infinite/no-sag battery'
    : state.rules.batteryMode === 'lap-two' ? 'infinite/lap-two battery' : 'realistic battery';
  multiRule.textContent = `${modeRule} · ${state.rules.aircraft} · ${batteryRule} · ${state.rules.terrain.profile}/${state.rules.terrain.theme} · ${damagePresetFor(state.rules.damage)} damage · ${state.rules.wind.enabled ? `${state.rules.wind.speedMs.toFixed(1)} m/s wind` : 'calm'} · ${state.rules.videoLink.enabled ? `${state.rules.videoLink.powerMw} mW video` : 'clean video'} · ${state.roundTripMs.toFixed(0)} ms`;
  multiRoster.replaceChildren(...state.pilots.map((pilot) => {
    const row = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = `${pilot.host ? '★ ' : ''}${pilot.name}${pilot.spectator ? ' · watching' : ''}${pilot.id === state.pilotId ? ' (you)' : ''}`;
    const ready = document.createElement('span');
    const standing = state.standings.find((entry) => entry.pilotId === pilot.id);
    ready.textContent = pilot.retired
      ? standing?.finished ? 'FINISHED · LEFT' : 'LEFT · DNF'
      : !pilot.connected
      ? 'RECONNECTING'
      : pilot.spectator
      ? 'SPECTATOR'
      : state.spectator && pilot.id === spectatorTargetId
      ? 'WATCHING'
      : standing
      ? standing.dnf
        ? 'DNF'
        : standing.finished && standing.raceTimeMs !== null
          ? `FINISH ${(standing.raceTimeMs / 1_000).toFixed(2)}s`
          : rules.raceMode === 'qualify'
            ? `BEST 3 ${standing.bestThreeMs === null ? '—' : (standing.bestThreeMs / 1_000).toFixed(2) + 's'}`
            : rules.raceMode === 'practice'
              ? `BEST ${standing.bestLapMs === null ? '—' : (standing.bestLapMs / 1_000).toFixed(2) + 's'}`
              : `LAP ${standing.lap} · GATE ${standing.nextCheckpoint}`
      : pilot.ready ? 'READY' : 'NOT READY';
    ready.style.color = pilot.connected && (standing?.finished || pilot.ready) ? '#76f59a' : '#91a9ba';
    row.append(label, ready);
    if (state.host && pilot.id !== state.pilotId && !pilot.retired) {
      const remove = document.createElement('button');
      const assignsDnf = state.raceActive && !pilot.spectator && !standing?.finished && !standing?.dnf;
      remove.type = 'button';
      remove.className = 'secondary';
      remove.textContent = assignsDnf ? 'DNF' : 'Remove';
      remove.title = assignsDnf ? `Assign ${pilot.name} a DNF` : `Remove ${pilot.name} from the room`;
      remove.style.cssText = 'padding:3px 6px;font-size:10px;margin-left:6px';
      remove.onclick = (event) => {
        event.stopPropagation();
        const action = assignsDnf ? `Assign ${pilot.name} a DNF and continue this heat?`
          : `Remove ${pilot.name} from this room?`;
        if (window.confirm(action)) multiplayer.remove(pilot.id);
      };
      row.append(remove);
    }
    if (state.spectator && !pilot.spectator && pilot.connected) {
      row.style.cursor = 'pointer';
      row.title = `Watch ${pilot.name}`;
      row.onclick = () => {
        spectatorTargetId = pilot.id;
        multiToggle.textContent = `WATCH ${pilot.name.toUpperCase().slice(0, 10)}`;
        toast(`Watching ${pilot.name}`);
      };
    }
    return row;
  }));
  const pinnedToBottom = multiChatLog.scrollHeight - multiChatLog.scrollTop - multiChatLog.clientHeight < 24;
  multiChatLog.replaceChildren(...state.chat.map((message) => {
    const line = document.createElement('div');
    line.className = 'multi-chat-line';
    const name = document.createElement('span');
    name.className = 'multi-chat-name';
    name.textContent = `${message.pilotName}: `;
    line.append(name, document.createTextNode(message.text));
    return line;
  }));
  if (pinnedToBottom) multiChatLog.scrollTop = multiChatLog.scrollHeight;
  localReady = state.pilots.find((pilot) => pilot.id === state.pilotId)?.ready ?? false;
  multiReady.textContent = state.spectator ? 'Watching' : localReady ? 'Not ready' : 'Ready';
  multiReady.disabled = state.raceActive || state.spectator || state.host || !lobbyConfigurationReady();
  multiStart.style.display = state.host && !state.raceActive ? 'block' : 'none';
  multiStart.disabled = state.pilots.some((pilot) => !pilot.spectator && !pilot.retired && (!pilot.connected || !pilot.ready));
  multiAbort.style.display = state.host && state.raceActive ? 'block' : 'none';
  const present = new Set(state.pilots.map((pilot) => pilot.id));
  if (state.spectator && !state.pilots.some((pilot) => pilot.id === spectatorTargetId && pilot.connected && !pilot.spectator)) {
    spectatorTargetId = state.standings.find((standing) => !standing.dnf)?.pilotId
      ?? state.pilots.find((pilot) => pilot.connected && !pilot.spectator && !pilot.retired)?.id ?? '';
  }
  if (state.spectator) {
    const target = state.pilots.find((pilot) => pilot.id === spectatorTargetId);
    multiToggle.textContent = target ? `WATCH ${target.name.toUpperCase().slice(0, 10)}` : 'WATCHING';
  }
  for (const id of remotePilots.keys()) {
    if (!present.has(id)) { remotePilots.delete(id); renderer.removeRemotePilot(id); }
  }
  void installLobbyConfiguration(state.rules);
  refreshLobbyReadyControl();
});

multiplayer.onSnapshot((pilotId, snapshot) => {
  let buffer = remotePilots.get(pilotId);
  if (!buffer) { buffer = new RemotePilotBuffer(); remotePilots.set(pilotId, buffer); }
  buffer.push(snapshot, performance.now());
});

setInterval(() => {
  if (!poseB[POSE_F64.T_VIRTUAL_US]) return;
  if (ghostRecording) {
    ghostRecorder.push(
      poseB[POSE_F64.T_VIRTUAL_US] / 1_000,
      poseB.subarray(POSE_F64.POS_N, POSE_F64.POS_N + 3),
      poseB.subarray(POSE_F64.QUAT_W, POSE_F64.QUAT_W + 4),
      input.replayControls,
    );
  }
  if (multiplayer.state.status !== 'lobby' || multiplayer.state.spectator) return;
  const snapshot: PilotSnapshot = {
    sequence: ++multiplayerSequence,
    clientTimeMs: multiplayer.serverTimeMs(),
    position: [poseB[POSE_F64.POS_N], poseB[POSE_F64.POS_E], poseB[POSE_F64.POS_D]],
    rotation: [poseB[POSE_F64.QUAT_W], poseB[POSE_F64.QUAT_X], poseB[POSE_F64.QUAT_Y], poseB[POSE_F64.QUAT_Z]],
    velocity: [poseB[POSE_F64.VEL_N], poseB[POSE_F64.VEL_E], poseB[POSE_F64.VEL_D]],
    angularVelocity: [poseB[POSE_F64.OMEGA_X], poseB[POSE_F64.OMEGA_Y], poseB[POSE_F64.OMEGA_Z]],
    armed: Atomics.load(ctrl, CTRL_I32.ARMED) === 1,
    crashed: Atomics.load(ctrl, CTRL_I32.CRASHED) === 1,
  };
  multiplayer.sendSnapshot(snapshot);
}, 1_000 / 30);

window.addEventListener('fpvsim:multiplayer-start', (event) => {
  const goAt = (event as CustomEvent<number>).detail;
  screens.show('flight'); // a starting heat always drops the pilot into the cockpit
  if (multiplayer.state.spectator) {
    closeMultiplayer();
    toast('Heat started · watching the lead pilot', 3500);
    return;
  }
  const sessionMode: RaceMode = multiplayer.state.rules?.raceMode === 'qualify'
    ? 'qualifying' : (multiplayer.state.rules?.raceMode ?? 'race');
  closeMultiplayer();
  raceGridSlot = Math.max(0, multiplayer.state.pilots.filter((pilot) => !pilot.spectator && !pilot.retired)
    .findIndex((pilot) => pilot.id === multiplayer.state.pilotId));
  raceModeSelect.value = sessionMode;
  raceMode = sessionMode;
  raceTimingEnabled = true;
  raceStartUs = raceFinishedUs = raceQualifyingEndUs = raceReactionUs = 0;
  raceLap = raceNextCheckpoint = 0;
  raceScorer = new RaceScorer();
  racePersonalBestLapUs = personalBests(
    loadRaceResults(), currentRaceTrackId, activeAircraftId, raceMode,
  ).lapUs ?? 0;
  raceToggle.textContent = 'RACE ON';
  raceToggle.setAttribute('aria-pressed', 'true');
  raceHud.style.display = 'block';
  raceHud.textContent = `${sessionMode === 'qualifying' ? 'QUALIFYING' : sessionMode.toUpperCase()} LOCKED\nwaiting for countdown`;
  raceModeSelect.disabled = true;
  raceStart.style.display = 'none';
  worker.postMessage({ type: 'race-enabled', enabled: true, mode: sessionMode, gridSlot: raceGridSlot });
  const delayMs = Math.max(3_000, goAt - multiplayer.serverTimeMs());
  worker.postMessage({ type: 'race-countdown-scheduled', delayMs });
  toast(`${sessionMode.replace('-', ' ')} start locked · GO in ${(delayMs / 1_000).toFixed(1)} s`, 3500);
});

window.addEventListener('fpvsim:multiplayer-aborted', (event) => {
  if (raceTimingEnabled) raceToggle.click();
  toast((event as CustomEvent<string>).detail, 6000);
  openMultiplayer();
});

window.addEventListener('fpvsim:multiplayer-removed', (event) => {
  if (raceTimingEnabled) raceToggle.click();
  toast((event as CustomEvent<string>).detail, 6000);
  openMultiplayer();
});

window.addEventListener('fpvsim:multiplayer-resumed', (event) => {
  const raceStillActive = (event as CustomEvent<boolean>).detail;
  if (!raceTimingEnabled || raceStillActive) return;
  raceToggle.click();
  toast('Room reconnected · the interrupted heat was ended safely.', 6000);
  openMultiplayer();
});

const invitedRoom = new URL(location.href).searchParams.get('room');
if (invitedRoom) {
  multiCode.value = invitedRoom.toUpperCase().slice(0, 6);
  openMultiplayer();
}

raceToggle.addEventListener('click', () => {
  if (!raceAvailable) { toast('this track needs a start arch and at least one gate'); return; }
  if (!raceTimingEnabled && Atomics.load(ctrl, CTRL_I32.ARMED) === 1) { toast('disarm before entering race mode'); return; }
  if (!raceTimingEnabled && trainingMode !== 'off') raceModeSelect.value = 'practice';
  raceTimingEnabled = !raceTimingEnabled;
  if (!raceTimingEnabled) {
    ghostRecording = false;
    ghostLapStartMs = 0;
    renderer.removeRemotePilot('__best_lap_ghost__');
    trainingSession = null;
    trainingProgress = null;
  } else {
    refreshActiveGhost();
    trainingSession = trainingMode === 'off' ? null : new TrainingSession(trainingMode);
    trainingProgress = trainingSession?.progress() ?? null;
  }
  raceMode = raceModeSelect.value as RaceMode;
  raceStartUs = raceFinishedUs = raceQualifyingEndUs = raceReactionUs = 0;
  raceLap = raceNextCheckpoint = 0;
  if (raceTimingEnabled) {
    raceScorer = new RaceScorer();
    const bests = personalBests(loadRaceResults(), currentRaceTrackId, activeAircraftId, raceMode);
    racePersonalBestLapUs = bests.lapUs ?? 0;
  }
  raceToggle.textContent = raceTimingEnabled ? 'RACE ON' : 'RACE';
  raceToggle.setAttribute('aria-pressed', String(raceTimingEnabled));
  raceHud.style.display = raceTimingEnabled ? 'block' : 'none';
  raceModeSelect.disabled = raceTimingEnabled || multiplayer.state.status === 'lobby';
  const standing = raceMode === 'time-trial' || raceMode === 'race';
  raceStart.style.display = raceTimingEnabled && standing ? 'block' : 'none';
  raceHud.textContent = !raceTimingEnabled ? '' : standing
    ? 'GRID READY\narm, then press START'
    : `${raceMode === 'qualifying' ? 'QUALIFY' : 'PRACTICE'} READY\narm and cross start / finish`;
  worker.postMessage({ type: 'race-enabled', enabled: raceTimingEnabled, mode: raceMode, gridSlot: raceGridSlot });
});
raceStart.addEventListener('click', () => worker.postMessage({ type: 'race-countdown-start' }));

function persistRaceResult(status: RaceResult['status'], raceUs: number | null): void {
  if (!raceScorer || (!raceScorer.laps.length && status !== 'dnf')) return;
  const result = raceScorer.result(
    currentRaceTrackId, currentRaceTrackName, activeAircraftId, raceMode, status, raceUs,
  );
  const results = storeRaceResult(result);
  const bests = personalBests(results, currentRaceTrackId, activeAircraftId, raceMode);
  racePersonalBestLapUs = bests.lapUs ?? 0;
  if (resultsEl.classList.contains('open')) refreshRaceResults();
}

function armingBlockText(flags: number): string {
  const reasons: string[] = [];
  if (flags & 0x80) reasons.push('THROTTLE');
  if (flags & 0x200) reasons.push('BOOT GRACE');
  if (flags & 0x10000000) reasons.push('ARM SWITCH LATCH');
  return reasons.length ? reasons.join(' + ') : `0x${flags.toString(16)}`;
}

// ---------------- debug panel ----------------

let panelOpen = false;
function setPanelOpen(open: boolean): void {
  panelOpen = open;
  panel.style.display = open ? 'block' : 'none';
  configToggle.textContent = open ? 'CLOSE' : 'CONFIG';
  configToggle.setAttribute('aria-expanded', String(open));
}
configToggle.addEventListener('click', () => setPanelOpen(!panelOpen));
window.addEventListener('keydown', (e: KeyboardEvent) => {
  if (e.code === 'Backquote' || e.key === '`' || e.key === '~') {
    e.preventDefault();
    setPanelOpen(!panelOpen);
  } else if (e.key === 'Escape' && panelOpen) {
    setPanelOpen(false);
  } else if (e.key === 'Escape' && pilotDialog.el.classList.contains('open')) {
    pilotDialog.close();
  } else if (e.key === 'Escape' && multiplayerEl.classList.contains('open')) {
    closeMultiplayer();
  } else if (e.key === 'Escape' && screens.active === 'race') {
    if (raceSelect.preRaceOpen) raceSelect.closePreRace();
    else screens.show('landing');
  } else if (
    e.key === 'Escape' && screens.active === 'flight'
    && !trackEditor.isOpen
    && !multiplayerEl.classList.contains('open')
    && !pilotDialog.el.classList.contains('open')
    && !document.getElementById('wizard')
  ) {
    screens.show('landing');
  }
});

// ---------------- screens: landing <-> flight ----------------

const pilotDialog = new PilotProfileDialog();
document.body.appendChild(pilotDialog.el);
const screens = new ScreenManager(document.body);
const landing = new LandingScreen({
  onFly: () => screens.show('flight'),
  onRace: () => screens.show('race'),
  onBuild: () => {
    if (multiplayer.state.status === 'lobby') { toast('leave the multiplayer room before editing the track'); return; }
    screens.show('flight'); // editor overlay sits below the screen layer
    trackEditor.open();
  },
  onMulti: () => { screens.show('flight'); openMultiplayer(); },
  onResults: () => { refreshRaceResults(true); resultsEl.classList.add('open'); },
  onEditProfile: () => pilotDialog.open(),
});
trackEditor.onExit = () => screens.show('landing'); // EXIT / Esc returns to the menu
document.getElementById('screen-root')!.appendChild(landing.el);
screens.register('landing', {
  ...landing.screen(),
  onEnter: () => refreshLandingRecords(),
});
screens.register('flight', { el: null, coversCanvas: false });

// Race area: track select + pre-race. Applying a track is asynchronous
// (worker replies with race-config), so GO TO GRID parks the chosen mode in
// pendingRaceMode and the race-config handler finishes the job.
let pendingRaceMode: RaceMode | null = null;
const DEFAULT_TRACK_ID = 'default-course-v1';

function raceTrackList(): RaceTrackInfo[] {
  const results = loadRaceResults();
  const pbOf = (trackId: string): number | null => {
    let best: number | null = null;
    for (const r of results) {
      if (r.trackId === trackId && r.bestLapUs !== null) best = best === null ? r.bestLapUs : Math.min(best, r.bestLapUs);
    }
    return best;
  };
  const library = loadTrackLibrary();
  const list: RaceTrackInfo[] = [{
    id: 'current', name: currentRaceTrackName, gates: Math.max(0, raceCheckpoints - 1),
    laps: raceLaps || 3, difficultyLabel: 'Loaded', difficultyRating: 1, source: 'CURRENT',
    pbUs: pbOf(currentRaceTrackId), raceable: raceAvailable,
  }];
  if (currentRaceTrackId !== DEFAULT_TRACK_ID) {
    const checkpoints = inferRaceCheckpointIds(COURSE).length;
    list.push({
      id: DEFAULT_TRACK_ID, name: 'Default GP', gates: Math.max(0, checkpoints - 1), laps: 3,
      difficultyLabel: 'Beginner', difficultyRating: 1, source: 'BUILT-IN',
      pbUs: pbOf(DEFAULT_TRACK_ID), raceable: checkpoints >= 2,
    });
  }
  if (currentRaceTrackId !== PHYSICS_TEST_TRACK_ID) {
    list.push({
      id: PHYSICS_TEST_TRACK_ID, name: PHYSICS_TEST_TRACK_NAME,
      gates: PHYSICS_TEST_RACE.checkpointIds.length - 1, laps: PHYSICS_TEST_RACE.laps,
      difficultyLabel: 'Physics test', difficultyRating: 4, source: 'BUILT-IN',
      pbUs: pbOf(PHYSICS_TEST_TRACK_ID), raceable: true,
    });
  }
  for (const track of library) {
    if (track.id === currentRaceTrackId) continue; // already shown as CURRENT
    const difficulty = estimateTrackDifficulty(track);
    const checkpoints = track.race?.checkpointIds.length ?? inferRaceCheckpointIds(track.course).length;
    list.push({
      id: track.id, name: track.name, gates: Math.max(0, checkpoints - 1), laps: track.race?.laps ?? 3,
      difficultyLabel: difficulty.label, difficultyRating: difficulty.rating, source: 'MY LIBRARY',
      pbUs: pbOf(track.id), raceable: checkpoints >= 2,
    });
  }
  return list;
}

function goToGrid(trackId: string, mode: RaceMode): void {
  if (multiplayer.state.status === 'lobby') {
    toast('the room setup controls track and mode during multiplayer');
    screens.show('flight');
    return;
  }
  if (raceTimingEnabled) raceToggle.click(); // re-enter timing so the new mode applies
  raceModeSelect.value = mode;
  if (trackId === 'current') {
    screens.show('flight');
    raceToggle.click(); // toasts if the loaded track has no route
    return;
  }
  if (trackId === DEFAULT_TRACK_ID) {
    pendingRaceMode = mode;
    applyTrackToSim(cloneCourse(COURSE), 'Default GP', null, DEFAULT_TRACK_ID, { ...DEFAULT_TERRAIN });
  } else if (trackId === PHYSICS_TEST_TRACK_ID) {
    pendingRaceMode = mode;
    applyTrackToSim(
      cloneCourse(PHYSICS_TEST_COURSE), PHYSICS_TEST_TRACK_NAME,
      PHYSICS_TEST_RACE, PHYSICS_TEST_TRACK_ID, { ...DEFAULT_TERRAIN },
    );
  } else {
    const track = loadTrackLibrary().find((t) => t.id === trackId);
    if (!track) { toast('track not found in the library'); return; }
    pendingRaceMode = mode;
    applyTrackToSim(cloneCourse(track.course), track.name, track.race, track.id, track.terrain);
  }
  screens.show('flight');
}

const raceSelect = new RaceSelectScreen({
  listTracks: raceTrackList,
  aircraftName: () => AIRCRAFT_PROFILES[activeAircraftId]?.label ?? activeAircraftId,
  formatUs: formatRaceTime,
  currentMode: () => (raceModeSelect.value as RaceMode) || 'time-trial',
  onBack: () => screens.show('landing'),
  onGoToGrid: goToGrid,
});
document.getElementById('screen-root')!.appendChild(raceSelect.el);
screens.register('race', raceSelect.screen());
landing.setPilot(bootPilotProfile);

/** Lobby entry identity chip — mirrors the profile; EDIT opens the dialog. */
const multiPilotChip = document.getElementById('multi-pilot-chip')!;
function renderLobbyPilotChip(): void {
  const profile = loadPilotProfile();
  multiPilotChip.textContent = '';
  if (profile) {
    const avatar = document.createElement('span');
    avatar.className = 'lobby-avatar';
    avatar.style.color = profile.accentColor;
    avatar.innerHTML = AVATAR_SVGS[profile.avatarId]?.(20) ?? '';
    const name = document.createElement('b');
    name.textContent = profile.callsign.toUpperCase();
    multiPilotChip.append(avatar, name);
  } else {
    const name = document.createElement('b');
    name.textContent = 'NO PILOT';
    const hint = document.createElement('span');
    hint.className = 'lobby-chip-hint';
    hint.textContent = 'create a profile to fly with friends';
    multiPilotChip.append(name, hint);
  }
}
renderLobbyPilotChip();
document.getElementById('multi-pilot-edit')!.addEventListener('click', (event) => {
  (event.currentTarget as HTMLButtonElement).blur();
  pilotDialog.open();
});

pilotDialog.onSave((profile) => {
  landing.setPilot(profile);
  multiName.value = profile.callsign;
  renderLobbyPilotChip();
});
document.getElementById('menu-toggle')!.addEventListener('click', (event) => {
  (event.currentTarget as HTMLButtonElement).blur();
  screens.show('landing');
});

/** Landing ticker + RACE badge from local session history. */
function refreshLandingRecords(): void {
  const results = loadRaceResults();
  const bestByTrack = new Map<string, number>();
  for (const r of results) {
    if (r.bestLapUs === null) continue;
    const prev = bestByTrack.get(r.trackName);
    if (prev === undefined || r.bestLapUs < prev) bestByTrack.set(r.trackName, r.bestLapUs);
  }
  const entries = [...bestByTrack.entries()]
    .sort((a, b) => a[1] - b[1])
    .slice(0, 4)
    .map(([track, us]) => ({ label: track.toUpperCase(), value: `PB ${formatRaceTime(us)}` }));
  landing.setTicker(entries);
  const overallBest = entries.length ? Math.min(...bestByTrack.values()) : null;
  landing.setRaceBadge(overallBest === null ? '' : `PB ${formatRaceTime(overallBest)}`);
}

screens.show('landing');

function buildPanel(): void {
  panel.innerHTML = `
    <h3>view</h3>
    <label>crash on impact <input id="p-crash-enabled" type="checkbox" ${crashModeEnabled ? 'checked' : ''}></label>
    <label>FOV <input id="p-fov" type="range" min="60" max="140" value="${settings.fovDeg}"><span id="p-fov-v">${settings.fovDeg}</span></label>
    <label>camera tilt <input id="p-tilt" type="range" min="0" max="60" value="${settings.cameraTiltDeg}"><span id="p-tilt-v">${settings.cameraTiltDeg}°</span></label>
    <label>render sharpness <input id="p-res" type="range" min="50" max="200" step="5" value="${Math.round(settings.resolutionScale * 100)}"><span id="p-res-v">${renderer.resolutionDescription()}</span></label>
    <label>automatic quality <input id="p-auto-quality" type="checkbox" ${settings.autoQuality ? 'checked' : ''}><span>protect 60 fps</span></label>
    <label>lens <select id="p-lens">${Object.values(LENS_PROFILES).map(
      (p) => `<option value="${p.id}" ${p.id === settings.lensProfile ? 'selected' : ''}>${p.label}</option>`,
    ).join('')}</select></label>
    <label>lens effect <input id="p-fisheye" type="range" min="0" max="100" value="${Math.round(settings.fisheyeStrength * 100)}"><span id="p-fisheye-v">${Math.round(settings.fisheyeStrength * 100)}%</span></label>
    <label>Betaflight OSD <input id="p-osd" type="checkbox" ${settings.osdEnabled !== false ? 'checked' : ''}><span>real osd.c overlay</span></label>
    <label>practice reset <button id="p-reset-set">Set here (L)</button><button id="p-reset-clear">Clear</button><span id="p-reset-status">default</span></label>
    <h3>battery</h3>
    <label>pack behavior <select id="p-battery-mode" style="width:180px"><option value="realistic" ${batteryMode === 'realistic' ? 'selected' : ''}>Realistic · depletes</option><option value="ideal" ${batteryMode === 'ideal' ? 'selected' : ''}>Infinite · no sag</option><option value="lap-two" ${batteryMode === 'lap-two' ? 'selected' : ''}>Infinite · lap-two feel</option></select></label>
    <div id="p-battery-mode-note" style="color:#8fbf8f"></div>
    <h3>damage</h3>
    <label>preset <select id="p-damage-preset" style="width:110px"><option value="off">Off</option><option value="forgiving">Forgiving</option><option value="realistic">Realistic</option><option value="custom">Custom</option></select></label>
    <label>damage threshold <input id="p-damage-threshold" type="range" min="100" max="400" step="5" value="${Math.round(damagePolicy.thresholdScale * 100)}"><span id="p-damage-threshold-v">${Math.round(damagePolicy.thresholdScale * 100)}%</span></label>
    <label>damage severity <input id="p-damage-severity" type="range" min="0" max="100" value="${Math.round(damagePolicy.severityScale * 100)}"><span id="p-damage-severity-v">${Math.round(damagePolicy.severityScale * 100)}%</span></label>
    <label>camera damage <input id="p-damage-optical" type="range" min="0" max="100" value="${Math.round(damagePolicy.opticalScale * 100)}"><span id="p-damage-optical-v">${Math.round(damagePolicy.opticalScale * 100)}%</span></label>
    <h3>terrain</h3>
    <label>landscape <select id="p-terrain-profile" style="width:145px">${TERRAIN_PROFILES.map((profile) => `<option value="${profile.id}" ${profile.id === terrainSettings.profile ? 'selected' : ''}>${profile.label}</option>`).join('')}</select></label>
    <label>surface <select id="p-terrain-theme" style="width:145px">${TERRAIN_THEMES.map((theme) => `<option value="${theme.id}" ${theme.id === terrainSettings.theme ? 'selected' : ''}>${theme.label}</option>`).join('')}</select></label>
    <label>relief <input id="p-terrain-amplitude" type="range" min="25" max="200" step="5" value="${Math.round(terrainSettings.amplitudeScale * 100)}"><span id="p-terrain-amplitude-v">${Math.round(terrainSettings.amplitudeScale * 100)}%</span></label>
    <label>terrain seed <input id="p-terrain-seed" type="number" step="1" value="${terrainSettings.seed}" style="width:90px"></label>
    <h3>wind</h3>
    <label>enabled <input id="p-wind-enabled" type="checkbox" ${windSettings.enabled ? 'checked' : ''}></label>
    <label>toward heading <input id="p-wind-direction" type="number" min="0" max="359" step="1" value="${Math.round(windSettings.directionDeg)}"><span>°</span></label>
    <label>speed <input id="p-wind-speed" type="range" min="0" max="20" step="0.5" value="${windSettings.speedMs}"><span id="p-wind-speed-v">${windSettings.speedMs.toFixed(1)} m/s</span></label>
    <label>gusts <input id="p-wind-gust" type="range" min="0" max="100" step="5" value="${Math.round(windSettings.gustStrength * 100)}"><span id="p-wind-gust-v">${Math.round(windSettings.gustStrength * 100)}%</span></label>
    <label>wind seed <input id="p-wind-seed" type="number" step="1" value="${windSettings.seed}" style="width:90px"></label>
    <h3>analog video link</h3>
    <label>signal effects <input id="p-video-enabled" type="checkbox" ${videoLinkSettings.enabled ? 'checked' : ''}></label>
    <label>VTX power <select id="p-video-power"><option value="25">25 mW</option><option value="100">100 mW</option><option value="400">400 mW</option><option value="1000">1 W</option></select></label>
    <label>range scale <input id="p-video-range" type="range" min="25" max="200" step="5" value="${Math.round(videoLinkSettings.rangeScale * 100)}"><span id="p-video-range-v">${Math.round(videoLinkSettings.rangeScale * 100)}%</span></label>
    <label>interference <input id="p-video-interference" type="range" min="0" max="100" step="5" value="${Math.round(videoLinkSettings.interference * 100)}"><span id="p-video-interference-v">${Math.round(videoLinkSettings.interference * 100)}%</span></label>
    <h3>aircraft</h3>
    <label>model <select id="p-aircraft">${AIRCRAFT_PROFILE_LIST.map(
      (p) => `<option value="${p.id}" ${p.id === activeAircraftId ? 'selected' : ''}>${p.label}</option>`,
    ).join('')}</select></label>
    <div id="p-aircraft-description" style="color:#6b7f90"></div>
    <div id="p-aircraft-active" style="color:#8fbf8f">waiting for worker confirmation…</div>
    <div id="p-fc-battery" style="color:#8fbf8f">FC battery: waiting…</div>
    <h3>gamepad</h3>
    <label>device <select id="p-gp-select"><option value="auto">auto</option></select></label>
    <div id="p-gp-live">none detected — focus this tab and move a stick / press a button</div>
    <div id="p-gp-status"></div>
    <div>
      <button id="p-cal">Calibrate…</button>
      <button id="p-preset-radio">radio preset</button>
      <button id="p-preset-xbox">xbox preset</button>
    </div>
    <h3>PID tune <button id="p-pid-refresh">Read</button> <button id="p-pid-apply">Apply+Save</button></h3>
    <div id="p-pid-grid"></div>
    <h3>rates (ACTUAL) <button id="p-rate-refresh" aria-label="Read rates from FC">Read</button> <button id="p-rate-apply" aria-label="Apply and save rates">Apply+Save</button></h3>
    <div id="p-rate-grid"></div>
    <h3>Betaflight CLI (paste diff, then Apply)</h3>
    <textarea id="p-cli" placeholder="set p_pitch = 55&#10;set roll_srate = 70&#10;save"></textarea>
    <button id="p-cli-send">Apply to FC</button>
    <div id="cli-out"></div>
    <h3>lap replays</h3>
    <button id="p-ghost-toggle">${ghostEnabled ? 'Ghost ON' : 'Ghost OFF'}</button>
    <button id="p-replay-watch">Watch FPV</button>
    <select id="p-replay-select" style="width:100%;margin:4px 0" aria-label="saved lap replay"></select>
    <div><button id="p-replay-export">Export</button><button id="p-replay-vd-export">VelociDrone inputs</button><button id="p-replay-import">Import</button><button id="p-replay-delete">Delete</button></div>
    <input id="p-replay-file" type="file" accept="application/json,.fpvreplay.json" hidden>
    <div id="p-ghost-status">loading…</div>
    <h3>pilot training</h3>
    <label>drill <select id="p-training-mode"><option value="off">Off</option><option value="precision">Gate precision · 20</option><option value="consistency">Lap consistency · 5</option></select></label>
    <div id="p-training-status" style="color:#8fbf8f"></div>
    <h3>blackbox</h3>
    <button id="p-bbl">Download latest .BF</button>
    <h3>impact playback</h3>
    <div>
      <button id="p-test-arm">arm/disarm test</button>
      <button id="p-test-hover">set 32% test throttle</button>
      <button id="p-test-idle">set throttle low</button>
    </div>
    <div>
      <button id="p-impact-forward">end-over-end</button>
      <button id="p-impact-lateral">cartwheel</button>
      <button id="p-impact-diagonal">diagonal</button>
    </div>
    <div>
      <button id="p-prop-up">bend prop up</button>
      <button id="p-prop-down">bend prop down</button>
      <button id="p-prop-bind">bind prop</button>
      <button id="p-prop-crumple">crumple prop</button>
      <button id="p-prop-snap">snap blade</button>
      <button id="p-arm-delam">delaminate arm</button>
      <button id="p-damage-light">fixed light damage</button>
      <button id="p-damage-moderate">fixed moderate damage</button>
      <button id="p-damage-severe">fixed severe flyable damage</button>
      <button id="p-lens-crack">crack FPV lens</button>
      <button id="p-camera-defocus">shift camera focus</button>
      <button id="p-prop-random">random flyable damage</button>
    </div>
    <h3>tuning bridge</h3>
    <div>edit <b>tuning/params.json</b> — applies live.<br>telemetry sessions →
    <b>tuning/telemetry/</b> on disarm.</div>
  `;
  const bind = (id: string, cb: (v: number) => void, label: string, fmt: (v: number) => string) => {
    const el = document.getElementById(id) as HTMLInputElement;
    el.addEventListener('input', () => {
      const v = Number(el.value);
      cb(v);
      renderer.applySettings();
      document.getElementById(`${id}-v`)!.textContent = fmt(v);
      saveRenderSettings();
    });
    void label;
  };
  bind('p-fov', (v) => (settings.fovDeg = v), 'fov', (v) => `${v}`);
  bind('p-tilt', (v) => (settings.cameraTiltDeg = v), 'tilt', (v) => `${v}°`);
  bind('p-res', (v) => {
    settings.resolutionScale = v / 100;
    renderer.setAdaptiveResolutionScale(settings.autoQuality
      ? adaptiveResolution.setRequested(settings.resolutionScale)
      : adaptiveResolution.reset(settings.resolutionScale));
  }, 'res', () => renderer.resolutionDescription());
  bind('p-fisheye', (v) => (settings.fisheyeStrength = v / 100), 'fisheye', (v) => `${v}%`);
  const batterySelect = document.getElementById('p-battery-mode') as HTMLSelectElement;
  const batteryNote = document.getElementById('p-battery-mode-note')!;
  const syncBatteryNote = (): void => {
    batteryNote.textContent = batteryMode === 'ideal'
      ? '25.2 V forever · unlimited current · no sag'
      : batteryMode === 'lap-two'
        ? 'infinite capacity · long pulls droop · throttle relief recovers'
        : 'full LiPo sag, recovery, depletion, and brownout';
  };
  syncBatteryNote();
  batterySelect.addEventListener('change', () => {
    applyBatteryMode(batterySelect.value as BatteryMode);
    syncBatteryNote();
    toast(`battery: ${batterySelect.options[batterySelect.selectedIndex].text}`);
  });
  (document.getElementById('p-lens') as HTMLSelectElement).addEventListener('change', (e) => {
    settings.lensProfile = (e.currentTarget as HTMLSelectElement).value as LensProfileId;
    renderer.applySettings();
    saveRenderSettings();
  });
  (document.getElementById('p-osd') as HTMLInputElement).addEventListener('change', (event) => {
    settings.osdEnabled = (event.currentTarget as HTMLInputElement).checked;
    renderer.setOsdEnabled(settings.osdEnabled);
    saveRenderSettings();
  });
  (document.getElementById('p-auto-quality') as HTMLInputElement).addEventListener('change', (event) => {
    settings.autoQuality = (event.currentTarget as HTMLInputElement).checked;
    renderer.setAdaptiveResolutionScale(adaptiveResolution.reset(settings.resolutionScale));
    renderer.applySettings(); saveRenderSettings();
    document.getElementById('p-res-v')!.textContent = renderer.resolutionDescription();
  });
  document.getElementById('p-ghost-toggle')!.addEventListener('click', () => {
    ghostEnabled = !ghostEnabled;
    localStorage.setItem(GHOST_ENABLED_KEY, String(ghostEnabled));
    document.getElementById('p-ghost-toggle')!.textContent = ghostEnabled ? 'Ghost ON' : 'Ghost OFF';
    if (!ghostEnabled) renderer.removeRemotePilot('__best_lap_ghost__');
  });
  document.getElementById('p-replay-watch')!.addEventListener('click', startReplay);
  (document.getElementById('p-replay-select') as HTMLSelectElement).addEventListener('change', (event) => {
    replayGhost = replayChoices[Number((event.currentTarget as HTMLSelectElement).value)] ?? activeGhost;
  });
  document.getElementById('p-replay-export')!.addEventListener('click', () => {
    if (!replayGhost) { toast('No replay selected.'); return; }
    const url = URL.createObjectURL(new Blob([JSON.stringify(replayGhost)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${currentRaceTrackName.replace(/[^a-z0-9_-]+/gi, '-').slice(0, 48) || 'lap'}-${Math.round(replayGhost.lapMs)}.fpvreplay.json`;
    link.click(); URL.revokeObjectURL(url);
  });
  document.getElementById('p-replay-vd-export')!.addEventListener('click', () => {
    if (!replayGhost) { toast('No replay selected.'); return; }
    try {
      const trace = buildVelocidroneInputTrace(replayGhost, currentRaceTrackName);
      const url = URL.createObjectURL(new Blob([JSON.stringify(trace)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `${currentRaceTrackName.replace(/[^a-z0-9_-]+/gi, '-').slice(0, 48) || 'lap'}-${Math.round(replayGhost.lapMs)}.vdinput.json`;
      link.click(); URL.revokeObjectURL(url);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Input export failed.', 5000);
    }
  });
  const replayFile = document.getElementById('p-replay-file') as HTMLInputElement;
  document.getElementById('p-replay-import')!.addEventListener('click', () => replayFile.click());
  replayFile.addEventListener('change', () => {
    const file = replayFile.files?.[0]; replayFile.value = '';
    if (!file) return;
    if (file.size > 5_000_000) { toast('Replay rejected: file is larger than 5 MB.'); return; }
    void file.text().then((text) => {
      const parsed: unknown = JSON.parse(text);
      if (!validGhostLap(parsed)) throw new Error('Replay file is invalid or outside safe limits.');
      storeGhostLap(parsed);
      refreshActiveGhost();
      toast(parsed.environmentId === currentGhostEnvironmentId() && parsed.aircraftId === activeAircraftId
        ? 'Replay imported.' : 'Replay imported for a different track/setup.');
    }).catch((error) => toast(error instanceof Error ? error.message : 'Replay import failed.', 5000));
  });
  const replayDelete = document.getElementById('p-replay-delete') as HTMLButtonElement;
  replayDelete.addEventListener('click', () => {
    if (!replayGhost) { toast('No replay selected.'); return; }
    if (replayDelete.dataset.confirm !== 'yes') {
      replayDelete.dataset.confirm = 'yes'; replayDelete.textContent = 'Confirm delete';
      setTimeout(() => { replayDelete.dataset.confirm = ''; replayDelete.textContent = 'Delete'; }, 4000);
      return;
    }
    removeGhostLap(replayGhost); replayGhost = null; refreshActiveGhost();
    replayDelete.dataset.confirm = ''; replayDelete.textContent = 'Delete'; toast('Replay deleted.');
  });
  refreshActiveGhost();

  const trainingSelect = document.getElementById('p-training-mode') as HTMLSelectElement;
  const trainingStatus = document.getElementById('p-training-status')!;
  const refreshTrainingStatus = (): void => {
    const key = trainingMode === 'off' ? '' : trainingRecordKey(currentGhostEnvironmentId(), activeAircraftId, trainingMode);
    const best = key ? loadTrainingRecords().find((record) => record.key === key)?.score : undefined;
    trainingStatus.textContent = trainingMode === 'off'
      ? 'Select a drill, then enable RACE.'
      : `${trainingMode === 'precision' ? 'Fly through the center of 20 gates.' : 'Complete five laps with minimum time spread.'}${best === undefined ? '' : ` Best ${best}%.`}`;
  };
  trainingSelect.value = trainingMode;
  trainingSelect.addEventListener('change', () => {
    if (raceTimingEnabled) {
      trainingSelect.value = trainingMode;
      toast('finish the current timed session before changing drills');
      return;
    }
    trainingMode = trainingSelect.value as TrainingMode;
    localStorage.setItem(TRAINING_MODE_KEY, trainingMode);
    if (trainingMode !== 'off') raceModeSelect.value = 'practice';
    trainingSession = null;
    trainingProgress = null;
    refreshTrainingStatus();
    toast(trainingMode === 'off' ? 'training drill off' : `${trainingMode} drill ready · enable RACE and fly`);
  });
  refreshTrainingStatus();

  const damagePreset = document.getElementById('p-damage-preset') as HTMLSelectElement;
  const damageThreshold = document.getElementById('p-damage-threshold') as HTMLInputElement;
  const damageSeverity = document.getElementById('p-damage-severity') as HTMLInputElement;
  const damageOptical = document.getElementById('p-damage-optical') as HTMLInputElement;
  const syncDamageControls = (): void => {
    damagePreset.value = damagePresetFor(damagePolicy);
    damageThreshold.value = String(Math.round(damagePolicy.thresholdScale * 100));
    damageSeverity.value = String(Math.round(damagePolicy.severityScale * 100));
    damageOptical.value = String(Math.round(damagePolicy.opticalScale * 100));
    document.getElementById('p-damage-threshold-v')!.textContent = `${damageThreshold.value}%`;
    document.getElementById('p-damage-severity-v')!.textContent = `${damageSeverity.value}%`;
    document.getElementById('p-damage-optical-v')!.textContent = `${damageOptical.value}%`;
  };
  syncDamageControls();
  damagePreset.addEventListener('change', () => {
    if (damagePreset.value === 'custom') return;
    applyDamagePolicy({ ...DAMAGE_PRESETS[damagePreset.value as Exclude<DamagePresetId, 'custom'>] });
    syncDamageControls();
  });
  const customDamage = (): void => {
    applyDamagePolicy({
      enabled: Number(damageSeverity.value) > 0,
      thresholdScale: Number(damageThreshold.value) / 100,
      severityScale: Number(damageSeverity.value) / 100,
      opticalScale: Number(damageOptical.value) / 100,
    });
    syncDamageControls();
  };
  damageThreshold.addEventListener('input', customDamage);
  damageSeverity.addEventListener('input', customDamage);
  damageOptical.addEventListener('input', customDamage);

  const terrainProfile = document.getElementById('p-terrain-profile') as HTMLSelectElement;
  const terrainTheme = document.getElementById('p-terrain-theme') as HTMLSelectElement;
  const terrainAmplitude = document.getElementById('p-terrain-amplitude') as HTMLInputElement;
  const terrainSeed = document.getElementById('p-terrain-seed') as HTMLInputElement;
  const updateTerrain = (): void => {
    if (terrainProfile.value === 'heightmap' && !terrainSettings.heightmap) {
      terrainProfile.value = terrainSettings.profile;
      toast('import a heightmap in the Track Editor first');
      return;
    }
    applyTerrainSettings({
      profile: terrainProfile.value as TerrainProfileId,
      theme: terrainTheme.value as TerrainThemeId,
      amplitudeScale: Number(terrainAmplitude.value) / 100,
      seed: Number(terrainSeed.value),
      ...(terrainProfile.value === 'heightmap' ? { heightmap: terrainSettings.heightmap } : {}),
    });
  };
  terrainProfile.addEventListener('change', updateTerrain);
  terrainTheme.addEventListener('change', updateTerrain);
  terrainAmplitude.addEventListener('input', () => {
    document.getElementById('p-terrain-amplitude-v')!.textContent = `${terrainAmplitude.value}%`;
  });
  terrainAmplitude.addEventListener('change', updateTerrain);
  terrainSeed.addEventListener('change', updateTerrain);

  const windEnabled = document.getElementById('p-wind-enabled') as HTMLInputElement;
  const windDirection = document.getElementById('p-wind-direction') as HTMLInputElement;
  const windSpeed = document.getElementById('p-wind-speed') as HTMLInputElement;
  const windGust = document.getElementById('p-wind-gust') as HTMLInputElement;
  const windSeed = document.getElementById('p-wind-seed') as HTMLInputElement;
  const updateWind = (): void => applyWindSettings({
    enabled: windEnabled.checked,
    directionDeg: Number(windDirection.value),
    speedMs: Number(windSpeed.value),
    gustStrength: Number(windGust.value) / 100,
    seed: Number(windSeed.value),
  });
  windEnabled.addEventListener('change', updateWind);
  windDirection.addEventListener('change', updateWind);
  windSpeed.addEventListener('input', () => {
    document.getElementById('p-wind-speed-v')!.textContent = `${Number(windSpeed.value).toFixed(1)} m/s`;
  });
  windSpeed.addEventListener('change', updateWind);
  windGust.addEventListener('input', () => {
    document.getElementById('p-wind-gust-v')!.textContent = `${windGust.value}%`;
  });
  windGust.addEventListener('change', updateWind);
  windSeed.addEventListener('change', updateWind);

  const videoEnabled = document.getElementById('p-video-enabled') as HTMLInputElement;
  const videoPower = document.getElementById('p-video-power') as HTMLSelectElement;
  const videoRange = document.getElementById('p-video-range') as HTMLInputElement;
  const videoInterference = document.getElementById('p-video-interference') as HTMLInputElement;
  videoPower.value = String(videoLinkSettings.powerMw);
  const updateVideoLink = (): void => applyVideoLinkSettings({
    enabled: videoEnabled.checked,
    powerMw: Number(videoPower.value) as VideoLinkSettings['powerMw'],
    rangeScale: Number(videoRange.value) / 100,
    interference: Number(videoInterference.value) / 100,
  });
  videoEnabled.addEventListener('change', updateVideoLink);
  videoPower.addEventListener('change', updateVideoLink);
  videoRange.addEventListener('input', () => {
    document.getElementById('p-video-range-v')!.textContent = `${videoRange.value}%`;
  });
  videoRange.addEventListener('change', updateVideoLink);
  videoInterference.addEventListener('input', () => {
    document.getElementById('p-video-interference-v')!.textContent = `${videoInterference.value}%`;
  });
  videoInterference.addEventListener('change', updateVideoLink);

  const crashEnabled = document.getElementById('p-crash-enabled') as HTMLInputElement;
  crashEnabled.addEventListener('change', () => {
    crashModeEnabled = crashEnabled.checked;
    worker.postMessage({ type: 'crash-mode', enabled: crashModeEnabled });
  });

  const aircraftSelect = document.getElementById('p-aircraft') as HTMLSelectElement;
  const aircraftDescription = document.getElementById('p-aircraft-description')!;
  const showAircraftDescription = (): void => {
    const p = AIRCRAFT_PROFILE_LIST.find((candidate) => candidate.id === activeAircraftId)!;
    aircraftDescription.textContent = `${p.description}${p.confidence === 'tuned' ? '' : ' · baseline estimate'}`;
  };
  showAircraftDescription();
  aircraftSelect.addEventListener('change', () => {
    if (!isAircraftProfileId(aircraftSelect.value)) return;
    const requestedAircraftId = aircraftSelect.value;
    requestAircraftProfile(requestedAircraftId, true);
    showAircraftDescription();
  });

  // gamepad device selection + calibration
  const gpSelect = document.getElementById('p-gp-select') as HTMLSelectElement;
  let knownIds = '';
  const refreshDeviceList = (): void => {
    const ids = input.rawPads.map((p) => p.id);
    const sig = ids.join('|') + '::' + input.selectedDeviceId;
    if (sig === knownIds) return;
    knownIds = sig;
    gpSelect.innerHTML =
      `<option value="auto">auto</option>` +
      `<option value="keyboard" ${input.selectedDeviceId === 'keyboard' ? 'selected' : ''}>keyboard</option>` +
      ids
        .map(
          (id) =>
            `<option value="${id.replace(/"/g, '&quot;')}" ${id === input.selectedDeviceId ? 'selected' : ''}>${id.slice(0, 44)}</option>`,
        )
        .join('');
    if (input.selectedDeviceId === 'auto') gpSelect.value = 'auto';
    if (input.selectedDeviceId === 'keyboard') gpSelect.value = 'keyboard';
  };
  gpSelect.addEventListener('change', () => {
    input.selectDevice(gpSelect.value);
    toast(`input device: ${gpSelect.value === 'auto' ? 'auto-select' : gpSelect.value.slice(0, 40)}`);
  });

  const calTargetId = (): string | null =>
    input.activePad?.id ?? (input.selectedDeviceId !== 'auto' ? input.selectedDeviceId : null);

  document.getElementById('p-cal')!.addEventListener('click', () => {
    const id = calTargetId();
    if (!id || !input.rawPads.some((p) => p.id === id)) {
      toast('no gamepad detected — connect it, focus this tab, move a stick');
      return;
    }
    startCalibration(input, id, (saved) => {
      toast(saved ? 'calibration saved — sticks are live' : 'calibration cancelled');
    });
  });
  document.getElementById('p-preset-radio')!.addEventListener('click', () => {
    const id = calTargetId();
    if (!id) return toast('no gamepad detected');
    input.applyPreset(id, 'radio');
    toast('radio preset: AETR on axes 0-3, arm switch on axis 4 (CH5)');
  });
  document.getElementById('p-preset-xbox')!.addEventListener('click', () => {
    const id = calTargetId();
    if (!id) return toast('no gamepad detected');
    input.applyPreset(id, 'xbox');
    toast('xbox preset applied');
  });
  // expose for the frame loop
  (window as unknown as { __refreshDeviceList?: () => void }).__refreshDeviceList = refreshDeviceList;

  // ---- PID grid ----
  const PID_AXES = ['roll', 'pitch', 'yaw'] as const;
  // Betaflight 2025.12 uses D Max (d_max_*); the older D Min names are no
  // longer valid CLI settings.
  const PID_COLS = ['p', 'i', 'd', 'd_max', 'f'] as const;
  const pidName = (col: string, axis: string): string => `${col}_${axis}`;
  const pidGrid = document.getElementById('p-pid-grid')!;
  pidGrid.innerHTML =
    `<table style="width:100%; text-align:center; border-collapse:collapse">
      <tr><th></th>${PID_COLS.map((c) => `<th>${c.toUpperCase()}</th>`).join('')}</tr>
      ${PID_AXES.map(
        (ax) =>
          `<tr><td style="text-align:left">${ax}</td>${PID_COLS.map(
            (c) =>
              `<td><input type="number" min="0" max="500" id="pid-${pidName(c, ax)}" style="width:44px" disabled></td>`,
          ).join('')}</tr>`,
      ).join('')}
    </table>
    <div id="p-pid-status" style="color:#6b7f90">press Read to load from the FC</div>`;
  const pidStatus = () => document.getElementById('p-pid-status')!;

  document.getElementById('p-pid-refresh')!.addEventListener('click', () => {
    pidReadPending = true;
    pidStatus().textContent = 'reading…';
    const gets = PID_AXES.flatMap((ax) => PID_COLS.map((c) => `get ${pidName(c, ax)}`)).join('\n');
    worker.postMessage({ type: 'cli', text: gets });
  });

  document.getElementById('p-pid-apply')!.addEventListener('click', () => {
    const sets: string[] = [];
    for (const ax of PID_AXES) {
      for (const c of PID_COLS) {
        const name = pidName(c, ax);
        const el = document.getElementById(`pid-${name}`) as HTMLInputElement;
        if (el.disabled || el.value === '') continue;
        const v = Number(el.value);
        if (Number.isFinite(v) && v !== pidValues[name]) sets.push(`set ${name} = ${Math.round(v)}`);
      }
    }
    if (!sets.length) {
      pidStatus().textContent = 'no changes';
      return;
    }
    sets.push('save');
    worker.postMessage({ type: 'cli', text: sets.join('\n') });
    pidStatus().textContent = `applied ${sets.length - 1} change(s) — FC rebooting (arming ready in ~6s)`;
    toast('PIDs saved — FC rebooting, arm available in ~6s');
  });

  // ---- ACTUAL rates grid ----
  const rateGrid = document.getElementById('p-rate-grid')!;
  rateGrid.innerHTML =
    `<table style="width:100%; text-align:center; border-collapse:collapse">
      <tr><th></th>${RATE_COLS.map((c) => `<th>${c.label}</th>`).join('')}</tr>
      ${RATE_AXES.map(
        (ax) =>
          `<tr><td style="text-align:left">${ax}</td>${RATE_COLS.map((c) => {
            const name = rateName(c.key, ax);
            return `<td><input type="number" min="0" max="${c.max}" step="${c.scale}" id="rate-${name}" style="width:62px" disabled></td>`;
          }).join('')}</tr>`,
      ).join('')}
    </table>
    <div id="p-rate-status" style="color:#6b7f90">press Read to load from the FC</div>`;
  const rateStatus = () => document.getElementById('p-rate-status')!;

  document.getElementById('p-rate-refresh')!.addEventListener('click', () => {
    rateReadPending = true;
    rateStatus().textContent = 'reading…';
    const gets = [
      'get rates_type',
      ...RATE_AXES.flatMap((ax) => RATE_COLS.map((c) => `get ${rateName(c.key, ax)}`)),
    ];
    worker.postMessage({ type: 'cli', text: gets.join('\n') });
  });

  document.getElementById('p-rate-apply')!.addEventListener('click', () => {
    if (!ratesAreActual) {
      rateStatus().textContent = 'active profile is not ACTUAL — switch rates type before editing';
      return;
    }
    const sets: string[] = [];
    for (const ax of RATE_AXES) {
      for (const c of RATE_COLS) {
        const name = rateName(c.key, ax);
        const el = document.getElementById(`rate-${name}`) as HTMLInputElement;
        if (el.disabled || el.value === '') continue;
        const rawValue = Math.round(Number(el.value) / c.scale);
        if (Number.isFinite(rawValue) && rawValue !== rateValues[name]) sets.push(`set ${name} = ${rawValue}`);
      }
    }
    if (!sets.length) {
      rateStatus().textContent = 'no changes';
      return;
    }
    const changed = sets.length;
    sets.push('save');
    worker.postMessage({ type: 'cli', text: sets.join('\n') });
    rateStatus().textContent = `applied ${changed} change(s) — FC rebooting (arming ready in ~6s)`;
    toast('rates saved — FC rebooting, arm available in ~6s');
  });

  document.getElementById('p-bbl')!.addEventListener('click', () => {
    worker.postMessage({ type: 'download-blackbox' });
  });
  document.getElementById('p-test-arm')!.addEventListener('click', () => input.toggleArm());
  document.getElementById('p-test-hover')!.addEventListener('click', () => input.setKeyboardThrottle(0.32));
  document.getElementById('p-test-idle')!.addEventListener('click', () => input.setKeyboardThrottle(0));
  document.getElementById('p-reset-set')!.addEventListener('click', () => setPracticeReset());
  document.getElementById('p-reset-clear')!.addEventListener('click', () => worker.postMessage({ type: 'practice-reset-clear' }));
  for (const direction of ['forward', 'lateral', 'diagonal'] as const) {
    document.getElementById(`p-impact-${direction}`)!.addEventListener('click', () => {
      worker.postMessage({ type: 'impact-playback', direction });
      setPanelOpen(false);
    });
  }
  for (const [id, bend] of [['p-prop-up', 0.55], ['p-prop-down', -0.62], ['p-prop-bind', -1]] as const) {
    document.getElementById(id)!.addEventListener('click', () => {
      worker.postMessage({ type: 'prop-damage-playback', motor: 0, bend });
      setPanelOpen(false);
    });
  }
  document.getElementById('p-prop-crumple')!.addEventListener('click', () => {
    worker.postMessage({ type: 'prop-damage-playback', motor: 0, crumple: 0.8 });
    setPanelOpen(false);
  });
  document.getElementById('p-prop-snap')!.addEventListener('click', () => {
    worker.postMessage({ type: 'prop-damage-playback', motor: 0, bladesMissing: 1 });
    setPanelOpen(false);
  });
  document.getElementById('p-arm-delam')!.addEventListener('click', () => {
    worker.postMessage({ type: 'prop-damage-playback', motor: 0, armDelamination: 0.65 });
    setPanelOpen(false);
  });
  for (const level of ['light', 'moderate', 'severe'] as const) {
    document.getElementById(`p-damage-${level}`)!.addEventListener('click', () => {
      worker.postMessage({ type: 'damage-fixed-playback', level });
      setPanelOpen(false);
    });
  }
  document.getElementById('p-lens-crack')!.addEventListener('click', () => {
    worker.postMessage({ type: 'camera-damage-playback', kind: 'crack' });
    setPanelOpen(false);
  });
  document.getElementById('p-camera-defocus')!.addEventListener('click', () => {
    worker.postMessage({ type: 'camera-damage-playback', kind: 'defocus' });
    setPanelOpen(false);
  });
  document.getElementById('p-prop-random')!.addEventListener('click', () => {
    worker.postMessage({ type: 'prop-damage-random-flyable' });
    setPanelOpen(false);
  });

  document.getElementById('p-cli-send')!.addEventListener('click', () => {
    const text = (document.getElementById('p-cli') as HTMLTextAreaElement).value;
    if (text.trim()) worker.postMessage({ type: 'cli', text });
  });
}
buildPanel();

let pidReadPending = false;
const pidValues: Record<string, number> = {};
let rateReadPending = false;
let ratesAreActual = false;
const rateValues: Record<string, number> = {};
let evidenceTracePending: {
  resolve: (trace: import('./experiments/physics-evidence-trace').PhysicsEvidenceTrace) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
} | null = null;

async function persistLiveBlackbox(msg: {
  streamId: string;
  sourceId: string;
  name: string;
  offset: number;
  size: number;
  final: boolean;
  data: ArrayBuffer;
  summary: unknown;
}): Promise<void> {
  const query = new URLSearchParams({
    stream: msg.streamId,
    source: msg.sourceId,
    name: msg.name,
    offset: String(msg.offset),
    size: String(msg.size),
    final: msg.final ? '1' : '0',
  });
  try {
    const response = await fetch(`/__tuning/blackbox?${query}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-FPVsim-Blackbox-Summary': JSON.stringify(msg.summary),
      },
      body: msg.data,
    });
    if (!response.ok) throw new Error(await response.text());
    const result = await response.json();
    if (msg.final && result.file) toast(`Blackbox saved: ${result.file}`, 4500);
  } catch {
    // Static builds have no local tuning bridge. The complete log remains in
    // Betaflight MEMFS and is still available through the download control.
  }
}

let liveBlackboxPersistQueue: Promise<void> = Promise.resolve();
function queueLiveBlackbox(msg: Parameters<typeof persistLiveBlackbox>[0]): void {
  // Preserve byte-offset order even if one local POST takes longer than the
  // next 250 ms worker poll.
  liveBlackboxPersistQueue = liveBlackboxPersistQueue.then(() => persistLiveBlackbox(msg));
}

function beginEvidenceTrace(durationMs: number): Promise<import('./experiments/physics-evidence-trace').PhysicsEvidenceTrace> {
  if (evidenceTracePending) {
    clearTimeout(evidenceTracePending.timer);
    evidenceTracePending.reject(new Error('evidence trace was replaced by a newer capture'));
  }
  worker.postMessage({ type: 'physics-evidence-trace-start', durationMs });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!evidenceTracePending) return;
      evidenceTracePending = null;
      reject(new Error('evidence trace timed out'));
    }, 5 * 60_000);
    evidenceTracePending = { resolve, reject, timer };
  });
}

// ---------------- worker messages ----------------

worker.onmessage = (e) => {
  const msg = e.data;
  if (msg?.type === 'sim-ready') {
    toast('sim ready — Enter to arm, W for throttle', 4000);
    worker.postMessage({ type: 'aircraft-profile', id: activeAircraftId, applyFc: false });
    worker.postMessage({ type: 'terrain-settings', settings: terrainSettings });
    worker.postMessage({ type: 'wind-settings', settings: windSettings });
    worker.postMessage({ type: 'battery-mode', mode: batteryMode });
    void loadInitialParams();
  } else if (msg?.type === 'sim-error') {
    fatal(`sim worker failed:\n${msg.error}`);
  } else if (msg?.type === 'status') {
    toast(msg.text);
  } else if (msg?.type === 'race-config') {
    raceAvailable = Boolean(msg.enabled);
    raceLaps = Number(msg.laps) || 0;
    raceCheckpoints = Number(msg.checkpoints) || 0;
    currentRaceTrackId = typeof msg.trackId === 'string' ? msg.trackId : 'local-track';
    currentRaceTrackName = typeof msg.name === 'string' ? msg.name : 'Race';
    raceToggle.disabled = !raceAvailable;
    raceToggle.title = raceAvailable
      ? `${msg.name} · ${raceLaps} laps · ${raceCheckpoints - 1} gates · ${Number(msg.startSlots) || 1} start slot${Number(msg.startSlots) === 1 ? '' : 's'}${msg.authored ? ' · authored route' : ' · automatic route'}`
      : 'add a start arch and gate to this track';
    if (pendingRaceMode) {
      const mode = pendingRaceMode;
      pendingRaceMode = null;
      if (raceAvailable && !raceTimingEnabled) {
        raceModeSelect.value = mode;
        raceToggle.click();
      } else if (!raceAvailable) {
        toast('this track has no race route — open it in the builder');
      }
    }
    if (raceTimingEnabled) {
      raceStartUs = raceFinishedUs = raceLastLapUs = raceBestLapUs = 0;
      raceLap = raceNextCheckpoint = 0;
      if (raceAvailable) {
        raceHud.textContent = 'RACE READY\narm and cross start / finish';
      } else {
        raceTimingEnabled = false;
        raceToggle.textContent = 'RACE';
        raceToggle.setAttribute('aria-pressed', 'false');
        raceHud.style.display = 'none';
        raceModeSelect.disabled = false;
        raceStart.style.display = 'none';
      }
    }
  } else if (msg?.type === 'race-status') {
    toast(msg.text);
  } else if (msg?.type === 'race-countdown') {
    raceStartUs = raceFinishedUs = raceReactionUs = 0;
    raceHud.textContent = String(msg.count);
    toast(String(msg.count), 700);
  } else if (msg?.type === 'race-countdown-cancelled') {
    raceStartUs = 0;
    raceHud.textContent = 'GRID READY\narm, then press START';
    toast(msg.text, 4200);
  } else if (msg?.type === 'race-false-start') {
    raceStartUs = 0;
    ghostRecording = false; ghostLapStartMs = 0;
    renderer.removeRemotePilot('__best_lap_ghost__');
    raceHud.textContent = 'FALSE START\nreset to grid';
    toast(msg.text, 5000);
  } else if (msg?.type === 'race-session-started') {
    if (!raceStartUs) {
      raceStartUs = Number(msg.atUs) || 0;
      raceLap = 1;
      raceNextCheckpoint = 0;
      raceHud.dataset.goWallMs = String(Date.now());
    }
    raceQualifyingEndUs = Number(msg.endUs) || 0;
  } else if (msg?.type === 'race-session-ended') {
    ghostRecording = false; ghostLapStartMs = 0;
    persistRaceResult(msg.status === 'dnf' ? 'dnf' : 'timed', null);
    if (msg.mode === 'qualifying') {
      raceFinishedUs = Math.max(0, Number(msg.atUs) - raceStartUs);
      toast(`QUALIFY COMPLETE${raceScorer?.bestThreeUs !== Infinity ? ` · best 3 ${formatRaceTime(raceScorer!.bestThreeUs)}` : ''}`, 7000);
    }
  } else if (msg?.type === 'race-event') {
    const event = msg.event;
    if (!raceTimingEnabled) return;
    if (trainingSession && !trainingProgress?.complete) {
      const progress = trainingSession.accept(event);
      if (progress) {
        trainingProgress = progress;
        if (progress.complete) {
          const key = trainingRecordKey(currentGhostEnvironmentId(), activeAircraftId, progress.mode);
          const previous = loadTrainingRecords().find((record) => record.key === key)?.score ?? -1;
          storeTrainingRecord(key, progress.score);
          toast(`${progress.headline}${progress.score > previous ? ' · NEW BEST' : ''}`, 7000);
        }
      }
    }
    if (event.type === 'start') {
      // Multiplayer qualifying owns a synchronized two-minute wall from GO;
      // its first start-line crossing begins lap timing but must not move that
      // session clock. Solo qualifying starts both clocks at this crossing.
      if (!(raceMode === 'qualifying' && raceQualifyingEndUs && raceStartUs)) {
        raceStartUs = event.atUs;
        raceHud.dataset.goWallMs = String(Date.now());
      }
      raceLap = 1; raceNextCheckpoint = event.nextCheckpoint;
      physicsSectorStartSplitUs = 0; physicsSectorAccuracy = []; physicsLastSectorText = '';
      beginGhostLap(event.atUs);
      toast('GO!');
    } else if (event.type === 'tone') {
      raceStartUs = event.atUs; raceLap = 1; raceNextCheckpoint = 0;
      physicsSectorStartSplitUs = 0; physicsSectorAccuracy = []; physicsLastSectorText = '';
      raceHud.dataset.goWallMs = String(Date.now());
      ghostRecording = false; ghostLapStartMs = 0;
      raceStart.style.display = 'none';
      toast('GO!', 1200);
    } else if (event.type === 'holeshot') {
      raceReactionUs = event.reactionUs; raceNextCheckpoint = event.nextCheckpoint;
      physicsSectorStartSplitUs = 0; physicsSectorAccuracy = []; physicsLastSectorText = '';
      beginGhostLap(event.atUs);
      toast(`holeshot ${formatRaceTime(event.reactionUs)}`, 2600);
    } else if (event.type === 'checkpoint') {
      raceLap = event.lap; raceNextCheckpoint = event.nextCheckpoint;
      if (currentRaceTrackId === PHYSICS_TEST_TRACK_ID) {
        physicsSectorAccuracy.push(event.accuracy.radial);
        const sector = physicsTestSectorAt(event.checkpoint);
        if (sector) {
          const sectorUs = Math.max(0, event.splitUs - physicsSectorStartSplitUs);
          const meanRadial = physicsSectorAccuracy.reduce((sum, value) => sum + value, 0)
            / Math.max(1, physicsSectorAccuracy.length);
          const maxRadial = Math.max(0, ...physicsSectorAccuracy);
          const centerScore = Math.round(Math.max(0, 1 - meanRadial) * 100);
          physicsLastSectorText = `${sector.label} ${formatRaceTime(sectorUs)} · CENTER ${centerScore}%`;
          physicsLab.recordRaceMetric({
            at: new Date().toISOString(), lap: event.lap, checkpoint: event.checkpoint,
            sectorId: sector.id, sector: sector.label, focus: sector.focus,
            sectorUs, splitUs: event.splitUs, meanRadial, maxRadial, centerScore,
          });
          physicsSectorStartSplitUs = event.splitUs;
          physicsSectorAccuracy = [];
        }
      }
    } else if (event.type === 'lap') {
      const recordedGhost = ghostRecording
        ? ghostRecorder.finish(
          event.atUs / 1_000, currentRaceTrackId, currentGhostEnvironmentId(), activeAircraftId,
        ) : null;
      if (recordedGhost) {
        storeGhostLap(recordedGhost);
        refreshActiveGhost();
      }
      raceLastLapUs = event.lapUs; raceBestLapUs = event.bestLapUs;
      raceScorer?.addLap(event.lapUs);
      if (raceMode === 'practice' || raceMode === 'qualifying') persistRaceResult('timed', null);
      raceLap = Math.min(event.lap + 1, raceLaps); raceNextCheckpoint = event.nextCheckpoint;
      physicsSectorStartSplitUs = 0; physicsSectorAccuracy = [];
      if (raceMode === 'practice' || raceMode === 'qualifying' || event.lap < raceLaps) beginGhostLap(event.atUs);
      else ghostRecording = false;
      toast(`lap ${event.lap}: ${formatRaceTime(event.lapUs)}${event.lapUs === event.bestLapUs ? ' · BEST' : ''}`, 4200);
    } else if (event.type === 'finish') {
      ghostRecording = false;
      raceFinishedUs = event.raceUs; raceBestLapUs = event.bestLapUs;
      persistRaceResult('complete', event.raceUs);
      toast(`FINISH ${formatRaceTime(event.raceUs)} · best ${formatRaceTime(event.bestLapUs)}`, 7000);
    }
  } else if (msg?.type === 'params-applied') {
    toast(`params applied: ${msg.changed.join(', ') || '(defaults)'}`);
  } else if (msg?.type === 'terrain-applied') {
    const status = document.getElementById('p-reset-status');
    if (status) status.textContent = 'default';
    toast(`${msg.settings.profile} terrain · ${msg.settings.theme} surface`);
  } else if (msg?.type === 'practice-reset') {
    const status = document.getElementById('p-reset-status');
    if (status) status.textContent = msg.active ? 'custom' : 'default';
    toast(String(msg.text));
  } else if (msg?.type === 'wind-applied') {
    toast(msg.settings.enabled
      ? `wind ${Number(msg.settings.speedMs).toFixed(1)} m/s toward ${Math.round(msg.settings.directionDeg)}°`
      : 'wind calm');
  } else if (msg?.type === 'aircraft-profile-applied') {
    const appliedId = String(msg.id);
    if (!isAircraftProfileId(appliedId)) return;
    confirmedAircraftId = appliedId;
    aircraftArmReadyAtMs = msg.rebooting ? performance.now() + 6_500 : performance.now();
    activeAircraftId = appliedId;
    physicsLab.aircraftApplied(appliedId);
    renderer.setCameraOffsetBody(AIRCRAFT_PROFILES[appliedId].params.cameraOffsetBody);
    const active = document.getElementById('p-aircraft-active');
    if (active) active.textContent = `active physics: ${msg.label} · ${Number(msg.mass).toFixed(2)} kg`;
    toast(
      msg.seamless
        ? `${msg.label} live · native FC · flight state preserved`
        : msg.rebooting
          ? `${msg.label} loaded — ${msg.tuneSource} FC tune, rebooting (~6s)`
          : `${msg.label} loaded`,
      5000,
    );
    if (multiplayer.state.rules?.aircraft === confirmedAircraftId
      && appliedLobbyConfigurationHash === multiplayer.state.rules.configurationHash) {
      multiError.textContent = 'Room setup applied. Ready when you are.';
    }
    refreshLobbyReadyControl();
    if (msg.rebooting) setTimeout(refreshLobbyReadyControl, 6_600);
  } else if (msg?.type === 'aircraft-profile-error') {
    if (isAircraftProfileId(msg.activeId)) {
      activeAircraftId = msg.activeId;
      confirmedAircraftId = msg.activeId;
      localStorage.setItem(AIRCRAFT_KEY, activeAircraftId);
      const select = document.getElementById('p-aircraft') as HTMLSelectElement | null;
      if (select) select.value = activeAircraftId;
      const description = document.getElementById('p-aircraft-description');
      const profile = AIRCRAFT_PROFILE_LIST.find((candidate) => candidate.id === activeAircraftId)!;
      if (description) {
        description.textContent = `${profile.description}${profile.confidence === 'tuned' ? '' : ' · baseline estimate'}`;
      }
      const active = document.getElementById('p-aircraft-active');
      if (active) active.textContent = `active physics: ${msg.activeLabel} · ${Number(msg.mass).toFixed(2)} kg`;
    }
    refreshLobbyReadyControl();
    toast(`aircraft tune failed: ${msg.error}`, 7000);
  } else if (msg?.type === 'cli-output') {
    const out = document.getElementById('cli-out');
    if (out) out.textContent = msg.output.slice(-4000);
    if (pidReadPending) {
      pidReadPending = false;
      let found = 0;
      for (const m of (msg.output as string).matchAll(/(\w+) = (\d+)/g)) {
        const el = document.getElementById(`pid-${m[1]}`) as HTMLInputElement | null;
        if (el) {
          el.value = m[2];
          el.disabled = !ratesAreActual;
          pidValues[m[1]] = Number(m[2]);
          found++;
        }
      }
      const st = document.getElementById('p-pid-status');
      if (st) st.textContent = found ? `${found} values loaded — edit and Apply+Save` : 'read failed — try again';
    }
    if (rateReadPending) {
      rateReadPending = false;
      ratesAreActual = /\brates_type = ACTUAL\b/.test(msg.output as string);
      let found = 0;
      for (const m of (msg.output as string).matchAll(/(\w+) = (\d+)/g)) {
        const el = document.getElementById(`rate-${m[1]}`) as HTMLInputElement | null;
        if (el) {
          const rawValue = Number(m[2]);
          el.value = String(rawValue * rateScale(m[1]));
          el.disabled = false;
          rateValues[m[1]] = rawValue;
          found++;
        }
      }
      const st = document.getElementById('p-rate-status');
      if (st) {
        st.textContent = !found
          ? 'read failed — try again'
          : ratesAreActual
            ? `${found} values loaded — edit and Apply+Save`
            : 'active profile is not ACTUAL — switch rates type before editing';
      }
    }
  } else if (msg?.type === 'blackbox') {
    const blob = new Blob([msg.data], { type: 'application/octet-stream' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = msg.name;
    a.click();
    URL.revokeObjectURL(a.href);
    toast(`blackbox: ${msg.name}`);
  } else if (msg?.type === 'blackbox-stream' && msg.data instanceof ArrayBuffer) {
    queueLiveBlackbox(msg);
  } else if (msg?.type === 'telemetry-session') {
    physicsLab.recordTelemetry(msg.summary);
    void fetch('/__tuning/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(msg.summary),
    })
      .then((r) => r.json())
      .then((r) => r?.file && toast(`telemetry saved: ${r.file}`))
      .catch(() => {});
  } else if (msg?.type === 'physics-evidence-trace' && evidenceTracePending) {
    const pending = evidenceTracePending;
    evidenceTracePending = null;
    clearTimeout(pending.timer);
    pending.resolve(msg.trace);
  }
};

worker.postMessage({ type: 'init', sab });
worker.postMessage({ type: 'damage-policy', policy: damagePolicy });
worker.postMessage({ type: 'battery-mode', mode: batteryMode });
// Debugging defaults to forgiving bounce-only contacts. The panel can turn
// full prop-strike/motor-kill behavior back on when crash realism is wanted.
worker.postMessage({ type: 'crash-mode', enabled: false });

// ---------------- tuning bridge client ----------------

let lastParams: Record<string, unknown> = {};
function pushParams(params: Record<string, unknown>): void {
  const changed = Object.keys(params).filter(
    (k) => JSON.stringify(params[k]) !== JSON.stringify(lastParams[k]) && !k.startsWith('_'),
  );
  lastParams = params;
  const overrides = Object.fromEntries(Object.entries(params).filter(([k]) => !k.startsWith('_')));
  worker.postMessage({ type: 'params', params: overrides, changed });
}

async function loadInitialParams(): Promise<void> {
  try {
    const r = await fetch('/__tuning/params');
    const p = await r.json();
    if (p && Object.keys(p).length) pushParams(p);
  } catch {
    /* static build: no tuning server */
  }
}

if (import.meta.hot) {
  import.meta.hot.on('fpvsim:params', (data: Record<string, unknown>) => pushParams(data));
}

let physicsLabEnvironment: { damage: DamagePolicy; battery: BatteryMode; crash: boolean } | null = null;
const physicsLab = new PhysicsLab({
  getBaseline: () => resolveAircraftParams(activeAircraftId, lastParams as Partial<PhysicsParams>),
  getAircraftId: () => activeAircraftId,
  getAircraftModels: () => AIRCRAFT_PROFILE_LIST.map(({ id, label }) => ({ id, label })),
  getAircraftBaseline: (id) => resolveAircraftParams(
    isAircraftProfileId(id) ? id : activeAircraftId, lastParams as Partial<PhysicsParams>,
  ),
  requestAircraft: (id, preserveFlight) => {
    if (isAircraftProfileId(id)) requestAircraftProfile(id, true, preserveFlight);
  },
  canStart: () => {
    if (confirmedAircraftId === null) return 'wait for the aircraft physics to finish loading';
    if (Atomics.load(ctrl, CTRL_I32.ARMED) === 1) return 'disarm before starting a physics experiment';
    if (multiplayer.state.status === 'lobby') return 'leave multiplayer before starting a physics experiment';
    if (replayActive) return 'close the replay before starting a physics experiment';
    return null;
  },
  isArmed: () => Atomics.load(ctrl, CTRL_I32.ARMED) === 1,
  applyParams: (params, changed) => worker.postMessage({ type: 'params', params, changed }),
  resetFlight: () => {
    input.armed = false;
    Atomics.store(ctrl, CTRL_I32.RESET_REQUEST, 1);
  },
  enterControlledEnvironment: (family) => {
    if (!physicsLabEnvironment) {
      physicsLabEnvironment = { damage: { ...damagePolicy }, battery: batteryMode, crash: crashModeEnabled };
    }
    damagePolicy = { ...DAMAGE_PRESETS.off };
    batteryMode = family === 'battery' ? 'realistic' : 'ideal';
    crashModeEnabled = false;
    worker.postMessage({ type: 'damage-policy', policy: damagePolicy });
    worker.postMessage({ type: 'crash-mode', enabled: false });
    worker.postMessage({ type: 'battery-mode', mode: batteryMode });
    refreshActiveGhost();
  },
  restoreControlledEnvironment: () => {
    if (!physicsLabEnvironment) return;
    damagePolicy = physicsLabEnvironment.damage;
    batteryMode = physicsLabEnvironment.battery;
    crashModeEnabled = physicsLabEnvironment.crash;
    physicsLabEnvironment = null;
    worker.postMessage({ type: 'damage-policy', policy: damagePolicy });
    worker.postMessage({ type: 'crash-mode', enabled: crashModeEnabled });
    worker.postMessage({ type: 'battery-mode', mode: batteryMode });
    refreshActiveGhost();
  },
  beginEvidenceTrace,
  stopEvidenceTrace: () => worker.postMessage({ type: 'physics-evidence-trace-stop' }),
  onOpen: () => setPanelOpen(false),
  toast,
});
input.onExperimentToggle = () => physicsLab.toggleCandidate();
input.onExperimentAircraftToggle = () => physicsLab.cycleAircraft();

// ---------------- pose interpolation + render loop ----------------

const poseA = new Float64Array(POSE_F64.WORDS); // older
const poseB = new Float64Array(POSE_F64.WORDS); // newer
const poseScratch = new Float64Array(POSE_F64.WORDS);
const renderPos = [0, 0, 0];
const renderQuat = [1, 0, 0, 0];
let lastPoseWall = 0;

const telem = new Float32Array(TELEM_F32.WORDS);

let fpsFrames = 0;
let fpsT = performance.now();
let fps = 0;
let lastFrameT = performance.now();

// Input polls on its own fast timer so stick latency is not tied to display
// refresh: ~4ms (timer clamp) vs up to 16.7ms at 60Hz rAF.
let lastInputT = performance.now();
function pollInput(): void {
  const now = performance.now();
  const dtS = Math.min((now - lastInputT) / 1000, 0.1);
  lastInputT = now;
  input.update(dtS);
}
setInterval(pollInput, 2);

function frame(now = performance.now()): void {
  const dtS = Math.min((now - lastFrameT) / 1000, 0.1);
  lastFrameT = now;
  void dtS;
  pollInput(); // also poll at frame time for the freshest possible sample

  // pull newest pose; keep previous for interpolation
  const got = poseReader.read(() => {
    for (let i = 0; i < POSE_F64.WORDS; i++) poseScratch[i] = poseReader.payloadF64[i];
  });
  if (got && poseScratch[POSE_F64.T_VIRTUAL_US] !== poseB[POSE_F64.T_VIRTUAL_US]) {
    poseA.set(poseB);
    poseB.set(poseScratch);
    lastPoseWall = now;
  }

  // EXTRAPOLATE from the freshest snapshot instead of interpolating one tick
  // in the past: renders the present (± prediction error over a few ms),
  // saving the interpolation delay. Clamped so a worker stall can't warp.
  const extraS = Math.min(Math.max((now - lastPoseWall) / 1000, 0), 0.016);
  for (let i = 0; i < 3; i++) {
    renderPos[i] = poseB[POSE_F64.POS_N + i] + poseB[POSE_F64.VEL_N + i] * extraS;
  }
  // rotate latest quat forward by omega*dt (body rates, first order)
  const ox = poseB[POSE_F64.OMEGA_X] * extraS;
  const oy = poseB[POSE_F64.OMEGA_Y] * extraS;
  const oz = poseB[POSE_F64.OMEGA_Z] * extraS;
  const qw = poseB[POSE_F64.QUAT_W];
  const qx = poseB[POSE_F64.QUAT_X];
  const qy = poseB[POSE_F64.QUAT_Y];
  const qz = poseB[POSE_F64.QUAT_Z];
  renderQuat[0] = qw + 0.5 * (-qx * ox - qy * oy - qz * oz);
  renderQuat[1] = qx + 0.5 * (qw * ox + qy * oz - qz * oy);
  renderQuat[2] = qy + 0.5 * (qw * oy + qz * ox - qx * oz);
  renderQuat[3] = qz + 0.5 * (qw * oz + qx * oy - qy * ox);
  let norm = Math.hypot(renderQuat[0], renderQuat[1], renderQuat[2], renderQuat[3]) || 1;
  for (let i = 0; i < 4; i++) renderQuat[i] /= norm;

  // Apply the worker's RPM/phase-locked camera-and-frame flex in body axes.
  // This is a mechanical relative displacement layered on the rigid pose; the
  // correlated angular-rate disturbance has already passed through the real FC.
  const sx = poseB[POSE_F64.CAMERA_SHAKE_X];
  const sy = poseB[POSE_F64.CAMERA_SHAKE_Y];
  const sz = poseB[POSE_F64.CAMERA_SHAKE_Z];
  const rw = renderQuat[0];
  const rx = renderQuat[1];
  const ry = renderQuat[2];
  const rz = renderQuat[3];
  renderQuat[0] = rw - 0.5 * (rx * sx + ry * sy + rz * sz);
  renderQuat[1] = rx + 0.5 * (rw * sx + ry * sz - rz * sy);
  renderQuat[2] = ry + 0.5 * (rw * sy + rz * sx - rx * sz);
  renderQuat[3] = rz + 0.5 * (rw * sz + rx * sy - ry * sx);
  norm = Math.hypot(renderQuat[0], renderQuat[1], renderQuat[2], renderQuat[3]) || 1;
  for (let i = 0; i < 4; i++) renderQuat[i] /= norm;

  renderer.setPoseNED(renderPos, renderQuat);
  const remoteAircraft = multiplayer.state.rules?.aircraft ?? 'justin-5';
  const leadPilotId = spectatorTargetId || (
    multiplayer.state.standings.find((standing) => !standing.dnf)?.pilotId
    ?? multiplayer.state.pilots.find((pilot) => !pilot.spectator && !pilot.retired && pilot.connected)?.id
  );
  let spectatorPose: RemotePose | null = null;
  for (const [id, buffer] of remotePilots) {
    const pose = buffer.sample(multiplayer.serverTimeMs(), now);
    if (pose) {
      renderer.setRemotePilotPose(id, pose.position, pose.rotation, remoteAircraft, pose.stale);
      if (multiplayer.state.spectator && id === leadPilotId) spectatorPose = pose;
    }
    else { remotePilots.delete(id); renderer.removeRemotePilot(id); }
  }
  if (multiplayer.state.spectator && spectatorPose) {
    renderer.setPoseNED(spectatorPose.position, spectatorPose.rotation);
    renderer.setCameraDamage(0, 0);
  } else {
    renderer.setCameraDamage(
      poseB[POSE_F64.LENS_CRACK], poseB[POSE_F64.CAMERA_DEFOCUS],
      poseB[POSE_F64.LENS_CRACK_UV_X], poseB[POSE_F64.LENS_CRACK_UV_Y],
      poseB[POSE_F64.LENS_CRACK_PATTERN],
    );
  }
  if (replayActive && replayGhost) {
    if (Atomics.load(ctrl, CTRL_I32.ARMED) === 1) stopReplay();
    else {
      if (!replayPaused) {
        replayElapsedMs += (now - replayAnchorWallMs) * replaySpeed;
        replayAnchorWallMs = now;
        if (replayElapsedMs >= replayGhost.lapMs) {
          replayElapsedMs = replayGhost.lapMs;
          replayPaused = true;
          replayPlay.textContent = 'PLAY';
        }
      }
      const replaySample = sampleGhost(replayGhost, replayElapsedMs);
      if (replaySample) {
        renderer.setPoseNED(replaySample.position, replaySample.rotation);
        renderer.setCameraDamage(0, 0);
        updateReplayHud(replaySample);
      } else stopReplay();
    }
  }
  if (now - lastVideoLinkEvaluationMs >= 100) {
    const cameraPosition = renderer.camera.position;
    videoLinkState = videoLinkModel.evaluate([cameraPosition.x, cameraPosition.y, cameraPosition.z]);
    lastVideoLinkEvaluationMs = now;
  }
  renderer.setVideoSignal(videoLinkState.quality, now / 1_000);
  if (osdOverlay && settings.osdEnabled !== false) {
    osdReader.read(() => {
      osdHeader[0] = osdReader.payloadU32[0];
      osdHeader[1] = osdReader.payloadU32[1];
      osdScratch.set(osdReader.payloadU8.subarray(8, 8 + OSD_GRID_BYTES));
    });
    const rows = (osdHeader[1] >> 8) & 0xff;
    const cols = osdHeader[1] & 0xff;
    if (rows && cols && osdOverlay.update(osdHeader[0], osdScratch, rows, cols)) {
      renderer.osdCanvasUpdated();
    }
  }
  if (ghostEnabled && multiplayer.state.status !== 'lobby' && activeGhost && ghostLapStartMs > 0) {
    const ghostPose = sampleGhost(activeGhost, poseB[POSE_F64.T_VIRTUAL_US] / 1_000 - ghostLapStartMs);
    if (ghostPose) {
      renderer.setRemotePilotPose(
        '__best_lap_ghost__', ghostPose.position, ghostPose.rotation, activeAircraftId, false, 0.28,
      );
    } else renderer.removeRemotePilot('__best_lap_ghost__');
  } else renderer.removeRemotePilot('__best_lap_ghost__');
  // GPU idles while an opaque screen covers the canvas; worker, SAB pumps,
  // input, and HUD bookkeeping stay hot so FLY resumes instantly.
  if (!screens.coversCanvas) renderer.render();

  // HUD
  telemReader.read(() => {
    for (let i = 0; i < TELEM_F32.WORDS; i++) telem[i] = telemReader.payloadF32[i];
  });
  fpsFrames++;
  if (now - fpsT > 500) {
    const fpsIntervalMs = now - fpsT;
    fps = (fpsFrames * 1000) / fpsIntervalMs;
    fpsFrames = 0;
    fpsT = now;
    const adaptiveScale = adaptiveResolution.update(
      fps, fpsIntervalMs, settings.resolutionScale, settings.autoQuality, document.visibilityState === 'visible',
    );
    renderer.setAdaptiveResolutionScale(adaptiveScale);
    const resolutionStatus = document.getElementById('p-res-v');
    if (resolutionStatus) resolutionStatus.textContent = renderer.resolutionDescription();
  }

  const armed = Atomics.load(ctrl, CTRL_I32.ARMED) === 1;
  const crashed = Atomics.load(ctrl, CTRL_I32.CRASHED) === 1;
  armedBanner.textContent = crashed ? 'CRASHED — press R' : armed ? 'ARMED' : 'DISARMED';
  armedBanner.className = crashed ? 'crashed' : armed ? 'armed' : 'disarmed';

  hudTL.textContent =
    `${telem[TELEM_F32.VBAT].toFixed(1)} V  ${(telem[TELEM_F32.SOC] * 100).toFixed(0)}%  ` +
    `${telem[TELEM_F32.CURRENT].toFixed(0)} A  ${telem[TELEM_F32.MAH].toFixed(0)} mAh\n` +
    `rpm ${[0, 1, 2, 3].map((i) => (telem[TELEM_F32.RPM_0 + i] / 1000).toFixed(1)).join(' ')} k\n` +
    `${(telem[TELEM_F32.SPEED] * 3.6).toFixed(0)} km/h   alt ${telem[TELEM_F32.ALTITUDE].toFixed(1)} m` +
    (windSettings.enabled ? `\nwind ${windSettings.speedMs.toFixed(1)} m/s → ${Math.round(windSettings.directionDeg)}°` : '') +
    (videoLinkSettings.enabled
      ? `\nvideo ${(videoLinkState.quality * 100).toFixed(0)}% · ${videoLinkState.distanceM.toFixed(0)} m${videoLinkState.terrainBlocked ? ' · TERRAIN' : videoLinkState.obstacleHits ? ` · ${videoLinkState.obstacleHits} obstruction` : ''}`
      : '');

  hudTR.textContent =
    (telem[TELEM_F32.ARMING_FLAGS]
      ? `arm blocked: ${armingBlockText(telem[TELEM_F32.ARMING_FLAGS])}\n`
      : '') +
    `${fps.toFixed(0)} fps\n` +
    `physics ${(telem[TELEM_F32.PHYS_HZ] / 1000).toFixed(2)} kHz ` +
    `(${(telem[TELEM_F32.REALTIME_FACTOR] * 100).toFixed(0)}% rt)\n` +
    `${input.gamepadActive ? 'gamepad' : 'keyboard'}`;

  if (panelOpen) {
    const fcBattery = document.getElementById('p-fc-battery');
    if (fcBattery) {
      const state = ['OK', 'WARNING', 'CRITICAL', 'NOT PRESENT', 'INIT'][Math.round(telem[TELEM_F32.FC_BATTERY_STATE])] ?? '?';
      fcBattery.textContent = `FC battery: ${telem[TELEM_F32.FC_VBAT].toFixed(2)} V · ${telem[TELEM_F32.FC_CURRENT].toFixed(1)} A · ${telem[TELEM_F32.FC_MAH].toFixed(0)} mAh · ${state}`;
    }
  }

  if (raceTimingEnabled && raceStartUs) {
    const elapsedUs = raceFinishedUs || Math.max(0, poseB[POSE_F64.T_VIRTUAL_US] - raceStartUs);
    const physicsSector = currentRaceTrackId === PHYSICS_TEST_TRACK_ID
      ? PHYSICS_TEST_SECTORS.find((sector) => raceNextCheckpoint > 0 && raceNextCheckpoint <= sector.endCheckpoint)
      : null;
    const target = raceNextCheckpoint === 0 ? 'START / FINISH'
      : physicsSector ? `${physicsSector.label} · GATE ${raceNextCheckpoint}/${raceCheckpoints - 1}`
        : `GATE ${raceNextCheckpoint}/${raceCheckpoints - 1}`;
    const modeLap = raceMode === 'practice' ? `PRACTICE · LAP ${raceLap}`
      : raceMode === 'qualifying' ? `QUALIFY · LAP ${raceLap}` : `LAP ${raceLap}/${raceLaps}`;
    const qualifyingLeft = raceQualifyingEndUs
      ? ` · ${formatRaceTime(Math.max(0, raceQualifyingEndUs - poseB[POSE_F64.T_VIRTUAL_US]))} LEFT` : '';
    const comparison = racePersonalBestLapUs && raceLastLapUs
      ? ` · ${raceLastLapUs <= racePersonalBestLapUs ? 'PB' : '+' + ((raceLastLapUs - racePersonalBestLapUs) / 1e6).toFixed(2)}` : '';
    const baseRaceHud = raceFinishedUs
      ? `FINISH  ${formatRaceTime(raceFinishedUs)}\nBEST  ${formatRaceTime(raceBestLapUs)}`
      : `${modeLap} · ${target}${qualifyingLeft}\n${formatRaceTime(elapsedUs)}${raceReactionUs ? ` · HOLESHOT ${formatRaceTime(raceReactionUs)}` : ''}${raceLastLapUs ? ` · LAST ${formatRaceTime(raceLastLapUs)}${comparison}` : ''}${physicsLastSectorText ? `\n${physicsLastSectorText}` : ''}`;
    raceHud.textContent = trainingProgress
      ? `${baseRaceHud}\n${trainingProgress.headline} · ${trainingProgress.detail}`
      : baseRaceHud;
  }

  const routeIds = currentAuthoredRace?.checkpointIds ?? inferRaceCheckpointIds(currentCourse);
  const markerIndex = raceStartUs ? raceNextCheckpoint : 0;
  renderer.setRaceTarget(
    raceTimingEnabled && !raceFinishedUs ? routeIds[markerIndex] ?? null : null,
    markerIndex, routeIds.length,
  );

  throttleFill.style.height = `${input.throttlePct}%`;

  if (panelOpen) {
    (window as unknown as { __refreshDeviceList?: () => void }).__refreshDeviceList?.();
    const live = document.getElementById('p-gp-live');
    const pad = input.activePad;
    if (live) {
      live.textContent = pad
        ? `${pad.id.slice(0, 52)}\naxes: ${pad.axes.map((a, i) => `${i}:${a.toFixed(2)}`).join('  ')}\nbuttons down: ${pad.buttons.map((b, i) => (b ? i : null)).filter((x) => x !== null).join(',') || '-'}`
        : 'none detected — focus this tab and move a stick / press a button';
    }
    const status = document.getElementById('p-gp-status');
    if (status) {
      status.textContent = pad
        ? input.isCalibrated(pad.id)
          ? `✓ calibrated ${new Date(input.activeProfile?.calibratedAt ?? 0).toLocaleString()}\nmapped throttle ${input.throttlePct.toFixed(0)}% · AUX1 ${input.aux1.toFixed(0)} (${input.armed ? 'ARM' : 'OFF'})\n${input.armMappingStatus}`
          : `not calibrated — using preset guess (run Calibrate…)\nmapped throttle ${input.throttlePct.toFixed(0)}% · AUX1 ${input.aux1.toFixed(0)} (${input.armed ? 'ARM' : 'OFF'})\n${input.armMappingStatus}`
        : '';
    }
  }
}

function rafLoop(): void {
  frame();
  requestAnimationFrame(rafLoop);
}
requestAnimationFrame(rafLoop);

// rAF is suspended entirely in hidden/embedded tabs; keep input + HUD alive
// at a low rate so the FC keeps receiving RC frames (no failsafe surprises).
setInterval(() => {
  if (performance.now() - lastFrameT > 150) frame();
}, 100);
