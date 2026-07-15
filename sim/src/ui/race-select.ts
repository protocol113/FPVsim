/**
 * Race area — track select screen with an inline pre-race panel (mode chips,
 * facts, GO TO GRID). Mirrors design/components/race/{track-select,pre-race}.html.
 * Dumb module: main.ts supplies the track list, PBs and the go-to-grid action.
 */
import type { RaceMode } from '../race/results';
import type { Screen } from './screens';
import { iconSvg } from './icons';

export interface RaceTrackInfo {
  id: string;                 // 'current' = the course already loaded in the sim
  name: string;
  gates: number;
  laps: number;
  difficultyLabel: string;    // 'Unrated' | 'Beginner' | … | 'Extreme'
  difficultyRating: number;   // 0..5
  source: 'CURRENT' | 'BUILT-IN' | 'MY LIBRARY';
  pbUs: number | null;
  raceable: boolean;
}

export interface RaceSelectDeps {
  listTracks(): RaceTrackInfo[];
  aircraftName(): string;
  formatUs(us: number): string;
  currentMode(): RaceMode;
  onBack(): void;
  onGoToGrid(trackId: string, mode: RaceMode): void;
}

const MODES: { id: RaceMode; name: string; rule: string }[] = [
  { id: 'practice', name: 'PRACTICE', rule: 'free laps' },
  { id: 'qualifying', name: 'QUALIFY', rule: '2 min window' },
  { id: 'time-trial', name: 'TIME TRIAL', rule: 'standing start' },
  { id: 'race', name: 'RACE', rule: 'standing + ghosts' },
];

export class RaceSelectScreen {
  readonly el: HTMLElement;
  private gridEl!: HTMLElement;
  private panelEl!: HTMLElement;
  private searchEl!: HTMLInputElement;
  private tracks: RaceTrackInfo[] = [];
  private selected: RaceTrackInfo | null = null;
  private mode: RaceMode = 'time-trial';

  constructor(private deps: RaceSelectDeps) {
    this.el = document.createElement('div');
    this.el.id = 'race-select';
    this.el.className = 'screen';
    this.el.tabIndex = -1;
    this.el.innerHTML = `
      <header class="area-head">
        <button type="button" class="area-back" data-act="back">&lt;&lt; MENU</button>
        <div><div class="area-crumb">RACE</div><h1 class="area-title">SELECT TRACK</h1></div>
        <input class="area-search" placeholder="SEARCH TRACKS" aria-label="search tracks">
      </header>
      <main class="area-main"><div class="track-grid"></div></main>
      <div class="prerace" hidden>
        <div class="prerace-card">
          <div><div class="area-crumb" data-role="crumb"></div><h2 data-role="headline">GRID READY</h2></div>
          <div class="mode-chips">${MODES.map((m) =>
            `<button type="button" class="mode-chip" data-mode="${m.id}">${m.name}<small>${m.rule}</small></button>`).join('')}
          </div>
          <div class="prerace-facts">
            <div class="fact"><div class="k">TRACK</div><div class="v" data-role="f-track"></div></div>
            <div class="fact"><div class="k">LAPS</div><div class="v" data-role="f-laps"></div></div>
            <div class="fact"><div class="k">AIRCRAFT</div><div class="v" data-role="f-aircraft"></div></div>
            <div class="fact"><div class="k">PERSONAL BEST</div><div class="v hot" data-role="f-pb"></div></div>
          </div>
          <div class="arm-hint">ARM (ENTER) ON THE GRID — START FIRES THE COUNTDOWN</div>
          <div class="prerace-row">
            <button type="button" class="pr-btn back" data-act="close-prerace">&lt;&lt; TRACKS</button>
            <button type="button" class="pr-btn start" data-act="go">GO TO GRID &gt;&gt;</button>
          </div>
        </div>
      </div>`;

    this.gridEl = this.el.querySelector('.track-grid')!;
    this.panelEl = this.el.querySelector('.prerace')!;
    this.searchEl = this.el.querySelector('.area-search')!;
    this.searchEl.addEventListener('input', () => this.renderGrid());
    this.searchEl.addEventListener('keydown', (e) => e.stopPropagation());

    this.el.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      const modeChip = target.closest<HTMLButtonElement>('[data-mode]');
      if (modeChip) { modeChip.blur(); this.setMode(modeChip.dataset.mode as RaceMode); return; }
      const btn = target.closest<HTMLButtonElement>('[data-act]');
      if (btn) {
        btn.blur();
        const act = btn.dataset.act!;
        if (act === 'back') this.deps.onBack();
        else if (act === 'close-prerace') this.closePreRace();
        else if (act === 'go' && this.selected) this.deps.onGoToGrid(this.selected.id, this.mode);
        return;
      }
      const card = target.closest<HTMLElement>('[data-track]');
      if (card) this.openPreRace(card.dataset.track!);
      else if (target === this.panelEl) this.closePreRace();
    });
  }

  /** Rebuild the list (call on screen enter). */
  refresh(): void {
    this.tracks = this.deps.listTracks();
    this.closePreRace();
    this.renderGrid();
  }

  private renderGrid(): void {
    const q = this.searchEl.value.trim().toLowerCase();
    const shown = q ? this.tracks.filter((t) => t.name.toLowerCase().includes(q)) : this.tracks;
    this.gridEl.innerHTML = shown.length ? shown.map((t) => `
      <button type="button" class="track-card${t.raceable ? '' : ' unraceable'}" data-track="${escapeAttr(t.id)}">
        <span class="diff d${Math.min(3, Math.max(1, Math.ceil(t.difficultyRating * 0.6)))}">${escapeHtml(t.difficultyLabel.toUpperCase())}</span>
        <span class="track-map">${iconSvg('race', 34)}</span>
        <span class="track-name">${escapeHtml(t.name.toUpperCase())}</span>
        <span class="track-meta">
          <span>${t.gates} GATES · ${t.laps} LAPS</span>
          <span class="pb">${t.pbUs === null ? '—' : `PB ${this.deps.formatUs(t.pbUs)}`}</span>
          <span class="src">${t.source}</span>
        </span>
        <span class="track-go">${t.raceable ? 'RACE >>' : 'NO ROUTE — OPEN IN BUILDER'}</span>
      </button>`).join('')
      : `<p class="track-empty">NO TRACKS MATCH — BUILD ONE IN THE TRACK BUILDER</p>`;
  }

  private openPreRace(trackId: string): void {
    const track = this.tracks.find((t) => t.id === trackId);
    if (!track || !track.raceable) return;
    this.selected = track;
    this.setMode(this.deps.currentMode());
    const set = (role: string, text: string) =>
      (this.panelEl.querySelector(`[data-role="${role}"]`)!.textContent = text);
    set('crumb', `RACE · ${track.name.toUpperCase()}`);
    set('f-track', `${track.name.toUpperCase()} · ${track.gates} GATES`);
    set('f-laps', String(track.laps));
    set('f-aircraft', this.deps.aircraftName().toUpperCase());
    set('f-pb', track.pbUs === null ? '—' : this.deps.formatUs(track.pbUs));
    this.panelEl.hidden = false;
  }

  get preRaceOpen(): boolean { return !this.panelEl.hidden; }

  closePreRace(): void { this.panelEl.hidden = true; this.selected = null; }

  private setMode(mode: RaceMode): void {
    this.mode = mode;
    this.panelEl.querySelectorAll<HTMLElement>('[data-mode]').forEach((chip) =>
      chip.classList.toggle('sel', chip.dataset.mode === mode));
  }

  screen(): Screen {
    return { el: this.el, coversCanvas: true, onEnter: () => this.refresh() };
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!
  ));
}
function escapeAttr(s: string): string { return escapeHtml(s); }
