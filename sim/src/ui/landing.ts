/**
 * NEEDFPV landing screen — the front door and area selector ("Race Day"
 * design, see design/components/landing/landing.html). Each tile routes to
 * one area so flight chrome stops being a single-screen button pile.
 */
import { animatedIconSvg, AVATAR_SVGS, iconSvg } from './icons';
import type { PilotProfile } from '../pilot/profile';
import type { Screen } from './screens';

export interface LandingActions {
  onFly(): void;
  onRace(): void;
  onBuild(): void;
  onMulti(): void;
  onResults(): void;
  onEditProfile(): void;
}

export interface TickerEntry { label: string; value: string }

const TILES = [
  { id: 'fly', name: 'FLY', desc: 'Free flight. Pick a scene, rip packs, tune by feel.', go: 'ENTER >>' },
  { id: 'race', name: 'RACE', desc: 'Time trial, qualifying, race — lap timing, ghosts, replays.', go: 'SELECT >>' },
  { id: 'build', name: 'BUILD', desc: 'Track editor. VelociDrone import. Publish to the community.', go: 'SELECT >>' },
  { id: 'multi', name: 'MULTI', desc: 'Private rooms with friends. Verified records on the relay.', go: 'SELECT >>' },
] as const;

export class LandingScreen {
  readonly el: HTMLElement;
  private pilotChip!: HTMLElement;
  private tickerEl!: HTMLElement;
  private badgeEl!: HTMLElement;

  constructor(actions: LandingActions) {
    this.el = document.createElement('div');
    this.el.id = 'landing';
    this.el.className = 'screen';
    this.el.tabIndex = -1;
    this.el.innerHTML = `
      <header class="landing-head">
        <div>
          <div class="wordmark">NEED<em>FPV</em></div>
          <div class="strap">REAL BETAFLIGHT · REAL RACING</div>
        </div>
        <div class="landing-id">
          <button type="button" class="pilot-chip" data-act="profile" aria-label="edit pilot profile"></button>
          <button type="button" class="gear-btn" data-act="profile" aria-label="settings">${animatedIconSvg('settings', 20)}</button>
        </div>
      </header>
      <main class="landing-main">
        <div class="tiles">
          ${TILES.map((t) => `
            <button type="button" class="tile" data-act="${t.id}">
              ${animatedIconSvg(t.id as never, 48)}
              <span class="watermark">${iconSvg(t.id as never, 176)}</span>
              ${t.id === 'race' ? '<span class="badge" data-role="pb" hidden></span>' : ''}
              <span class="name">${t.name}</span>
              <span class="desc">${t.desc}</span>
              <span class="go">${t.go}</span>
            </button>`).join('')}
        </div>
        <button type="button" class="ticker" data-act="results" aria-label="results and history">
          <span class="rec">${iconSvg('results', 16)} RECORDS</span>
          <span data-role="ticker-entries">NO SESSIONS YET — FLY A LAP TO SET A RECORD</span>
          <span class="ticker-link">RESULTS &amp; HISTORY &gt;&gt;</span>
        </button>
      </main>
      <footer class="landing-foot">
        <span data-role="stats">SITL 8KHZ · PHYSICS 8KHZ</span>
        <span data-role="version">BETAFLIGHT 2025.12.5</span>
      </footer>`;

    this.pilotChip = this.el.querySelector('.pilot-chip')!;
    this.tickerEl = this.el.querySelector('[data-role="ticker-entries"]')!;
    this.badgeEl = this.el.querySelector('[data-role="pb"]')!;
    this.setPilot(null);

    const route: Record<string, () => void> = {
      fly: actions.onFly, race: actions.onRace, build: actions.onBuild,
      multi: actions.onMulti, results: actions.onResults, profile: actions.onEditProfile,
    };
    this.el.addEventListener('click', (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-act]');
      if (!btn) return;
      btn.blur(); // Enter must never re-fire navigation into an armed quad
      route[btn.dataset.act!]?.();
    });
  }

  /** Update the header chip from the profile (null = invite to create one). */
  setPilot(profile: PilotProfile | null): void {
    if (profile && profile.callsign) {
      const avatar = AVATAR_SVGS[profile.avatarId]?.(22) ?? '';
      this.pilotChip.innerHTML =
        `<span class="chip-avatar" style="color:${profile.accentColor}">${avatar}</span>`
        + `<span class="chip-text"><b>${escapeHtml(profile.callsign.toUpperCase())}</b><span>PILOT · SWITCH</span></span>`;
    } else {
      this.pilotChip.innerHTML =
        `<span class="chip-text"><b>NEW PILOT</b><span>CREATE PROFILE</span></span>`;
    }
  }

  /** Personal-best badge on the RACE tile ('' hides it). */
  setRaceBadge(text: string): void {
    this.badgeEl.textContent = text;
    this.badgeEl.hidden = !text;
  }

  setTicker(entries: TickerEntry[]): void {
    if (!entries.length) return;
    this.tickerEl.innerHTML = entries
      .map((e) => `${escapeHtml(e.label)} — <b>${escapeHtml(e.value)}</b>`)
      .join('<span class="tick-sep"> · </span>');
  }

  setFooterStats(text: string): void {
    this.el.querySelector('[data-role="stats"]')!.textContent = text;
  }

  screen(): Screen {
    return { el: this.el, coversCanvas: true };
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!
  ));
}
