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
import { TrackEditHistory, snap, translatedSelection } from './editor-state';

const STORAGE_KEY = 'fpvsim-track-v1';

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

function validCourse(value: unknown): value is CourseItem[] {
  if (!Array.isArray(value) || value.length > 500) return false;
  const types = new Set(['gate', 'flag', 'pylon', 'box', 'arch', 'wall', 'hurdle']);
  return value.every((item) => {
    const v = item as CourseItem;
    return types.has(v?.type) && Array.isArray(v.position) && v.position.length === 3
      && v.position.every(Number.isFinite) && Number.isFinite(v.yaw) && Number.isFinite(v.size)
      && v.size > 0.05 && Array.isArray(v.colliders) && v.colliders.length > 0;
  });
}

export class TrackEditor {
  private root: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private course = cloneCourse(COURSE);
  private selected = -1;
  private selectedSet = new Set<number>();
  private readonly history = new TrackEditHistory();
  private clipboard: CourseItem[] = [];
  private snapIncrement = 0.1;
  private dragLast: [number, number] | null = null;
  private placing = false;
  private dragging = false;
  private asset: CourseAssetId = 'gate-5ft';
  private centerX = 60;
  private centerZ = -25;
  private pxPerMeter = 3.2;
  private name = 'Custom Track';

  constructor(private readonly onApply: (course: CourseItem[], name: string) => void) {
    this.root = document.createElement('div');
    this.root.style.cssText = 'display:none;position:fixed;inset:0;z-index:30;background:#071018ee;color:#d7e6ef;font:13px ui-monospace,monospace;';
    this.root.innerHTML = `<div style="height:100%;display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:10px;padding:10px;box-sizing:border-box">
      <div style="position:relative;min-width:0"><canvas id="te-canvas" width="1200" height="800" style="width:100%;height:100%;background:#10251b;border:1px solid #385267;touch-action:none"></canvas><div id="te-hint" style="position:absolute;left:12px;top:10px;background:#071018bb;padding:6px">drag objects · wheel zoom · click empty space to deselect</div></div>
      <aside style="overflow:auto;background:#0c1720;padding:12px;border:1px solid #385267">
        <h2 style="margin-top:0">TRACK EDITOR</h2>
        <label>name <input id="te-name" value="Custom Track" style="width:100%"></label>
        <h3>assets</h3><select id="te-asset" style="width:100%">${COURSE_ASSET_CATALOG.map((a) => `<option value="${a.id}">${a.label}</option>`).join('')}</select>
        <button id="te-place" style="width:100%;margin-top:6px">PLACE ASSET</button>
        <div style="margin-top:8px"><button id="te-undo">undo</button><button id="te-redo">redo</button><label style="margin-left:8px">snap <select id="te-snap"><option value="0">off</option><option value="0.1" selected>0.1 m</option><option value="0.25">0.25 m</option><option value="0.5">0.5 m</option><option value="1">1 m</option></select></label></div>
        <h3>selected object(s)</h3><div id="te-none">select an object · shift-click adds</div><div id="te-fields" style="display:none">
          <label>X m <input id="te-x" type="number" step="0.1"></label><label>Z m <input id="te-z" type="number" step="0.1"></label>
          <label>yaw ° <input id="te-yaw" type="number" step="5"></label><label>size m <input id="te-size" type="number" min="0.1" step="0.1"></label>
          <div><button id="te-duplicate">duplicate</button><button id="te-delete">delete</button><button id="te-copy">copy</button><button id="te-paste">paste</button></div>
        </div>
        <h3>track</h3><div><button id="te-default">default</button><button id="te-blank">blank</button><button id="te-fit">fit view</button></div>
        <div style="margin-top:6px"><button id="te-save">save browser</button><button id="te-load">load browser</button></div>
        <div style="margin-top:6px"><button id="te-export">export JSON</button><label style="display:inline-block"><span style="display:inline-block;padding:5px 8px;background:#24394a;border:1px solid #557086">import JSON</span><input id="te-import" type="file" accept="application/json" style="display:none"></label></div>
        <button id="te-fly" style="width:100%;margin-top:18px;background:#245f3a">FLY THIS TRACK</button><button id="te-close" style="width:100%;margin-top:6px">close</button>
        <p id="te-status" style="color:#8fbf9f"></p>
      </aside></div>`;
    document.body.appendChild(this.root);
    this.canvas = this.root.querySelector('#te-canvas')!;
    this.ctx = this.canvas.getContext('2d')!;
    this.bind();
  }

  open(): void { this.root.style.display = 'block'; this.fit(); this.draw(); }
  close(): void { this.root.style.display = 'none'; }

  private bind(): void {
    const q = <T extends HTMLElement>(id: string): T => this.root.querySelector(`#${id}`)! as T;
    q<HTMLSelectElement>('te-snap').onchange = (e) => { this.snapIncrement = Number((e.currentTarget as HTMLSelectElement).value); };
    q('te-undo').onclick = () => this.restore(this.history.undo(this.snapshot()));
    q('te-redo').onclick = () => this.restore(this.history.redo(this.snapshot()));
    q<HTMLSelectElement>('te-asset').onchange = (e) => { this.asset = (e.currentTarget as HTMLSelectElement).value as CourseAssetId; };
    q<HTMLButtonElement>('te-place').onclick = () => { this.placing = true; q('te-status').textContent = 'click the map to place'; };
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
    q('te-default').onclick = () => { this.history.capture(this.course, this.selectedSet); this.course = cloneCourse(COURSE); this.clearSelection(); this.fit(); this.syncFields(); this.draw(); };
    q('te-blank').onclick = () => { this.history.capture(this.course, this.selectedSet); this.course = []; this.clearSelection(); this.syncFields(); this.fit(); };
    q('te-fit').onclick = () => this.fit();
    q('te-save').onclick = () => { localStorage.setItem(STORAGE_KEY, JSON.stringify({ name: this.name, course: this.course })); q('te-status').textContent = `saved ${this.course.length} objects`; };
    q('te-load').onclick = () => { try { const d = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null'); if (!validCourse(d?.course)) throw new Error(); this.course = cloneCourse(d.course); this.name = d.name ?? 'Custom Track'; q<HTMLInputElement>('te-name').value = this.name; this.fit(); this.draw(); q('te-status').textContent = 'loaded'; } catch { q('te-status').textContent = 'no valid saved track'; } };
    q('te-export').onclick = () => { const url = URL.createObjectURL(new Blob([JSON.stringify({ version: 1, name: this.name, course: this.course }, null, 2)], { type: 'application/json' })); const a = document.createElement('a'); a.href = url; a.download = `${this.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase() || 'track'}.json`; a.click(); URL.revokeObjectURL(url); };
    q<HTMLInputElement>('te-import').onchange = async (e) => { const file = (e.currentTarget as HTMLInputElement).files?.[0]; if (!file) return; try { const d = JSON.parse(await file.text()); if (!validCourse(d?.course)) throw new Error(); this.course = cloneCourse(d.course); this.name = d.name ?? file.name; q<HTMLInputElement>('te-name').value = this.name; this.fit(); this.draw(); q('te-status').textContent = 'imported'; } catch { q('te-status').textContent = 'invalid track JSON'; } };
    q('te-fly').onclick = () => { this.onApply(cloneCourse(this.course), this.name); this.close(); };
    q('te-close').onclick = () => this.close();
    this.canvas.onpointerdown = (e) => this.pointerDown(e);
    this.canvas.onpointermove = (e) => this.pointerMove(e);
    this.canvas.onpointerup = () => { this.dragging = false; this.dragLast = null; };
    this.canvas.onwheel = (e) => { e.preventDefault(); this.pxPerMeter = Math.max(0.8, Math.min(18, this.pxPerMeter * (e.deltaY > 0 ? 0.88 : 1.14))); this.draw(); };
    window.addEventListener('keydown', (e) => {
      if (this.root.style.display === 'none' || (e.target as HTMLElement)?.tagName === 'INPUT') return;
      const command = e.metaKey || e.ctrlKey;
      if (command && e.key.toLowerCase() === 'z') { e.preventDefault(); this.restore(e.shiftKey ? this.history.redo(this.snapshot()) : this.history.undo(this.snapshot())); }
      else if (command && e.key.toLowerCase() === 'c') { e.preventDefault(); this.clipboard = cloneCourse([...this.selectedSet].map((i) => this.course[i]).filter(Boolean)); }
      else if (command && e.key.toLowerCase() === 'v') { e.preventDefault(); this.pasteClipboard(); }
      else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); this.deleteSelected(); }
    });
  }

  private pointerDown(e: PointerEvent): void {
    const [x, z] = this.fromScreen(e);
    if (this.placing) {
      this.history.capture(this.course, this.selectedSet);
      this.course.push(createCourseItem(this.asset, snap(x, this.snapIncrement), snap(z, this.snapIncrement)));
      this.selected = this.course.length - 1; this.selectedSet = new Set([this.selected]); this.placing = false; this.root.querySelector('#te-status')!.textContent = 'asset placed'; this.syncFields(); this.draw(); return;
    }
    let nearest = -1; let distance = 16 / this.pxPerMeter;
    for (let i = 0; i < this.course.length; i++) { const d = Math.hypot(this.course[i].position[0] - x, this.course[i].position[2] - z); if (d < distance) { distance = d; nearest = i; } }
    if (nearest < 0) this.clearSelection();
    else if (e.shiftKey) {
      if (this.selectedSet.has(nearest)) this.selectedSet.delete(nearest); else this.selectedSet.add(nearest);
      this.selected = this.selectedSet.has(nearest) ? nearest : ([...this.selectedSet].at(-1) ?? -1);
    } else if (!this.selectedSet.has(nearest)) { this.selectedSet = new Set([nearest]); this.selected = nearest; }
    this.dragging = nearest >= 0 && this.selectedSet.has(nearest);
    if (this.dragging) { this.history.capture(this.course, this.selectedSet); this.dragLast = [x, z]; }
    this.syncFields(); this.draw();
  }

  private pointerMove(e: PointerEvent): void {
    if (!this.dragging || this.selected < 0 || !(e.buttons & 1)) return;
    const [x, z] = this.fromScreen(e);
    if (!this.dragLast) this.dragLast = [x, z];
    const dx = x - this.dragLast[0], dz = z - this.dragLast[1];
    this.course = translatedSelection(this.course, this.selectedSet, dx, dz, this.snapIncrement);
    this.dragLast = [x, z]; this.syncFields(); this.draw();
  }

  private fromScreen(e: PointerEvent): [number, number] {
    const r = this.canvas.getBoundingClientRect(); const sx = (e.clientX - r.left) * this.canvas.width / r.width; const sy = (e.clientY - r.top) * this.canvas.height / r.height;
    return [this.centerX + (sx - this.canvas.width / 2) / this.pxPerMeter, this.centerZ + (sy - this.canvas.height / 2) / this.pxPerMeter];
  }

  private syncFields(): void {
    const q = <T extends HTMLElement>(id: string): T => this.root.querySelector(`#${id}`)! as T;
    q('te-none').style.display = this.selected < 0 ? '' : 'none'; q('te-fields').style.display = this.selected < 0 ? 'none' : '';
    if (this.selected < 0) return; const item = this.course[this.selected]; q<HTMLInputElement>('te-x').value = item.position[0].toFixed(1); q<HTMLInputElement>('te-z').value = item.position[2].toFixed(1); q<HTMLInputElement>('te-yaw').value = (item.yaw * 180 / Math.PI).toFixed(0); q<HTMLInputElement>('te-size').value = item.size.toFixed(2);
  }

  private fit(): void {
    if (!this.course.length) { this.centerX = 0; this.centerZ = 0; this.pxPerMeter = 5; this.draw(); return; }
    const xs = this.course.map((i) => i.position[0]); const zs = this.course.map((i) => i.position[2]); const minX = Math.min(...xs), maxX = Math.max(...xs), minZ = Math.min(...zs), maxZ = Math.max(...zs); this.centerX = (minX + maxX) / 2; this.centerZ = (minZ + maxZ) / 2; this.pxPerMeter = Math.max(0.8, Math.min(12, Math.min(this.canvas.width / Math.max(maxX - minX + 20, 20), this.canvas.height / Math.max(maxZ - minZ + 20, 20)))); this.draw();
  }

  private draw(): void {
    const c = this.ctx, w = this.canvas.width, h = this.canvas.height; c.fillStyle = '#10251b'; c.fillRect(0, 0, w, h); c.strokeStyle = '#284738'; c.lineWidth = 1;
    const grid = this.pxPerMeter > 5 ? 5 : 10; const left = this.centerX - w / 2 / this.pxPerMeter, top = this.centerZ - h / 2 / this.pxPerMeter;
    for (let x = Math.floor(left / grid) * grid; x < left + w / this.pxPerMeter; x += grid) { const sx = w / 2 + (x - this.centerX) * this.pxPerMeter; c.beginPath(); c.moveTo(sx, 0); c.lineTo(sx, h); c.stroke(); }
    for (let z = Math.floor(top / grid) * grid; z < top + h / this.pxPerMeter; z += grid) { const sy = h / 2 + (z - this.centerZ) * this.pxPerMeter; c.beginPath(); c.moveTo(0, sy); c.lineTo(w, sy); c.stroke(); }
    this.course.forEach((item, i) => { const x = w / 2 + (item.position[0] - this.centerX) * this.pxPerMeter, y = h / 2 + (item.position[2] - this.centerZ) * this.pxPerMeter; const r = Math.max(5, Math.min(18, item.size * this.pxPerMeter * .28)); c.save(); c.translate(x, y); c.rotate(item.yaw); c.fillStyle = this.selectedSet.has(i) ? '#fff36b' : item.type === 'gate' ? '#ff7133' : item.type === 'flag' ? '#f3f4f5' : item.type === 'wall' ? '#42a5d9' : item.type === 'hurdle' ? '#9ed85d' : '#d8a85c'; c.strokeStyle = '#071018'; c.lineWidth = 2; if (item.type === 'gate' || item.type === 'arch' || item.type === 'hurdle') { c.strokeRect(-r, -3, r * 2, 6); } else if (item.type === 'wall') { c.fillRect(-r, -4, r * 2, 8); } else { c.beginPath(); c.arc(0, 0, r, 0, Math.PI * 2); c.fill(); c.stroke(); } c.beginPath(); c.moveTo(0, 0); c.lineTo(0, -r - 7); c.strokeStyle = '#8fe3ff'; c.stroke(); c.restore(); });
    this.root.querySelector('#te-hint')!.textContent = `${this.course.length} objects · ${this.selectedSet.size} selected · ${this.placing ? 'CLICK TO PLACE ' + this.asset : 'shift-click multi-select · drag · wheel zoom'}`;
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
}
