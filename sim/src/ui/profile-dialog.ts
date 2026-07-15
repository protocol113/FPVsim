/**
 * Pilot profile dialog — create/edit the local pilot (callsign, accent,
 * avatar). Mirrors design/components/menu/pilot-profile.html.
 */
import { AVATAR_SVGS } from './icons';
import {
  CALLSIGN_MAX, loadPilotProfile, PILOT_ACCENTS, PILOT_AVATARS, sanitizeCallsign,
  savePilotProfile, type PilotAvatarId, type PilotProfile,
} from '../pilot/profile';

export class PilotProfileDialog {
  readonly el: HTMLElement;
  private accent: string = PILOT_ACCENTS[0];
  private avatar: PilotAvatarId = PILOT_AVATARS[0];
  private input!: HTMLInputElement;
  private errorEl!: HTMLElement;
  private saveListeners = new Set<(profile: PilotProfile) => void>();

  constructor() {
    this.el = document.createElement('div');
    this.el.id = 'pilot-dialog';
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-modal', 'true');
    this.el.setAttribute('aria-label', 'pilot profile');
    this.el.innerHTML = `
      <div class="pilot-card">
        <h2>PILOT PROFILE</h2>
        <p class="sub">Stored in this browser. Feeds multiplayer rooms and verified records —
          accounts can plug in later without losing anything.</p>
        <label for="pilot-callsign">CALLSIGN</label>
        <input id="pilot-callsign" type="text" maxlength="${CALLSIGN_MAX}" autocomplete="nickname"
               placeholder="YOUR CALLSIGN">
        <div class="hint">Max ${CALLSIGN_MAX} characters — shown in rosters, standings and records.</div>
        <label>ACCENT</label>
        <div class="swatches">
          ${PILOT_ACCENTS.map((c) => `<button type="button" class="sw" data-accent="${c}"
              style="background:${c}" aria-label="accent ${c}"></button>`).join('')}
        </div>
        <div class="hint">Your color in rosters, standings and your replay ghost.</div>
        <label>AVATAR</label>
        <div class="avatars">
          ${PILOT_AVATARS.map((id) => `<button type="button" class="av" data-avatar="${id}"
              aria-label="avatar ${id}">${AVATAR_SVGS[id](32)}</button>`).join('')}
        </div>
        <div class="pilot-error" role="alert"></div>
        <div class="row">
          <button type="button" class="btn secondary" data-act="cancel">CANCEL</button>
          <button type="button" class="btn" data-act="save">SAVE PILOT</button>
        </div>
      </div>`;

    this.input = this.el.querySelector('#pilot-callsign')!;
    this.errorEl = this.el.querySelector('.pilot-error')!;

    this.el.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      if (target === this.el) { this.close(); return; } // scrim click
      const sw = target.closest<HTMLButtonElement>('[data-accent]');
      if (sw) { this.selectAccent(sw.dataset.accent!); sw.blur(); return; }
      const av = target.closest<HTMLButtonElement>('[data-avatar]');
      if (av) { this.selectAvatar(av.dataset.avatar as PilotAvatarId); av.blur(); return; }
      const act = target.closest<HTMLButtonElement>('[data-act]');
      if (!act) return;
      act.blur();
      if (act.dataset.act === 'cancel') this.close();
      else this.save();
    });
    this.input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); this.save(); }
      event.stopPropagation(); // typing must never reach flight input handling
    });
  }

  onSave(cb: (profile: PilotProfile) => void): void { this.saveListeners.add(cb); }

  open(): void {
    const current = loadPilotProfile();
    this.input.value = current?.callsign ?? '';
    this.selectAccent(current?.accentColor ?? PILOT_ACCENTS[0]);
    this.selectAvatar(current?.avatarId ?? PILOT_AVATARS[0]);
    this.errorEl.textContent = '';
    this.el.classList.add('open');
    this.input.focus();
  }

  close(): void { this.el.classList.remove('open'); }

  private selectAccent(color: string): void {
    this.accent = color;
    this.el.querySelectorAll<HTMLElement>('[data-accent]').forEach((sw) =>
      sw.classList.toggle('sel', sw.dataset.accent === color));
  }

  private selectAvatar(id: PilotAvatarId): void {
    this.avatar = id;
    this.el.querySelectorAll<HTMLElement>('[data-avatar]').forEach((av) =>
      av.classList.toggle('sel', av.dataset.avatar === id));
  }

  private save(): void {
    const callsign = sanitizeCallsign(this.input.value);
    if (!callsign) { this.errorEl.textContent = 'Enter a callsign first.'; this.input.focus(); return; }
    const profile = savePilotProfile({ callsign, accentColor: this.accent, avatarId: this.avatar });
    this.close();
    for (const cb of this.saveListeners) cb(profile);
  }
}
