import {
  COURSE,
  COURSE_ASSET_CATALOG,
  cloneCourse,
  createCourseItem,
  gate,
  flag,
  pylon,
  box,
  arch,
  wall,
  hurdle,
  type CourseAssetId,
  type CourseItem,
} from './course';
import { TrackEditHistory, snap } from './editor-state';
import { TrackEditorViewport, type EditorTransformMode } from './editor-viewport';
import { loadTrackLibrary, removeTrack, storeTrack } from './track-library';
import {
  createTrackPackage, decodeTrackShare, encodeTrackShare, parseTrackPackage, trackDownloadName,
  type TrackPackage,
} from './track-package';

function resized(item: CourseItem, size: number): CourseItem {
  const [x, , z] = item.position;
  const yaw = item.yaw * 180 / Math.PI;
  switch (item.type) {
    case 'gate': return gate(x, z, yaw, size);
    case 'flag': return flag(x, z, yaw, size);
    case 'pylon': return pylon(x, z, size);
    case 'box': return box(x, z, size, yaw);
    case 'arch': return arch(x, z, yaw, size);
    case 'wall': return wall(x, z, yaw, size);
    case 'hurdle': return hurdle(x, z, yaw, size);
  }
}

export class TrackEditor {
  private root: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private viewport: TrackEditorViewport;
  private course = cloneCourse(COURSE);
  private selected = -1;
  private selectedSet = new Set<number>();
  private readonly history = new TrackEditHistory();
  private clipboard: CourseItem[] = [];
  private snapIncrement = 0.1;
  private placing = false;
  private asset: CourseAssetId = 'gate-5ft';
  private name = 'Custom Track';
  private currentTrack: TrackPackage | null = null;

  constructor(private readonly onApply: (course: CourseItem[], name: string) => void) {
    this.root = document.createElement('div');
    this.root.style.cssText = 'display:none;position:fixed;inset:0;z-index:30;background:#071018ee;color:#d7e6ef;font:13px ui-monospace,monospace;';
    this.root.innerHTML = `<div style="height:100%;display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:10px;padding:10px;box-sizing:border-box">
      <div style="position:relative;min-width:0;min-height:0;overflow:hidden"><canvas id="te-canvas" style="position:absolute;inset:0;display:block;width:100%;height:100%;background:#10251b;border:1px solid #385267;touch-action:none;box-sizing:border-box"></canvas><div id="te-hint" style="position:absolute;left:12px;top:10px;background:#071018bb;padding:6px">orbit · pan · zoom · select objects</div></div>
      <aside style="overflow:auto;background:#0c1720;padding:12px;border:1px solid #385267">
        <h2 style="margin-top:0">TRACK EDITOR</h2>
        <label>name <input id="te-name" value="Custom Track" style="width:100%"></label>
        <h3>assets</h3><select id="te-asset" style="width:100%">${COURSE_ASSET_CATALOG.map((a) => `<option value="${a.id}">${a.label}</option>`).join('')}</select>
        <button id="te-place" style="width:100%;margin-top:6px">PLACE ASSET</button>
        <div style="margin-top:8px"><button id="te-move">move W</button><button id="te-rotate">rotate E</button><button id="te-scale">scale S</button></div>
        <div style="margin-top:8px"><button id="te-undo">undo</button><button id="te-redo">redo</button><label style="margin-left:8px">snap <select id="te-snap"><option value="0">off</option><option value="0.1" selected>0.1 m</option><option value="0.25">0.25 m</option><option value="0.5">0.5 m</option><option value="1">1 m</option></select></label></div>
        <h3>selected object(s)</h3><div id="te-none">select an object · shift-click adds</div><div id="te-fields" style="display:none">
          <label>X m <input id="te-x" type="number" step="0.1"></label><label>Z m <input id="te-z" type="number" step="0.1"></label>
          <label>yaw ° <input id="te-yaw" type="number" step="5"></label><label>size m <input id="te-size" type="number" min="0.1" step="0.1"></label>
          <div><button id="te-duplicate">duplicate</button><button id="te-delete">delete</button><button id="te-copy">copy</button><button id="te-paste">paste</button></div>
        </div>
        <h3>track</h3><div><button id="te-default">default</button><button id="te-blank">blank</button><button id="te-fit">fit view</button></div>
        <div style="margin-top:6px"><button id="te-save">save to library</button><button id="te-share">copy share link</button></div>
        <div id="te-share-result" style="display:none;margin-top:6px"><input id="te-share-url" readonly aria-label="share link" style="width:100%"><a id="te-share-open" target="_blank" rel="noopener" style="color:#8fc8ef">open shared copy</a></div>
        <div style="margin-top:6px"><select id="te-library" style="max-width:170px"><option value="">saved tracks…</option></select><button id="te-load">load</button><button id="te-remove">delete</button></div>
        <div style="margin-top:6px"><button id="te-export">export track</button><label style="display:inline-block"><span style="display:inline-block;padding:5px 8px;background:#24394a;border:1px solid #557086">import track</span><input id="te-import" type="file" accept="application/json,.fpvtrack.json" style="display:none"></label></div>
        <button id="te-fly" style="width:100%;margin-top:18px;background:#245f3a">FLY THIS TRACK</button><button id="te-close" style="width:100%;margin-top:6px">close</button>
        <p id="te-status" style="color:#8fbf9f"></p>
      </aside></div>`;
    document.body.appendChild(this.root);
    this.canvas = this.root.querySelector('#te-canvas')!;
    this.viewport = new TrackEditorViewport(this.canvas, {
      select: (index, additive) => this.select3D(index, additive),
      place: (x, z) => this.place3D(x, z),
      transform: (index, x, z, yaw, size) => this.transform3D(index, x, z, yaw, size),
    });
    this.bind();
    this.refreshLibrary();
    void this.loadSharedTrackFromLocation();
    window.addEventListener('hashchange', () => void this.loadSharedTrackFromLocation());
  }

  open(): void { this.root.style.display = 'block'; this.viewport.setActive(true); this.fit(); this.draw(); }
  close(): void { this.root.style.display = 'none'; this.viewport.setActive(false); }

  private bind(): void {
    const q = <T extends HTMLElement>(id: string): T => this.root.querySelector(`#${id}`)! as T;
    q<HTMLSelectElement>('te-snap').onchange = (e) => { this.snapIncrement = Number((e.currentTarget as HTMLSelectElement).value); this.viewport.setSnap(this.snapIncrement); };
    const mode = (value: EditorTransformMode): void => this.viewport.setMode(value);
    q('te-move').onclick = () => mode('translate'); q('te-rotate').onclick = () => mode('rotate'); q('te-scale').onclick = () => mode('scale');
    q('te-undo').onclick = () => this.restore(this.history.undo(this.snapshot()));
    q('te-redo').onclick = () => this.restore(this.history.redo(this.snapshot()));
    q<HTMLSelectElement>('te-asset').onchange = (e) => { this.asset = (e.currentTarget as HTMLSelectElement).value as CourseAssetId; };
    q<HTMLButtonElement>('te-place').onclick = () => { this.placing = true; this.viewport.setPlacing(true); q('te-status').textContent = 'click the ground to place'; };
    q<HTMLInputElement>('te-name').oninput = (e) => { this.name = (e.currentTarget as HTMLInputElement).value; };
    const update = (): void => {
      if (this.selected < 0) return;
      const old = this.course[this.selected];
      const next = resized(old, Math.max(0.1, Number(q<HTMLInputElement>('te-size').value)));
      next.position[0] = Number(q<HTMLInputElement>('te-x').value);
      next.position[2] = Number(q<HTMLInputElement>('te-z').value);
      next.yaw = Number(q<HTMLInputElement>('te-yaw').value) * Math.PI / 180;
      this.course[this.selected] = next;
      this.draw();
    };
    for (const id of ['te-x', 'te-z', 'te-yaw', 'te-size']) {
      const input = q<HTMLInputElement>(id);
      input.onfocus = () => this.history.capture(this.course, this.selectedSet);
      input.oninput = update;
    }
    q('te-delete').onclick = () => this.deleteSelected();
    q('te-copy').onclick = () => { this.clipboard = cloneCourse([...this.selectedSet].map((i) => this.course[i]).filter(Boolean)); };
    q('te-paste').onclick = () => this.pasteClipboard();
    q('te-duplicate').onclick = () => { this.clipboard = cloneCourse([...this.selectedSet].map((i) => this.course[i]).filter(Boolean)); this.pasteClipboard(); };
    q('te-default').onclick = () => { this.history.capture(this.course, this.selectedSet); this.currentTrack = null; this.course = cloneCourse(COURSE); this.clearSelection(); this.fit(); this.syncFields(); this.draw(); };
    q('te-blank').onclick = () => { this.history.capture(this.course, this.selectedSet); this.currentTrack = null; this.course = []; this.clearSelection(); this.syncFields(); this.fit(); };
    q('te-fit').onclick = () => this.fit();
    q('te-save').onclick = () => this.saveToLibrary();
    q('te-load').onclick = () => { const id = q<HTMLSelectElement>('te-library').value; const track = loadTrackLibrary().find((entry) => entry.id === id); if (track) this.loadTrack(track, 'loaded from library'); else q('te-status').textContent = 'choose a saved track'; };
    q('te-remove').onclick = () => { const id = q<HTMLSelectElement>('te-library').value; if (!id) return; removeTrack(id); if (this.currentTrack?.id === id) this.currentTrack = null; this.refreshLibrary(); q('te-status').textContent = 'removed from this browser'; };
    q('te-share').onclick = () => void this.copyShareLink();
    q('te-export').onclick = () => { const track = createTrackPackage(this.name, this.course, this.currentTrack ?? undefined); const url = URL.createObjectURL(new Blob([JSON.stringify(track, null, 2)], { type: 'application/json' })); const a = document.createElement('a'); a.href = url; a.download = trackDownloadName(track.name); a.click(); URL.revokeObjectURL(url); };
    q<HTMLInputElement>('te-import').onchange = async (e) => { const file = (e.currentTarget as HTMLInputElement).files?.[0]; if (!file) return; try { this.loadTrack(parseTrackPackage(JSON.parse(await file.text())), 'imported — save to keep it in this browser'); } catch { q('te-status').textContent = 'invalid or unsupported track file'; } finally { (e.currentTarget as HTMLInputElement).value = ''; } };
    q('te-fly').onclick = () => { this.onApply(cloneCourse(this.course), this.name); this.close(); };
    q('te-close').onclick = () => this.close();
    window.addEventListener('keydown', (e) => {
      if (this.root.style.display === 'none' || (e.target as HTMLElement)?.tagName === 'INPUT') return;
      const command = e.metaKey || e.ctrlKey;
      if (command && e.key.toLowerCase() === 'z') { e.preventDefault(); this.restore(e.shiftKey ? this.history.redo(this.snapshot()) : this.history.undo(this.snapshot())); }
      else if (command && e.key.toLowerCase() === 'c') { e.preventDefault(); this.clipboard = cloneCourse([...this.selectedSet].map((i) => this.course[i]).filter(Boolean)); }
      else if (command && e.key.toLowerCase() === 'v') { e.preventDefault(); this.pasteClipboard(); }
      else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); this.deleteSelected(); }
      else if (e.key.toLowerCase() === 'w') mode('translate');
      else if (e.key.toLowerCase() === 'e') mode('rotate');
      else if (e.key.toLowerCase() === 's') mode('scale');
    });
  }

  private syncFields(): void {
    const q = <T extends HTMLElement>(id: string): T => this.root.querySelector(`#${id}`)! as T;
    q('te-none').style.display = this.selected < 0 ? '' : 'none'; q('te-fields').style.display = this.selected < 0 ? 'none' : '';
    if (this.selected < 0) return; const item = this.course[this.selected]; q<HTMLInputElement>('te-x').value = item.position[0].toFixed(1); q<HTMLInputElement>('te-z').value = item.position[2].toFixed(1); q<HTMLInputElement>('te-yaw').value = (item.yaw * 180 / Math.PI).toFixed(0); q<HTMLInputElement>('te-size').value = item.size.toFixed(2);
  }

  private fit(): void {
    this.draw(); this.viewport.fit(this.course);
  }

  private draw(): void {
    this.viewport.sync(this.course, this.selectedSet, this.selected);
    this.root.querySelector('#te-hint')!.textContent = `${this.course.length} objects · ${this.selectedSet.size} selected · ${this.placing ? 'CLICK GROUND TO PLACE ' + this.asset : 'orbit/pan/zoom · shift-click multi-select · W/E/S transform'}`;
  }

  private select3D(index: number, additive: boolean): void {
    if (index < 0) this.clearSelection();
    else if (additive) {
      if (this.selectedSet.has(index)) this.selectedSet.delete(index); else this.selectedSet.add(index);
      this.selected = this.selectedSet.has(index) ? index : ([...this.selectedSet].at(-1) ?? -1);
    } else { this.selectedSet = new Set([index]); this.selected = index; }
    this.syncFields(); this.draw();
  }

  private place3D(x: number, z: number): void {
    if (!this.placing) return;
    this.history.capture(this.course, this.selectedSet);
    this.course.push(createCourseItem(this.asset, snap(x, this.snapIncrement), snap(z, this.snapIncrement)));
    this.selected = this.course.length - 1; this.selectedSet = new Set([this.selected]);
    this.placing = false; this.viewport.setPlacing(false);
    this.root.querySelector('#te-status')!.textContent = 'asset placed'; this.syncFields(); this.draw();
  }

  private transform3D(index: number, x: number, z: number, yaw: number, size: number): void {
    const old = this.course[index]; if (!old) return;
    this.history.capture(this.course, this.selectedSet);
    const next = resized(old, Math.max(0.1, size));
    next.position[0] = snap(x, this.snapIncrement); next.position[2] = snap(z, this.snapIncrement); next.yaw = yaw;
    this.course[index] = next; this.syncFields(); this.draw();
  }

  private snapshot() { return { course: this.course, selected: [...this.selectedSet] }; }

  private restore(snapshot: { course: CourseItem[]; selected: number[] } | null): void {
    if (!snapshot) return;
    this.course = cloneCourse(snapshot.course);
    this.selectedSet = new Set(snapshot.selected.filter((i) => i >= 0 && i < this.course.length));
    this.selected = [...this.selectedSet].at(-1) ?? -1;
    this.syncFields(); this.draw();
  }

  private clearSelection(): void { this.selected = -1; this.selectedSet.clear(); }

  private deleteSelected(): void {
    if (!this.selectedSet.size) return;
    this.history.capture(this.course, this.selectedSet);
    for (const index of [...this.selectedSet].sort((a, b) => b - a)) this.course.splice(index, 1);
    this.clearSelection(); this.syncFields(); this.draw();
  }

  private pasteClipboard(): void {
    if (!this.clipboard.length) return;
    this.history.capture(this.course, this.selectedSet);
    const start = this.course.length;
    const pasted = cloneCourse(this.clipboard);
    for (const item of pasted) { item.position[0] += 3; item.position[2] += 3; }
    this.course.push(...pasted);
    this.selectedSet = new Set(pasted.map((_, i) => start + i));
    this.selected = this.course.length - 1; this.syncFields(); this.draw();
  }

  private loadTrack(track: TrackPackage, status: string): void {
    this.history.capture(this.course, this.selectedSet);
    this.currentTrack = track;
    this.course = cloneCourse(track.course);
    this.name = track.name;
    (this.root.querySelector('#te-name') as HTMLInputElement).value = this.name;
    this.clearSelection(); this.syncFields(); this.fit(); this.draw();
    this.root.querySelector('#te-status')!.textContent = status;
  }

  private saveToLibrary(): void {
    try {
      this.currentTrack = createTrackPackage(this.name, this.course, this.currentTrack ?? undefined);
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

  private async copyShareLink(): Promise<void> {
    const status = this.root.querySelector('#te-status')!;
    try {
      status.textContent = 'building share link…';
      const track = createTrackPackage(this.name, this.course, this.currentTrack ?? undefined);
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
}
