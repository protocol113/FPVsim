import * as THREE from 'three';
import { COURSE, COURSE_ASSET_CATALOG, cloneCourse, type CourseAssetId, type CourseItem } from './course';
import {
  applyCourseTransformUpdates, createSnappedCourseItem, TrackEditHistory, snap,
  type EditorTransformUpdate,
} from './editor-state';
import {
  TrackEditorViewport, type BuildPick, type EditorTransformMode,
} from './editor-viewport';
import { loadTrackLibrary, removeTrack, storeTrack } from './track-library';
import { importVelocidroneTrack, isVelocidroneTrack } from './velocidrone-import';
import {
  getVelocidroneLibraryTrack, listVelocidroneLibrary, type VelocidroneLibrarySummary,
} from './velocidrone-client';
import {
  getCommunityTrack, listCommunityTracks, publishCommunityTrack as publishTrackToCommunity,
  type CommunityTrackSummary,
} from './community-client';
import {
  createTrackPackage, decodeTrackShare, encodeTrackShare, parseTrackPackage, trackDownloadName,
  identifyCourse, inferRaceCheckpointIds, newCourseObjectId, type AuthoredRace, type TrackPackage,
} from './track-package';
import { itemQuaternion } from './course-transform';
import { nextAimDirection, nextSiblingLength, SnapBuildSession, type AimKey } from './snap/builder-controller';
import { compileStructure, fabricItem } from './snap/compile';
import { structureIsIrlBuildable } from './snap/fittings';
import { evaluateGrounding } from './snap/grounding';
import {
  availableSnapGroups, isBuiltinSnapGroup, loadSnapGroups, normalizeGroupStructure,
  removeSnapGroup, storeSnapGroup,
} from './snap/groups';
import type { SnapStructureJSON } from './snap/serialize';
import {
  DEFAULT_TERRAIN, encodeHeightmapLuma, HEIGHTMAP_RESOLUTION, sanitizeTerrainSettings,
  TERRAIN_PROFILES, TERRAIN_THEMES, TerrainField, type TerrainSettings,
} from './terrain';

const localVelocidronePackageId = (db: string, id: number): string =>
  `vd_${db.replace(/[^a-z0-9_-]/gi, '_')}_${id}`;
import {
  TRACK_DIFFICULTY_LABELS, type TrackDifficultyRating,
} from './track-difficulty';

export class TrackEditor {
  private root: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private viewport: TrackEditorViewport;
  private course = identifyCourse(COURSE);
  private selected = -1;
  private selectedSet = new Set<number>();
  private readonly history = new TrackEditHistory();
  private clipboard: CourseItem[] = [];
  private snapIncrement = 0.1;
  private placing = false;
  private asset: CourseAssetId = 'gate-5ft';
  private name = 'Custom Track';
  private currentTrack: TrackPackage | null = null;
  private race: AuthoredRace | null = null;
  private routeMode = false;
  private terrain: TerrainSettings;
  private draggingAsset: CourseAssetId | null = null;
  private dragPreviewKey = '';
  private communityTracks: CommunityTrackSummary[] = [];
  private communityLoaded = false;
  private velocidroneTracks: VelocidroneLibrarySummary[] = [];
  private velocidroneLoaded = false;
  private readonly buildSession = new SnapBuildSession();
  private buildMode = false;
  private hoverSocketId: string | null = null;
  private lastBuildPick: BuildPick | null = null;
  private compiledSnapItems: CourseItem[] = [];
  private placingGroup: string | null = null;
  private keyboardAim: { dir: [number, number, number]; length: number } | null = null;
  private keyboardAimClient: [number, number] | null = null;
  private pendingFarPlant: [number, number] | null = null;
  private lastMouseGhost: { dir: [number, number, number]; length: number } | null = null;
  private terrainField: TerrainField | null = null;
  private terrainFieldKey: TerrainSettings | null = null;

  constructor(private readonly onApply: (
    course: CourseItem[], name: string, race: AuthoredRace | null, trackId: string, terrain: TerrainSettings,
    structures: SnapStructureJSON[],
  ) => void, initialTerrain: TerrainSettings = DEFAULT_TERRAIN) {
    this.terrain = sanitizeTerrainSettings(initialTerrain);
    this.root = document.createElement('div');
    this.root.id = 'te-root';
    this.root.style.cssText = 'display:none;position:fixed;inset:0;z-index:30;background:var(--bg-0);color:var(--text);font:14px/1.5 var(--font-mono);';
    this.root.innerHTML = `<style>
      #te-root .te-head { display:flex; align-items:center; gap:16px; padding:12px 16px 2px; }
      #te-root .te-crumb { font:11px/1.4 var(--font-display); letter-spacing:.2em; color:var(--muted-dim); }
      #te-root .te-title { font:21px/1 var(--font-display); letter-spacing:.06em; color:var(--text-bright); }
      #te-root #te-close { background:none; border:0; color:var(--muted); font:13px/1 var(--font-display);
        letter-spacing:.18em; cursor:pointer; padding:8px 4px; }
      #te-root #te-close:hover { color:var(--accent); }
      #te-root #te-status { margin:0 0 0 auto; color:var(--ok-dim); font-size:13px; text-align:right;
        min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      #te-root #te-fly { background:var(--ok-bg); border:1px solid #357c4c; color:var(--ok-dim);
        font:14px/1 var(--font-display); letter-spacing:.12em; padding:12px 20px; flex:none; }
      #te-root #te-fly:hover { box-shadow:0 0 18px #57ff7a22; }
      #te-root button { background:var(--bg-raise); color:var(--text); border:1px solid var(--border);
        border-radius:4px; padding:6px 10px; cursor:pointer; font:13px/1.3 var(--font-mono); }
      #te-root button:hover { border-color:var(--accent); color:var(--text-bright); }
      #te-root select, #te-root input:not([type=range]):not([type=file]) { background:var(--bg-well);
        color:var(--text-bright); border:1px solid var(--border); border-radius:4px; padding:4px 6px;
        font:13px/1.3 var(--font-mono); }
      #te-root input[type=range] { accent-color: var(--accent); }
      #te-root aside label { display:flex; justify-content:space-between; align-items:center; gap:8px; margin:4px 0; }
      #te-root details { border-top:1px solid var(--hairline); margin-top:6px; }
      #te-root summary { cursor:pointer; list-style:none; font:13px/1 var(--font-display); letter-spacing:.16em;
        color:var(--accent); padding:10px 0 8px; user-select:none; }
      #te-root summary::-webkit-details-marker { display:none; }
      #te-root summary::before { content:'+ '; color:var(--muted-dim); }
      #te-root details[open] > summary::before { content:'\\2212 '; }
      #te-root .te-sub { color:var(--muted); font-size:12px; }
      #te-root .te-row { display:flex; flex-wrap:wrap; gap:4px; margin:5px 0; }
    </style>
    <div style="height:100%;display:grid;grid-template-rows:auto minmax(0,1fr);box-sizing:border-box">
      <header class="te-head">
        <button id="te-close" type="button" title="Exit to menu (Esc)">&lt;&lt; EXIT</button>
        <div><div class="te-crumb">BUILD</div><div class="te-title">TRACK BUILDER</div></div>
        <p id="te-status"></p>
        <button id="te-fly" type="button">FLY THIS TRACK &gt;&gt;</button>
      </header>
      <div style="display:grid;grid-template-columns:minmax(0,1fr) 330px;gap:10px;padding:10px 16px 16px;box-sizing:border-box;min-height:0">
      <div style="position:relative;min-width:0;min-height:0;overflow:hidden"><canvas id="te-canvas" style="position:absolute;inset:0;display:block;width:100%;height:100%;background:#10251b;border:1px solid var(--border);border-radius:8px;touch-action:none;box-sizing:border-box"></canvas><div id="te-hint" style="position:absolute;left:12px;top:10px;background:var(--bg-0);padding:6px 9px;border-radius:4px;font-size:12px;color:var(--muted)">orbit · pan · zoom · select objects</div></div>
      <aside style="overflow:auto;background:var(--bg-1);padding:12px;border:1px solid var(--border);border-radius:8px">
        <label>name <input id="te-name" value="Custom Track" style="flex:1"></label>
        <div class="te-row"><button id="te-move" title="keyboard W">move W</button><button id="te-rotate" title="keyboard E">rotate E</button><button id="te-scale" title="keyboard S">scale S</button><button id="te-undo" title="ctrl/cmd Z">undo</button><button id="te-redo" title="ctrl/cmd shift Z">redo</button><button id="te-fit">fit view</button></div>
        <label>snap <select id="te-snap"><option value="0">off</option><option value="0.1" selected>0.1 m</option><option value="0.25">0.25 m</option><option value="0.5">0.5 m</option><option value="1">1 m</option></select></label>
        <details open><summary>ASSETS</summary>
          <div class="te-sub" style="color:var(--accent);font-size:12px;margin-bottom:5px">drag into the world · or click then click terrain</div>
          <div id="te-palette" style="display:grid;grid-template-columns:1fr 1fr;gap:5px">${COURSE_ASSET_CATALOG.map((a) => `<button type="button" draggable="true" data-asset="${a.id}" title="Drag ${a.label} into the world" style="min-height:42px;padding:5px;cursor:grab;background:var(--bg-raise);color:var(--text);border:1px solid var(--border);border-radius:4px;font:12px/1.2 var(--font-mono)">${a.label}</button>`).join('')}</div>
          <div class="te-row"><button id="te-build" title="Snap-together PVC structure builder">BUILD PVC</button><span id="te-build-info" class="te-sub"></span></div>
          <div id="te-group-block" style="display:none">
            <div class="te-row"><input id="te-group-name" placeholder="group name" maxlength="40" style="min-width:0;flex:1"><button id="te-group-save">save group</button></div>
            <div class="te-row"><select id="te-group-list" style="min-width:0;flex:1"><option value="">saved groups…</option></select><button id="te-group-place">place</button><button id="te-group-remove">del</button></div>
          </div>
        </details>
        <details open><summary>SELECTED OBJECTS</summary>
          <div id="te-none" class="te-sub">select an object · shift-click adds</div><div id="te-fields" style="display:none">
          <label>X m <input id="te-x" type="number" step="0.1"></label><label>height above ground m <input id="te-y" type="number" step="0.1"></label><label>Z m <input id="te-z" type="number" step="0.1"></label>
          <label>pitch ° <input id="te-pitch" type="number" step="5"></label><label>yaw ° <input id="te-yaw" type="number" step="5"></label><label>roll ° <input id="te-roll" type="number" step="5"></label><label>size m <input id="te-size" type="number" min="0.1" step="0.1"></label>
          <div class="te-row"><button id="te-duplicate">duplicate</button><button id="te-delete">delete</button><button id="te-copy">copy</button><button id="te-paste">paste</button></div>
          </div>
        </details>
        <details open><summary>RACE SETUP</summary>
          <div id="te-route-summary" style="color:var(--accent);font-size:12px">automatic route</div>
          <div class="te-row"><button id="te-route-detect">detect route</button><button id="te-route-start">author route</button><button id="te-route-undo">undo gate</button><button id="te-route-finish">finish route</button><button id="te-route-auto">automatic timing</button></div>
          <label>laps <input id="te-race-laps" type="number" min="1" max="99" value="3" style="width:58px"></label>
          <label>start slots <input id="te-grid-slots" type="number" min="1" max="16" value="8" style="width:58px"></label>
          <label>grid spacing m <input id="te-grid-spacing" type="number" min="0.5" max="20" step="0.1" value="1.5" style="width:58px"></label>
          <label>setback m <input id="te-grid-setback" type="number" min="1" max="100" step="0.5" value="4" style="width:58px"></label>
        </details>
        <details><summary>LANDSCAPE</summary>
          <label>shape <select id="te-terrain-profile" style="width:150px">${TERRAIN_PROFILES.map((p) => `<option value="${p.id}">${p.label}</option>`).join('')}</select></label>
          <label>surface <select id="te-terrain-theme" style="width:150px">${TERRAIN_THEMES.map((t) => `<option value="${t.id}">${t.label}</option>`).join('')}</select></label>
          <label>relief <input id="te-terrain-relief" type="range" min="25" max="200" step="5"><span id="te-terrain-relief-v"></span></label>
          <label>seed <input id="te-terrain-seed" type="number" step="1" style="width:90px"></label>
          <label style="display:block;margin-top:5px"><span style="display:inline-block;padding:5px 8px;background:var(--bg-raise);border:1px solid var(--border);border-radius:4px;cursor:pointer">import heightmap</span><input id="te-heightmap-import" type="file" accept="image/png,image/jpeg,image/webp" style="display:none"></label>
          <div class="te-sub">black = 0 m · white = 30 m at 100% relief · center-cropped</div>
        </details>
        <details><summary>TRACK FILES</summary>
          <div class="te-row"><button id="te-default">default</button><button id="te-blank">blank</button></div>
          <div class="te-row"><button id="te-save">save to library</button><button id="te-share">copy share link</button></div>
          <div id="te-share-result" style="display:none;margin-top:6px"><input id="te-share-url" readonly aria-label="share link" style="width:100%"><a id="te-share-open" target="_blank" rel="noopener" style="color:var(--accent)">open shared copy</a></div>
          <div class="te-row"><select id="te-library" style="max-width:170px"><option value="">saved tracks…</option></select><button id="te-load">load</button><button id="te-remove">delete</button></div>
          <div class="te-row"><button id="te-export">export track</button><label style="display:inline-block;margin:0"><span style="display:inline-block;padding:5px 8px;background:var(--bg-raise);border:1px solid var(--border);border-radius:4px;cursor:pointer">import track</span><input id="te-import" type="file" accept="application/json,.fpvtrack.json,.json,.txt" style="display:none"></label></div>
        </details>
        <details id="te-velo-block" style="display:none">
          <summary>VELOCIDRONE IMPORT</summary>
          <select id="te-velo-list" style="width:100%"><option value="">VelociDrone tracks on this machine…</option></select>
          <div class="te-row"><button id="te-velo-load">import selected</button><button id="te-velo-all">save all readable</button><button id="te-velo-refresh">refresh</button></div>
          <div class="te-sub" style="margin-top:3px">Read directly from the local VelociDrone install (plaintext tracks only) · dev server feature</div>
        </details>
        <details><summary>COMMUNITY</summary>
          <div style="display:flex;gap:4px"><input id="te-community-search" placeholder="track or pilot" maxlength="80" style="min-width:0;flex:1"><button id="te-community-find">find</button></div>
          <select id="te-community-difficulty" style="width:100%;margin-top:5px"><option value="">any estimated difficulty</option>${([0, 1, 2, 3, 4, 5] as TrackDifficultyRating[]).map((rating) => `<option value="${rating}">${rating === 0 ? '' : `${rating} · `}${TRACK_DIFFICULTY_LABELS[rating]}</option>`).join('')}</select>
          <select id="te-community-list" style="width:100%;margin-top:5px"><option value="">browse community tracks…</option></select>
          <div class="te-row"><button id="te-community-load">open selected</button><button id="te-community-refresh">refresh</button></div>
          <div style="margin-top:7px;display:flex;gap:4px"><input id="te-community-author" placeholder="pilot name" maxlength="24" style="min-width:0;flex:1"><button id="te-community-publish">publish this track</button></div>
          <div class="te-sub" style="margin-top:3px">Public immutable copy · no account/moderation yet</div>
        </details>
      </aside></div></div>`;
    document.body.appendChild(this.root);
    this.canvas = this.root.querySelector('#te-canvas')!;
    this.viewport = new TrackEditorViewport(this.canvas, {
      select: (index, additive) => this.select3D(index, additive),
      selectSnap: (id) => this.selectSnap3D(id),
      place: (x, z) => this.place3D(x, z),
      transform: (updates) => this.transform3D(updates),
      buildHover: (pick) => this.buildHover3D(pick),
      buildAction: (pick, modifiers) => this.buildAction3D(pick, modifiers),
    }, this.terrain);
    this.bind();
    this.syncTerrainFields();
    this.syncRaceFields();
    this.refreshLibrary();
    void this.loadSharedTrackFromLocation();
    window.addEventListener('hashchange', () => void this.loadSharedTrackFromLocation());
  }

  open(): void {
    this.root.style.display = 'block'; this.viewport.setActive(true); this.fit(); this.draw();
    if (!this.communityLoaded) void this.refreshCommunity();
    if (!this.velocidroneLoaded) void this.refreshVelocidrone();
  }
  close(): void { this.endAssetDrag(); this.root.style.display = 'none'; this.viewport.setActive(false); }
  get isOpen(): boolean { return this.root.style.display !== 'none'; }
  /** Host-provided navigation for the EXIT button / Escape (e.g. back to the menu). */
  onExit?: () => void;
  private exit(): void { this.close(); this.onExit?.(); }
  setTerrain(settings: TerrainSettings): void {
    this.terrain = sanitizeTerrainSettings(settings);
    this.viewport.setTerrain(this.terrain);
    this.syncTerrainFields();
    this.draw();
  }

  private bind(): void {
    const q = <T extends HTMLElement>(id: string): T => this.root.querySelector(`#${id}`)! as T;
    q<HTMLSelectElement>('te-snap').onchange = (e) => { this.snapIncrement = Number((e.currentTarget as HTMLSelectElement).value); this.viewport.setSnap(this.snapIncrement); };
    const mode = (value: EditorTransformMode): void => this.viewport.setMode(value);
    q('te-move').onclick = () => mode('translate'); q('te-rotate').onclick = () => mode('rotate'); q('te-scale').onclick = () => mode('scale');
    q('te-undo').onclick = () => this.restore(this.history.undo(this.snapshot()));
    q('te-redo').onclick = () => this.restore(this.history.redo(this.snapshot()));
    const assetIds = new Set(COURSE_ASSET_CATALOG.map((entry) => entry.id));
    const paletteButtons = [...this.root.querySelectorAll<HTMLButtonElement>('#te-palette [data-asset]')];
    for (const button of paletteButtons) {
      const asset = button.dataset.asset as CourseAssetId;
      button.onclick = () => {
        this.asset = asset;
        this.placing = true;
        this.viewport.setPlacing(true);
        paletteButtons.forEach((entry) => entry.setAttribute('aria-pressed', String(entry === button)));
        q('te-status').textContent = `click terrain to place ${button.textContent?.toLowerCase()}`;
        this.draw();
      };
      button.ondragstart = (event) => {
        this.draggingAsset = asset;
        event.dataTransfer?.setData('application/x-fpvsim-asset', asset);
        event.dataTransfer?.setData('text/plain', asset);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copy';
        button.style.opacity = '0.55';
      };
      button.ondragend = () => { button.style.opacity = ''; this.endAssetDrag(); };
    }
    q<HTMLButtonElement>('te-build').onclick = () => this.toggleBuildMode();
    q('te-group-save').onclick = () => this.saveGroup();
    q('te-group-place').onclick = () => {
      const name = q<HTMLSelectElement>('te-group-list').value;
      if (!name) { q('te-status').textContent = 'choose a saved group first'; return; }
      this.placingGroup = name;
      q('te-status').textContent = `click the ground to place “${name}” · esc cancels`;
    };
    q<HTMLSelectElement>('te-group-list').onchange = () => {
      const name = q<HTMLSelectElement>('te-group-list').value;
      q<HTMLButtonElement>('te-group-remove').disabled = !name || isBuiltinSnapGroup(name);
    };
    q('te-group-remove').onclick = () => {
      const name = q<HTMLSelectElement>('te-group-list').value;
      if (!name) return;
      if (isBuiltinSnapGroup(name)) {
        q('te-status').textContent = 'built-in MultiGP presets cannot be deleted';
        return;
      }
      removeSnapGroup(name);
      this.refreshGroupList();
      q('te-status').textContent = `group “${name}” removed from this browser`;
    };
    this.canvas.addEventListener('dragover', (event) => {
      const asset = this.draggingAsset;
      if (!asset || !assetIds.has(asset)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      const point = this.viewport.groundPointAtClient(event.clientX, event.clientY);
      if (!point) { this.viewport.clearDropPreview(); this.dragPreviewKey = ''; return; }
      const x = snap(point.x, this.snapIncrement), z = snap(point.z, this.snapIncrement);
      const key = `${asset}:${x}:${z}`;
      if (key !== this.dragPreviewKey) {
        this.dragPreviewKey = key;
        this.viewport.previewPlacement(createSnappedCourseItem(asset, x, z, 0, 'drop-preview'));
      }
    });
    this.canvas.addEventListener('dragleave', () => { this.viewport.clearDropPreview(); this.dragPreviewKey = ''; });
    this.canvas.addEventListener('drop', (event) => {
      event.preventDefault();
      const transferred = event.dataTransfer?.getData('application/x-fpvsim-asset') as CourseAssetId | undefined;
      const asset = this.draggingAsset ?? transferred;
      const point = this.viewport.groundPointAtClient(event.clientX, event.clientY);
      if (asset && assetIds.has(asset) && point) this.placeAssetAt(asset, point.x, point.z);
      else q('te-status').textContent = 'drop the asset onto visible terrain';
      this.endAssetDrag();
    });
    q<HTMLInputElement>('te-name').oninput = (e) => { this.name = (e.currentTarget as HTMLInputElement).value; };
    const terrainChanged = (): void => {
      this.terrain = sanitizeTerrainSettings({
        profile: q<HTMLSelectElement>('te-terrain-profile').value,
        theme: q<HTMLSelectElement>('te-terrain-theme').value,
        amplitudeScale: Number(q<HTMLInputElement>('te-terrain-relief').value) / 100,
        seed: Number(q<HTMLInputElement>('te-terrain-seed').value),
        ...(q<HTMLSelectElement>('te-terrain-profile').value === 'heightmap' && this.terrain.heightmap
          ? { heightmap: this.terrain.heightmap } : {}),
      });
      this.viewport.setTerrain(this.terrain); this.syncTerrainFields(); this.draw();
    };
    for (const id of ['te-terrain-profile', 'te-terrain-theme', 'te-terrain-seed']) q(id).addEventListener('change', terrainChanged);
    q<HTMLInputElement>('te-terrain-relief').addEventListener('input', terrainChanged);
    q<HTMLInputElement>('te-heightmap-import').onchange = async (event) => {
      const input = event.currentTarget as HTMLInputElement;
      const file = input.files?.[0];
      if (!file) return;
      try {
        if (file.size > 10_000_000) throw new Error('heightmap exceeds 10 MB');
        const image = await createImageBitmap(file);
        try {
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = HEIGHTMAP_RESOLUTION;
          const context = canvas.getContext('2d', { willReadFrequently: true });
          if (!context) throw new Error('image conversion unavailable');
          context.imageSmoothingEnabled = true;
          context.imageSmoothingQuality = 'high';
          const side = Math.min(image.width, image.height);
          context.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side,
            0, 0, HEIGHTMAP_RESOLUTION, HEIGHTMAP_RESOLUTION);
          this.terrain = sanitizeTerrainSettings({
            ...this.terrain, profile: 'heightmap',
            heightmap: encodeHeightmapLuma(context.getImageData(0, 0, HEIGHTMAP_RESOLUTION, HEIGHTMAP_RESOLUTION).data),
          });
        } finally { image.close(); }
        this.viewport.setTerrain(this.terrain); this.syncTerrainFields(); this.draw();
        q('te-status').textContent = `heightmap imported from ${file.name}`;
      } catch (error) {
        q('te-status').textContent = error instanceof Error ? error.message : 'could not read heightmap';
      } finally { input.value = ''; }
    };
    const update = (): void => {
      if (this.selected < 0) return;
      const euler = new THREE.Euler(
        THREE.MathUtils.degToRad(Number(q<HTMLInputElement>('te-pitch').value)),
        THREE.MathUtils.degToRad(Number(q<HTMLInputElement>('te-yaw').value)),
        THREE.MathUtils.degToRad(Number(q<HTMLInputElement>('te-roll').value)), 'YXZ',
      );
      const rotation = new THREE.Quaternion().setFromEuler(euler);
      this.course = applyCourseTransformUpdates(this.course, [{
        index: this.selected,
        position: [
          Number(q<HTMLInputElement>('te-x').value),
          Number(q<HTMLInputElement>('te-y').value),
          Number(q<HTMLInputElement>('te-z').value),
        ],
        rotation: [rotation.x, rotation.y, rotation.z, rotation.w],
        size: Number(q<HTMLInputElement>('te-size').value),
      }], 0);
      this.draw();
    };
    for (const id of ['te-x', 'te-y', 'te-z', 'te-pitch', 'te-yaw', 'te-roll', 'te-size']) {
      const input = q<HTMLInputElement>(id);
      input.onfocus = () => this.captureHistory();
      input.oninput = update;
    }
    q('te-delete').onclick = () => this.deleteSelected();
    q('te-copy').onclick = () => { this.clipboard = cloneCourse([...this.selectedSet].map((i) => this.course[i]).filter(Boolean)); };
    q('te-paste').onclick = () => this.pasteClipboard();
    q('te-duplicate').onclick = () => { this.clipboard = cloneCourse([...this.selectedSet].map((i) => this.course[i]).filter(Boolean)); this.pasteClipboard(); };
    q('te-route-detect').onclick = () => this.detectRoute();
    q('te-route-start').onclick = () => this.startRouteAuthoring();
    q('te-route-undo').onclick = () => { if (this.race?.checkpointIds.length) { this.race.checkpointIds.pop(); this.syncRaceFields(); this.draw(); } };
    q('te-route-finish').onclick = () => this.finishRouteAuthoring();
    q('te-route-auto').onclick = () => { this.race = null; this.routeMode = false; this.syncRaceFields(); this.draw(); q('te-status').textContent = 'automatic route restored'; };
    for (const id of ['te-race-laps', 'te-grid-slots', 'te-grid-spacing', 'te-grid-setback']) {
      q<HTMLInputElement>(id).oninput = () => this.updateRaceSettings();
    }
    q('te-default').onclick = () => { this.captureHistory(); this.currentTrack = null; this.race = null; this.routeMode = false; this.course = identifyCourse(COURSE); this.buildSession.load([]); this.setTerrain(DEFAULT_TERRAIN); this.clearSelection(); this.fit(); this.syncFields(); this.syncRaceFields(); this.draw(); };
    q('te-blank').onclick = () => { this.captureHistory(); this.currentTrack = null; this.race = null; this.routeMode = false; this.course = []; this.buildSession.load([]); this.clearSelection(); this.syncFields(); this.syncRaceFields(); this.fit(); };
    q('te-fit').onclick = () => this.fit();
    q('te-save').onclick = () => this.saveToLibrary();
    q('te-load').onclick = () => { const id = q<HTMLSelectElement>('te-library').value; const track = loadTrackLibrary().find((entry) => entry.id === id); if (track) this.loadTrack(track, 'loaded from library'); else q('te-status').textContent = 'choose a saved track'; };
    q('te-remove').onclick = () => { const id = q<HTMLSelectElement>('te-library').value; if (!id) return; removeTrack(id); if (this.currentTrack?.id === id) this.currentTrack = null; this.refreshLibrary(); q('te-status').textContent = 'removed from this browser'; };
    q('te-share').onclick = () => void this.copyShareLink();
    q<HTMLInputElement>('te-community-author').value = localStorage.getItem('fpvsim-pilot-name-v1') ?? '';
    q('te-community-find').onclick = () => void this.refreshCommunity();
    q('te-community-refresh').onclick = () => void this.refreshCommunity();
    q<HTMLSelectElement>('te-community-difficulty').onchange = () => void this.refreshCommunity();
    q<HTMLInputElement>('te-community-search').onkeydown = (event) => {
      if (event.key === 'Enter') { event.preventDefault(); void this.refreshCommunity(); }
    };
    q('te-community-load').onclick = () => void this.loadCommunityTrack();
    q('te-community-publish').onclick = () => void this.publishToCommunity();
    q('te-velo-refresh').onclick = () => void this.refreshVelocidrone();
    q('te-velo-load').onclick = () => void this.loadVelocidroneTrack();
    q('te-velo-all').onclick = () => void this.importAllVelocidroneTracks();
    q('te-export').onclick = () => { const track = createTrackPackage(this.name, this.course, this.currentTrack ?? undefined, this.race, this.terrain, this.buildSession.serializeAll()); const url = URL.createObjectURL(new Blob([JSON.stringify(track, null, 2)], { type: 'application/json' })); const a = document.createElement('a'); a.href = url; a.download = trackDownloadName(track.name); a.click(); URL.revokeObjectURL(url); };
    q<HTMLInputElement>('te-import').onchange = async (e) => { const file = (e.currentTarget as HTMLInputElement).files?.[0]; if (!file) return; try { const parsed = JSON.parse(await file.text()); if (isVelocidroneTrack(parsed)) { let skipped = 0; this.loadTrack(importVelocidroneTrack(parsed, { name: file.name.replace(/\.[^.]+$/, ''), onSkip: () => { skipped++; } }), `VelociDrone track imported${skipped ? ` (${skipped} unsupported props skipped)` : ''} — save to keep it`); } else { this.loadTrack(parseTrackPackage(parsed), 'imported — save to keep it in this browser'); } } catch { q('te-status').textContent = 'invalid or unsupported track file'; } finally { (e.currentTarget as HTMLInputElement).value = ''; } };
    q('te-fly').onclick = () => {
      try {
        this.currentTrack = createTrackPackage(this.name, this.course, this.currentTrack ?? undefined, this.race, this.terrain, this.buildSession.serializeAll());
        this.course = cloneCourse(this.currentTrack.course);
        this.race = this.currentTrack.race ? this.cloneRace() : null;
        this.onApply(cloneCourse(this.course), this.name, this.cloneRace(), this.currentTrack.id, { ...this.terrain }, this.buildSession.serializeAll());
        this.close();
      } catch {
        q('te-status').textContent = 'finish or fix the race route before flying';
      }
    };
    q('te-close').onclick = () => this.exit();
    window.addEventListener('keydown', (e) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (this.root.style.display === 'none' || tag === 'INPUT' || tag === 'SELECT') return;
      const aimKeys: Record<string, AimKey | 'grow' | 'shrink' | 'match' | 'commit'> = {
        ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
        '+': 'grow', '=': 'grow', '-': 'shrink', '_': 'shrink', m: 'match', M: 'match', Enter: 'commit',
      };
      if (this.buildMode && (e.key === 'q' || e.key === 'e')) {
        e.preventDefault();
        this.viewport.spinAboutTarget((e.key === 'q' ? 1 : -1) * Math.PI / 12);
        return;
      }
      if (this.buildMode && aimKeys[e.key] !== undefined && this.keyboardAim3D(aimKeys[e.key])) {
        e.preventDefault();
        return;
      }
      if (e.key === 'Escape' && !this.buildMode) { e.preventDefault(); this.exit(); return; }
      const command = e.metaKey || e.ctrlKey;
      if (command && e.key.toLowerCase() === 'z') { e.preventDefault(); this.restore(e.shiftKey ? this.history.redo(this.snapshot()) : this.history.undo(this.snapshot())); }
      else if (command && e.key.toLowerCase() === 'c') { e.preventDefault(); this.clipboard = cloneCourse([...this.selectedSet].map((i) => this.course[i]).filter(Boolean)); }
      else if (command && e.key.toLowerCase() === 'v') { e.preventDefault(); this.pasteClipboard(); }
      else if (e.key === 'Escape' && this.buildMode) { this.buildSession.release(); this.placingGroup = null; this.keyboardAim = null; this.keyboardAimClient = null; this.viewport.updateBuildGhost(null); this.syncBuildHighlights(); }
      else if (e.key.toLowerCase() === 'f' && this.buildMode) { e.preventDefault(); this.toggleFabric(); }
      else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); this.deleteSelected(); }
      else if (e.key.toLowerCase() === 'w') mode('translate');
      else if (e.key.toLowerCase() === 'e') mode('rotate');
      else if (e.key.toLowerCase() === 's') mode('scale');
    });
  }

  private syncFields(): void {
    const q = <T extends HTMLElement>(id: string): T => this.root.querySelector(`#${id}`)! as T;
    q('te-none').style.display = this.selected < 0 ? '' : 'none'; q('te-fields').style.display = this.selected < 0 ? 'none' : '';
    if (this.selected < 0) return;
    const item = this.course[this.selected];
    const euler = new THREE.Euler().setFromQuaternion(new THREE.Quaternion(...itemQuaternion(item)), 'YXZ');
    q<HTMLInputElement>('te-x').value = item.position[0].toFixed(1);
    q<HTMLInputElement>('te-y').value = item.position[1].toFixed(1);
    q<HTMLInputElement>('te-z').value = item.position[2].toFixed(1);
    q<HTMLInputElement>('te-pitch').value = THREE.MathUtils.radToDeg(euler.x).toFixed(0);
    q<HTMLInputElement>('te-yaw').value = THREE.MathUtils.radToDeg(euler.y).toFixed(0);
    q<HTMLInputElement>('te-roll').value = THREE.MathUtils.radToDeg(euler.z).toFixed(0);
    q<HTMLInputElement>('te-size').value = item.size.toFixed(2);
  }

  private syncTerrainFields(): void {
    const field = <T extends HTMLInputElement | HTMLSelectElement>(id: string): T => this.root.querySelector(`#${id}`)! as T;
    field<HTMLSelectElement>('te-terrain-profile').value = this.terrain.profile;
    field<HTMLSelectElement>('te-terrain-theme').value = this.terrain.theme;
    field<HTMLInputElement>('te-terrain-relief').value = String(Math.round(this.terrain.amplitudeScale * 100));
    field<HTMLInputElement>('te-terrain-seed').value = String(this.terrain.seed);
    this.root.querySelector('#te-terrain-relief-v')!.textContent = `${Math.round(this.terrain.amplitudeScale * 100)}%`;
  }

  private fit(): void {
    this.draw(); this.viewport.fit(this.course);
  }

  private draw(): void {
    const routeOrder = new Map((this.race?.checkpointIds ?? []).map((id, index) => [id, index]));
    this.viewport.sync(this.course, this.selectedSet, this.selected, routeOrder);
    this.refreshBuild();
    this.root.querySelector('#te-hint')!.textContent = `${this.course.length} objects · ${this.selectedSet.size} selected · ${this.buildMode ? 'BUILD: GROUND=NEW · SOCKET/CORNER=ANCHOR · AIM+CLICK=PIPE · ARROWS=SNAP-AIM+ENTER · ⌘Z/⇧⌘Z=UNDO/REDO · F=FABRIC · SHIFT-CLICK=REMOVE · ESC=RELEASE' :this.routeMode ? 'ROUTE: CLICK START ARCH, THEN GATES IN FLOWN ORDER' : this.placing ? 'CLICK GROUND TO PLACE ' + this.asset : 'orbit/pan/zoom · shift-click multi-select · W/E/S transform'}`;
  }

  private select3D(index: number, additive: boolean): void {
    if (this.routeMode) { this.addRouteCheckpoint(index); return; }
    if (index < 0) this.clearSelection();
    else if (additive) {
      if (this.selectedSet.has(index)) this.selectedSet.delete(index); else this.selectedSet.add(index);
      this.selected = this.selectedSet.has(index) ? index : ([...this.selectedSet].at(-1) ?? -1);
    } else { this.selectedSet = new Set([index]); this.selected = index; }
    this.syncFields(); this.draw();
  }

  private place3D(x: number, z: number): void {
    if (!this.placing) return;
    this.placeAssetAt(this.asset, x, z);
  }

  private placeAssetAt(asset: CourseAssetId, x: number, z: number): void {
    this.captureHistory();
    const item = createSnappedCourseItem(asset, x, z, this.snapIncrement, newCourseObjectId());
    this.course.push(item);
    this.selected = this.course.length - 1; this.selectedSet = new Set([this.selected]);
    this.placing = false; this.viewport.setPlacing(false);
    this.root.querySelector('#te-status')!.textContent = `${COURSE_ASSET_CATALOG.find((entry) => entry.id === asset)?.label ?? 'asset'} placed · undo removes it`;
    this.syncFields(); this.draw();
  }

  private endAssetDrag(): void {
    this.draggingAsset = null;
    this.dragPreviewKey = '';
    this.viewport?.clearDropPreview();
  }

  private transform3D(updates: readonly EditorTransformUpdate[]): void {
    if (!updates.some((update) => Boolean(this.course[update.index]))) return;
    this.captureHistory();
    // TransformControls already snaps the shared pivot. Re-snapping every
    // child independently here would deform a rotated multi-object selection.
    this.course = applyCourseTransformUpdates(this.course, updates, 0);
    this.syncFields(); this.draw();
  }

  private snapshot() {
    return { course: this.course, selected: [...this.selectedSet], structures: this.buildSession.serializeAll() };
  }

  private captureHistory(): void {
    this.history.capture(this.course, this.selectedSet, this.buildSession.serializeAll());
  }

  private restore(snapshot: { course: CourseItem[]; selected: number[]; structures?: SnapStructureJSON[] } | null): void {
    if (!snapshot) return;
    this.course = cloneCourse(snapshot.course);
    this.selectedSet = new Set(snapshot.selected.filter((i) => i >= 0 && i < this.course.length));
    this.selected = [...this.selectedSet].at(-1) ?? -1;
    this.buildSession.load(snapshot.structures ?? []);
    // History replaces the graph wholesale. Never let an aim/hover created
    // against the previous graph survive and commit on the next click.
    this.keyboardAim = null;
    this.keyboardAimClient = null;
    this.lastMouseGhost = null;
    this.lastBuildPick = null;
    this.hoverSocketId = null;
    this.pendingFarPlant = null;
    this.placingGroup = null;
    this.viewport.updateBuildGhost(null);
    this.viewport.updateFaceHighlight(null, false);
    this.syncFields(); this.draw();
    const pipes = this.buildSession.all().reduce((total, structure) => total + structure.pipes.size, 0);
    this.root.querySelector('#te-status')!.textContent = `history restored · ${pipes} PVC pipe${pipes === 1 ? '' : 's'} · ⌘Z undo · ⇧⌘Z redo`;
  }

  // --- snap builder (PVC structures) -----------------------------------------

  private toggleBuildMode(): void {
    this.buildMode = !this.buildMode;
    this.placing = false;
    this.routeMode = false;
    this.placingGroup = null;
    this.viewport.setPlacing(false);
    this.viewport.setBuildMode(this.buildMode);
    if (!this.buildMode) { this.buildSession.release(); this.hoverSocketId = null; }
    const button = this.root.querySelector('#te-build') as HTMLButtonElement;
    button.setAttribute('aria-pressed', String(this.buildMode));
    button.style.background = this.buildMode ? '#245f3a' : '';
    (this.root.querySelector('#te-group-block') as HTMLDivElement).style.display = this.buildMode ? 'block' : 'none';
    if (this.buildMode) {
      this.refreshGroupList();
      // jump straight into the close-up build view on the existing work
      const first = this.buildSession.all()[0];
      if (first) this.focusStructure(first.id);
    }
    this.root.querySelector('#te-status')!.textContent = this.buildMode
      ? 'build mode: click ground to start a structure · click a socket to anchor · q/e spin the view · shift-click removes a pipe'
      : 'build mode off';
    this.draw();
  }

  private saveGroup(): void {
    const status = this.root.querySelector('#te-status')!;
    const source = this.buildSession.groupSource();
    if (!source) {
      status.textContent = 'anchor a socket on the structure you want to save (or keep exactly one structure)';
      return;
    }
    const nameField = this.root.querySelector('#te-group-name') as HTMLInputElement;
    const name = nameField.value.trim() || `group ${loadSnapGroups().length + 1}`;
    storeSnapGroup(name, normalizeGroupStructure(source));
    nameField.value = '';
    this.refreshGroupList(name);
    status.textContent = `group “${name}” saved · ${source.pipes.size} pipes — place copies from the list`;
  }

  private refreshGroupList(selected = ''): void {
    const select = this.root.querySelector('#te-group-list') as HTMLSelectElement;
    const groups = availableSnapGroups();
    select.replaceChildren(new Option('MultiGP presets + saved groups…', ''));
    for (const group of groups) {
      select.add(new Option(`${group.name} · ${group.structure.pipes.length} pipes`, group.name));
    }
    select.value = selected;
    (this.root.querySelector('#te-group-remove') as HTMLButtonElement).disabled = !selected || isBuiltinSnapGroup(selected);
  }

  /** Terrain height lookup, cached per terrain-settings object identity. */
  private heightAt = (x: number, z: number): number => {
    if (this.terrainFieldKey !== this.terrain) {
      this.terrainField = new TerrainField(this.terrain);
      this.terrainFieldKey = this.terrain;
    }
    return this.terrainField!.heightAtWorld(x, z);
  };

  private buildHover3D(pick: BuildPick): void {
    if (!this.buildMode) return;
    // While keyboard-aiming, background pointer noise must not steal the
    // ghost — only a deliberate mouse move (>25 px) hands it back.
    if (this.keyboardAim) {
      const [ax, ay] = this.keyboardAimClient ?? pick.client;
      if (Math.hypot(pick.client[0] - ax, pick.client[1] - ay) < 25) return;
      this.keyboardAim = null;
      this.keyboardAimClient = null;
    }
    this.lastBuildPick = pick;
    const hover = this.buildSession.hover(pick.ray, pick.ground);
    this.hoverSocketId = hover.socket?.socketId ?? null;
    if (hover.ghost) {
      const [sx, sy, sz] = hover.ghost.start, [ex, ey, ez] = hover.ghost.end;
      const length = Math.hypot(ex - sx, ey - sy, ez - sz) || 1;
      this.lastMouseGhost = { dir: [(ex - sx) / length, (ey - sy) / length, (ez - sz) / length], length };
    }
    this.viewport.updateBuildGhost(hover.ghost);
    this.viewport.updateFaceHighlight(hover.face?.polygon ?? null, hover.face?.hasFabric ?? false);
    this.syncBuildHighlights();
  }

  /**
   * Arrow-key aiming: jump the anchored ghost between snap directions
   * (↑/↓ elevation rings, ←/→ heading within a ring), +/- length, Enter
   * commits. Any real mouse movement hands the ghost back to the pointer.
   */
  private keyboardAim3D(key: AimKey | 'grow' | 'shrink' | 'match' | 'commit'): boolean {
    if (!this.buildMode || !this.buildSession.anchored) return false;
    const status = this.root.querySelector('#te-status')!;
    if (key === 'commit') {
      if (!this.keyboardAim) return false;
      const planned = this.buildSession.planGhost(this.keyboardAim.dir, this.keyboardAim.length);
      if (!planned) return false;
      this.captureHistory();
      this.buildSession.apply(planned);
      this.keyboardAim = null;
      this.keyboardAimClient = null;
      this.draw();
      if (planned.kind === 'pipe') this.focusStructure(planned.structureId);
      status.textContent = 'pipe committed · still anchored at its far end — keep aiming';
      return true;
    }
    const seed = this.keyboardAim ?? this.lastMouseGhost ?? { dir: [0, 1, 0] as [number, number, number], length: 1 };
    if (key === 'match') {
      const matched = nextSiblingLength(this.buildSession.siblingLengths(), seed.length);
      if (matched === null) return false;
      this.keyboardAim = { dir: seed.dir, length: matched };
    } else if (key === 'grow' || key === 'shrink') {
      this.keyboardAim = { dir: seed.dir, length: Math.max(0.25, seed.length + (key === 'grow' ? 0.25 : -0.25)) };
    } else {
      const next = nextAimDirection(this.buildSession.aimCandidates(), seed.dir, key);
      if (!next) return false;
      this.keyboardAim = { dir: [next[0], next[1], next[2]], length: seed.length };
    }
    this.keyboardAimClient ??= this.lastBuildPick?.client ?? [0, 0];
    const ghost = this.buildSession.ghostAt(this.keyboardAim.dir, this.keyboardAim.length);
    if (!ghost) return false;
    this.keyboardAim.length = Math.hypot(
      ghost.end[0] - ghost.start[0], ghost.end[1] - ghost.start[1], ghost.end[2] - ghost.start[2]);
    this.viewport.updateBuildGhost(ghost);
    const elevation = Math.round(Math.asin(Math.max(-1, Math.min(1, this.keyboardAim.dir[1]))) * 180 / Math.PI);
    status.textContent = `aim ${elevation > 0 ? '↑' : elevation < 0 ? '↓' : '→'} ${Math.abs(elevation)}° · ${ghost.matched ? 'matched leg · ' : ''}${this.keyboardAim.length.toFixed(2)} m · ${ghost.irl ? 'IRL fitting' : 'not a catalogue fitting'} · arrows aim · M matches · +/- length · enter commits`;
    return true;
  }

  /** F while hovering a planar frame cycle: toggle its fabric fill. */
  private toggleFabric(): void {
    if (!this.buildMode || !this.lastBuildPick) return;
    const status = this.root.querySelector('#te-status')!;
    const planned = this.buildSession.planFabric(this.lastBuildPick.ray);
    if (!planned) { status.textContent = 'hover a closed planar frame, then press F to fill it with fabric'; return; }
    if (planned.kind !== 'fabric') return;
    this.captureHistory();
    this.buildSession.apply(planned);
    this.draw();
    const addedFace = planned.ops.find((op) => op.kind === 'addFabric')?.face;
    if (addedFace) {
      const structure = this.buildSession.get(planned.structureId);
      const face = structure?.fabricFaces.find((entry) => entry.id === addedFace.id);
      const solid = structure && face && fabricItem(structure, face, this.heightAt) !== null;
      status.textContent = face?.pattern === 'open'
        ? 'open checkpoint added — true-size race aperture, editor-visible and non-colliding in flight · F removes it'
        : solid
        ? 'fabric gate added — real collider bands around an open aperture · F changes it to a non-colliding checkpoint'
        : 'fabric recorded, but only rectangular 4-corner faces compile to colliders — this one is skipped';
    } else {
      status.textContent = 'fabric removed';
    }
  }

  private buildAction3D(pick: BuildPick, modifiers: { delete: boolean; secondary: boolean }): void {
    if (!this.buildMode) return;
    const status = this.root.querySelector('#te-status')!;
    if (modifiers.secondary) {
      this.buildSession.release();
      this.placingGroup = null;
      this.viewport.updateBuildGhost(null);
      this.syncBuildHighlights();
      status.textContent = 'anchor released';
      return;
    }
    if (this.placingGroup && pick.ground && !modifiers.delete) {
      const group = availableSnapGroups().find((entry) => entry.name === this.placingGroup);
      this.placingGroup = null;
      if (!group) { status.textContent = 'that saved group is gone'; return; }
      this.captureHistory();
      const placed = this.buildSession.placeGroup(group.structure, pick.ground);
      this.draw();
      if (placed) this.focusStructure(placed.id);
      status.textContent = placed
        ? `“${group.name}” placed · its open sockets are live — keep building from them`
        : 'the saved group could not be placed';
      return;
    }
    // While keyboard-aiming, a click commits exactly the ghost on screen.
    if (this.keyboardAim && !modifiers.delete) {
      this.keyboardAim3D('commit');
      return;
    }
    const confirmFar = this.pendingFarPlant !== null && pick.ground !== null
      && Math.hypot(pick.ground.x - this.pendingFarPlant[0], pick.ground.z - this.pendingFarPlant[1]) < 2;
    const planned = this.buildSession.plan(pick.ray, pick.ground, { delete: modifiers.delete, confirmFar });
    this.pendingFarPlant = planned?.kind === 'reject' && planned.confirmable && pick.ground
      ? [pick.ground.x, pick.ground.z] : null;
    if (!planned) return;
    if (planned.mutates) this.captureHistory();
    this.buildSession.apply(planned);
    this.draw();
    if (planned.kind === 'ground') this.focusStructure(planned.structure.id);
    else if (planned.kind === 'anchor' || planned.kind === 'pipe') this.focusStructure(planned.structureId);
    this.buildHover3D(pick); // refresh ghost/anchor feedback immediately
    status.textContent = {
      anchor: 'anchored — aim and click to run a pipe · arrows snap-aim · click the socket again to let go',
      release: 'anchor released',
      ground: 'structure started · a new pipe stands on the ground — click its top socket to keep building',
      pipe: 'pipe committed · fittings derive automatically — undo reverts the whole click',
      fabric: 'fabric toggled',
      delete: 'pipe removed',
      reject: planned.kind === 'reject' ? planned.reason : '',
    }[planned.kind];
  }

  /** Re-centre the build camera on the structure being worked on. */
  private focusStructure(structureId: string): void {
    const bounds = this.buildSession.bounds(structureId);
    if (bounds) this.viewport.focusBuild(bounds.center, bounds.radius);
  }

  /** Route authoring accepts derived snap fabric gates as ordered checkpoints. */
  private selectSnap3D(id: string): void {
    const status = this.root.querySelector('#te-status')!;
    if (!this.routeMode) {
      status.textContent = 'PVC structures are edited in BUILD PVC mode · in route authoring they can be checkpoints';
      return;
    }
    if (!this.race) return;
    const item = this.compiledSnapItems.find((entry) => entry.id === id);
    if (!item) return;
    if (this.race.checkpointIds.length === 0) {
      status.textContent = 'the route must begin with a start / finish arch';
      return;
    }
    if (item.type !== 'gate' || !item.aperture) {
      status.textContent = 'only fabric gates with an open aperture can be race checkpoints — press F on a face in build mode';
      return;
    }
    if (this.race.checkpointIds.includes(id)) {
      status.textContent = 'that checkpoint is already in the route';
      return;
    }
    this.race.checkpointIds.push(id);
    this.syncRaceFields(); this.draw();
    status.textContent = `gate ${this.race.checkpointIds.length - 1} added · PVC fabric gate`;
  }

  /** Structures render whether or not build mode is active (they are track). */
  private refreshBuild(): void {
    const items = this.buildSession.all().flatMap((structure) => compileStructure(structure, this.heightAt));
    this.compiledSnapItems = items;
    this.viewport.renderBuildItems(items);
    this.viewport.renderBuildSockets(this.buildMode
      ? this.buildSession.openSockets().map((socket) => ({ socketId: socket.socketId, pos: socket.pos, kind: socket.kind }))
      : []);
    this.syncBuildHighlights();
    const info = this.root.querySelector('#te-build-info')!;
    if (this.buildSession.isEmpty) { info.textContent = ''; return; }
    const structures = this.buildSession.all();
    const pipes = structures.reduce((total, s) => total + s.pipes.size, 0);
    const floating = structures.reduce((total, s) => total + evaluateGrounding(s).floating.size, 0);
    const irl = structures.every((s) => structureIsIrlBuildable(s));
    info.textContent = `${structures.length}× · ${pipes} pipes · ${floating === 0 ? 'grounded ✓' : `⚠ ${floating} floating`} · ${irl ? 'IRL ✓' : '⚠ not IRL-buildable'}`;
  }

  private syncBuildHighlights(): void {
    this.viewport.highlightSockets([
      this.buildSession.anchored?.socketId, this.hoverSocketId,
    ].filter((id): id is string => Boolean(id)));
  }

  private clearSelection(): void { this.selected = -1; this.selectedSet.clear(); }

  private deleteSelected(): void {
    if (!this.selectedSet.size) return;
    this.captureHistory();
    for (const index of [...this.selectedSet].sort((a, b) => b - a)) this.course.splice(index, 1);
    this.clearSelection(); this.syncFields(); this.draw();
  }

  private pasteClipboard(): void {
    if (!this.clipboard.length) return;
    this.captureHistory();
    const start = this.course.length;
    const pasted = cloneCourse(this.clipboard);
    for (const item of pasted) { item.id = newCourseObjectId(); item.position[0] += 3; item.position[2] += 3; }
    this.course.push(...pasted);
    this.selectedSet = new Set(pasted.map((_, i) => start + i));
    this.selected = this.course.length - 1; this.syncFields(); this.draw();
  }

  private loadTrack(track: TrackPackage, status: string): void {
    this.captureHistory();
    this.currentTrack = track;
    this.course = cloneCourse(track.course);
    this.buildSession.load(track.structures ?? []);
    this.race = track.race ? { ...track.race, checkpointIds: [...track.race.checkpointIds], startGrid: { ...track.race.startGrid } } : null;
    this.terrain = { ...track.terrain };
    this.viewport.setTerrain(this.terrain);
    this.routeMode = false;
    this.name = track.name;
    (this.root.querySelector('#te-name') as HTMLInputElement).value = this.name;
    this.clearSelection(); this.syncFields(); this.syncTerrainFields(); this.syncRaceFields(); this.fit(); this.draw();
    this.root.querySelector('#te-status')!.textContent = status;
  }

  private saveToLibrary(): void {
    try {
      this.currentTrack = createTrackPackage(this.name, this.course, this.currentTrack ?? undefined, this.race, this.terrain, this.buildSession.serializeAll());
      this.course = cloneCourse(this.currentTrack.course);
      this.race = this.currentTrack.race ? { ...this.currentTrack.race, checkpointIds: [...this.currentTrack.race.checkpointIds], startGrid: { ...this.currentTrack.race.startGrid } } : null;
      storeTrack(this.currentTrack); this.refreshLibrary(this.currentTrack.id);
      this.root.querySelector('#te-status')!.textContent = `saved “${this.currentTrack.name}” · ${this.course.length} objects`;
    } catch {
      this.root.querySelector('#te-status')!.textContent = 'track could not be saved';
    }
  }

  private refreshLibrary(selectedId = this.currentTrack?.id ?? ''): void {
    const select = this.root.querySelector('#te-library') as HTMLSelectElement;
    const tracks = loadTrackLibrary();
    select.replaceChildren(new Option(tracks.length ? 'saved tracks…' : 'no saved tracks', ''));
    for (const track of tracks) select.add(new Option(`${track.name} · ${track.course.length}`, track.id));
    select.value = selectedId;
  }

  private async refreshCommunity(selectedId = ''): Promise<void> {
    const status = this.root.querySelector('#te-status')!;
    const select = this.root.querySelector('#te-community-list') as HTMLSelectElement;
    const query = (this.root.querySelector('#te-community-search') as HTMLInputElement).value;
    const difficultyValue = (this.root.querySelector('#te-community-difficulty') as HTMLSelectElement).value;
    const difficulty = difficultyValue === '' ? undefined : Number(difficultyValue) as TrackDifficultyRating;
    status.textContent = 'loading community tracks…';
    try {
      this.communityTracks = await listCommunityTracks(query, difficulty);
      select.replaceChildren(new Option(this.communityTracks.length ? 'community tracks…' : 'no matching tracks', ''));
      for (const track of this.communityTracks) {
        const terrain = track.terrain.profile === 'flat' ? track.terrain.theme : track.terrain.profile;
        const difficultyLabel = track.difficulty.rating === 0
          ? track.difficulty.label : `D${track.difficulty.rating} ${track.difficulty.label}`;
        select.add(new Option(`${track.name} · ${track.author} · ${difficultyLabel} · ${track.objects} objects · ${terrain}`, track.id));
      }
      select.value = selectedId;
      this.communityLoaded = true;
      status.textContent = `${this.communityTracks.length} community track${this.communityTracks.length === 1 ? '' : 's'} found`;
    } catch (error) {
      this.communityLoaded = false;
      status.textContent = error instanceof Error ? `community unavailable: ${error.message}` : 'community catalog unavailable';
    }
  }

  private async loadCommunityTrack(): Promise<void> {
    const select = this.root.querySelector('#te-community-list') as HTMLSelectElement;
    const status = this.root.querySelector('#te-status')!;
    if (!select.value) { status.textContent = 'choose a community track first'; return; }
    status.textContent = 'validating community track…';
    try {
      const track = await getCommunityTrack(select.value);
      this.loadTrack(track, `community track by ${this.communityTracks.find((entry) => entry.id === select.value)?.author ?? 'another pilot'} — inspect, save, or fly`);
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : 'community track could not be loaded';
    }
  }

  /**
   * Local VelociDrone library (dev server reads the installed client's
   * databases). Absent endpoint (static build, no install) keeps the whole
   * section hidden rather than showing a dead control.
   */
  private async refreshVelocidrone(): Promise<void> {
    const block = this.root.querySelector('#te-velo-block') as HTMLDivElement;
    const select = this.root.querySelector('#te-velo-list') as HTMLSelectElement;
    try {
      this.velocidroneTracks = await listVelocidroneLibrary();
      this.velocidroneLoaded = true;
      if (!this.velocidroneTracks.length) { block.style.display = 'none'; return; }
      block.style.display = 'block';
      select.replaceChildren(new Option('VelociDrone tracks on this machine…', ''));
      this.velocidroneTracks.forEach((entry, index) => {
        select.add(new Option(`${entry.name} · ${entry.date.slice(0, 10)}`, String(index)));
      });
    } catch {
      this.velocidroneLoaded = true;
      block.style.display = 'none';
    }
  }

  private async loadVelocidroneTrack(): Promise<void> {
    const select = this.root.querySelector('#te-velo-list') as HTMLSelectElement;
    const status = this.root.querySelector('#te-status')!;
    const entry = this.velocidroneTracks[Number(select.value)];
    if (!select.value || !entry) { status.textContent = 'choose a VelociDrone track first'; return; }
    status.textContent = 'importing VelociDrone track…';
    try {
      const { name, track } = await getVelocidroneLibraryTrack(entry.db, entry.id);
      let skipped = 0;
      const converted = importVelocidroneTrack(track, {
        name: name.replaceAll('+', ' '), onSkip: () => { skipped++; },
      });
      converted.id = localVelocidronePackageId(entry.db, entry.id);
      this.loadTrack(
        converted,
        `VelociDrone track imported${skipped ? ` (${skipped} unsupported props skipped)` : ''} — save to keep it`,
      );
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : 'VelociDrone track could not be imported';
    }
  }

  /** Install independent FPVsim copies of every readable local track. */
  private async importAllVelocidroneTracks(): Promise<void> {
    const status = this.root.querySelector('#te-status')!;
    if (!this.velocidroneTracks.length) { status.textContent = 'no readable VelociDrone tracks found'; return; }
    status.textContent = `importing ${this.velocidroneTracks.length} VelociDrone tracks…`;
    let imported = 0, skippedObjects = 0, failed = 0;
    for (const entry of this.velocidroneTracks) {
      try {
        const { name, track } = await getVelocidroneLibraryTrack(entry.db, entry.id);
        const converted = importVelocidroneTrack(track, {
          name: name.replaceAll('+', ' '), onSkip: () => { skippedObjects++; },
        });
        converted.id = localVelocidronePackageId(entry.db, entry.id);
        storeTrack(converted);
        imported++;
      } catch { failed++; }
    }
    this.refreshLibrary();
    status.textContent = `${imported} standalone track${imported === 1 ? '' : 's'} saved`
      + `${skippedObjects ? ` · ${skippedObjects} unsupported/extra props omitted` : ''}`
      + `${failed ? ` · ${failed} failed` : ''}`;
  }

  private async publishToCommunity(): Promise<void> {
    const status = this.root.querySelector('#te-status')!;
    const author = (this.root.querySelector('#te-community-author') as HTMLInputElement).value.trim();
    if (!author) { status.textContent = 'enter a pilot name before publishing'; return; }
    localStorage.setItem('fpvsim-pilot-name-v1', author.slice(0, 24));
    status.textContent = 'validating and publishing immutable track copy…';
    try {
      const track = createTrackPackage(this.name, this.course, this.currentTrack ?? undefined, this.race, this.terrain, this.buildSession.serializeAll());
      const published = await publishTrackToCommunity(track, author);
      (this.root.querySelector('#te-community-search') as HTMLInputElement).value = '';
      await this.refreshCommunity(published.id);
      status.textContent = `published “${published.name}” · community id ${published.id.slice(0, 8)}`;
    } catch (error) {
      status.textContent = error instanceof Error ? `publish failed: ${error.message}` : 'track could not be published';
    }
  }

  private async copyShareLink(): Promise<void> {
    const status = this.root.querySelector('#te-status')!;
    try {
      status.textContent = 'building share link…';
      const track = createTrackPackage(this.name, this.course, this.currentTrack ?? undefined, this.race, this.terrain, this.buildSession.serializeAll());
      const code = await encodeTrackShare(track);
      const url = `${location.origin}${location.pathname}#track=${code}`;
      const result = this.root.querySelector('#te-share-result') as HTMLDivElement;
      const field = this.root.querySelector('#te-share-url') as HTMLInputElement;
      const open = this.root.querySelector('#te-share-open') as HTMLAnchorElement;
      field.value = url; open.href = url; result.style.display = '';
      await this.copyText(url);
      status.textContent = `share link copied · ${(url.length / 1_000).toFixed(1)} kB · track data stays in the link`;
    } catch {
      status.textContent = 'could not copy share link';
    }
  }

  private async loadSharedTrackFromLocation(): Promise<void> {
    const match = /^#track=([a-zA-Z0-9_-]+)$/.exec(location.hash);
    if (!match) return;
    try {
      this.loadTrack(await decodeTrackShare(match[1]), 'shared track opened — inspect it, then save or fly');
      this.open();
    } catch {
      this.root.querySelector('#te-status')!.textContent = 'this share link is invalid or unsupported';
      this.open();
    }
  }

  private async copyText(value: string): Promise<void> {
    if (navigator.clipboard?.writeText) {
      try {
        let timer = 0;
        await Promise.race([
          navigator.clipboard.writeText(value),
          new Promise<never>((_, reject) => { timer = window.setTimeout(() => reject(new Error('clipboard timeout')), 700); }),
        ]);
        clearTimeout(timer);
        return;
      } catch { /* permission-denied and embedded previews use the fallback */ }
    }
    const field = document.createElement('textarea');
    field.value = value; field.setAttribute('readonly', '');
    field.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(field); field.select();
    const copied = document.execCommand('copy');
    field.remove();
    if (!copied) throw new Error('clipboard unavailable');
  }

  private startRouteAuthoring(): void {
    this.race ??= { laps: 3, checkpointIds: [], startGrid: { slots: 8, spacingM: 1.5, setbackM: 4 } };
    this.updateRaceSettings();
    this.race.checkpointIds = [];
    this.routeMode = true;
    this.clearSelection(); this.syncFields(); this.syncRaceFields(); this.draw();
    this.root.querySelector('#te-status')!.textContent = 'click the start / finish arch first';
  }

  private detectRoute(): void {
    const checkpointIds = inferRaceCheckpointIds(this.course);
    if (checkpointIds.length < 2) {
      this.root.querySelector('#te-status')!.textContent = 'could not detect a route — add a start arch followed by gates';
      return;
    }
    this.race ??= { laps: 3, checkpointIds: [], startGrid: { slots: 8, spacingM: 1.5, setbackM: 4 } };
    this.updateRaceSettings();
    this.race.checkpointIds = checkpointIds;
    this.routeMode = false; this.syncRaceFields(); this.draw();
    this.root.querySelector('#te-status')!.textContent = `detected ${checkpointIds.length - 1} ordered gates — rotate objects to set arrow direction`;
  }

  private addRouteCheckpoint(index: number): void {
    const item = this.course[index];
    if (!item || !this.race) return;
    const expected = this.race.checkpointIds.length === 0 ? 'arch' : 'gate';
    if (item.type !== expected) {
      this.root.querySelector('#te-status')!.textContent = expected === 'arch' ? 'the route must begin with a start / finish arch' : 'choose race gates after the start arch';
      return;
    }
    if (!item.id) item.id = newCourseObjectId();
    if (this.race.checkpointIds.includes(item.id)) {
      this.root.querySelector('#te-status')!.textContent = 'that checkpoint is already in the route';
      return;
    }
    this.race.checkpointIds.push(item.id);
    this.syncRaceFields(); this.draw();
    this.root.querySelector('#te-status')!.textContent = this.race.checkpointIds.length === 1 ? 'start set — click gates in flown order' : `gate ${this.race.checkpointIds.length - 1} added`;
  }

  private finishRouteAuthoring(): void {
    if (!this.race || this.race.checkpointIds.length < 2) {
      this.root.querySelector('#te-status')!.textContent = 'route needs a start arch and at least one gate';
      return;
    }
    this.routeMode = false; this.syncRaceFields(); this.draw();
    this.root.querySelector('#te-status')!.textContent = `race route ready · ${this.race.checkpointIds.length - 1} gates`;
  }

  private updateRaceSettings(): void {
    if (!this.race) return;
    const number = (id: string, fallback: number) => Number((this.root.querySelector(`#${id}`) as HTMLInputElement).value) || fallback;
    this.race.laps = Math.max(1, Math.min(99, Math.round(number('te-race-laps', 3))));
    this.race.startGrid.slots = Math.max(1, Math.min(16, Math.round(number('te-grid-slots', 8))));
    this.race.startGrid.spacingM = Math.max(0.5, Math.min(20, number('te-grid-spacing', 1.5)));
    this.race.startGrid.setbackM = Math.max(1, Math.min(100, number('te-grid-setback', 4)));
    this.syncRaceFields();
  }

  private syncRaceFields(): void {
    const race = this.race;
    const set = (id: string, value: number) => { (this.root.querySelector(`#${id}`) as HTMLInputElement).value = String(value); };
    set('te-race-laps', race?.laps ?? 3); set('te-grid-slots', race?.startGrid.slots ?? 8);
    set('te-grid-spacing', race?.startGrid.spacingM ?? 1.5); set('te-grid-setback', race?.startGrid.setbackM ?? 4);
    const summary = this.root.querySelector('#te-route-summary')!;
    summary.textContent = race ? `${this.routeMode ? 'authoring · ' : ''}${Math.max(0, race.checkpointIds.length - 1)} gates · ${race.laps} laps · ${race.startGrid.slots} starts` : 'automatic route · 3 laps · 1 start';
    for (const id of ['te-race-laps', 'te-grid-slots', 'te-grid-spacing', 'te-grid-setback']) {
      (this.root.querySelector(`#${id}`) as HTMLInputElement).disabled = !race;
    }
  }

  private cloneRace(): AuthoredRace | null {
    return this.race ? { ...this.race, checkpointIds: [...this.race.checkpointIds], startGrid: { ...this.race.startGrid } } : null;
  }
}
