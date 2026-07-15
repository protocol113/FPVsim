/**
 * ScreenManager — minimal state-based navigation for NEEDFPV's areas.
 *
 * The WebGL canvas stays permanently mounted; screens are DOM layers above it
 * (z-index --z-screen), toggled with the same `.open` class pattern the
 * existing dialogs use. `show()` also stamps `body[data-screen=…]` so CSS can
 * scope flight chrome to the flight screen with one rule and zero JS in the
 * render loop.
 *
 * Structurally typed against tiny element interfaces so unit tests run
 * without a DOM.
 */

export type ScreenName = 'landing' | 'flight' | 'race';

export interface ScreenEl {
  classList: { add(cls: string): void; remove(cls: string): void };
  focus?(options?: { preventScroll?: boolean }): void;
}

export interface ScreenHost {
  dataset: { screen?: string };
}

export interface Screen {
  /** Overlay element toggled with `.open`; null for screens with no overlay (flight). */
  el: ScreenEl | null;
  /** True if the screen fully hides the 3D view (render loop may skip draws). */
  coversCanvas: boolean;
  onEnter?(): void;
  onLeave?(): void;
}

export class ScreenManager<N extends string = ScreenName> {
  private screens = new Map<N, Screen>();
  private current: N | null = null;
  private listeners = new Set<(name: N) => void>();

  constructor(private host: ScreenHost) {}

  register(name: N, screen: Screen): void {
    this.screens.set(name, screen);
  }

  get active(): N | null { return this.current; }

  get coversCanvas(): boolean {
    return this.current !== null && (this.screens.get(this.current)?.coversCanvas ?? false);
  }

  show(name: N): void {
    const next = this.screens.get(name);
    if (!next) throw new Error(`unknown screen: ${name}`);
    if (this.current === name) return;
    if (this.current !== null) {
      const prev = this.screens.get(this.current);
      prev?.el?.classList.remove('open');
      prev?.onLeave?.();
    }
    this.current = name;
    this.host.dataset.screen = name;
    next.el?.classList.add('open');
    // Move focus onto the screen so Enter can't re-fire the button that
    // triggered navigation (flight arming is Enter-keyed).
    next.el?.focus?.({ preventScroll: true });
    next.onEnter?.();
    for (const cb of this.listeners) cb(name);
  }

  /** Subscribe to screen changes; returns unsubscribe. */
  onChange(cb: (name: N) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
}
