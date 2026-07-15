import { describe, expect, it } from 'vitest';
import { ScreenManager, type Screen, type ScreenEl } from '../screens';

function fakeEl(): ScreenEl & { classes: Set<string>; focused: number } {
  const classes = new Set<string>();
  const el = {
    classes,
    focused: 0,
    classList: { add: (c: string) => void classes.add(c), remove: (c: string) => void classes.delete(c) },
    focus: () => { el.focused++; },
  };
  return el;
}

function setup() {
  const host = { dataset: {} as { screen?: string } };
  const mgr = new ScreenManager<'landing' | 'flight'>(host);
  const landingEl = fakeEl();
  const log: string[] = [];
  const landing: Screen = {
    el: landingEl, coversCanvas: true,
    onEnter: () => log.push('landing:enter'), onLeave: () => log.push('landing:leave'),
  };
  const flight: Screen = {
    el: null, coversCanvas: false,
    onEnter: () => log.push('flight:enter'), onLeave: () => log.push('flight:leave'),
  };
  mgr.register('landing', landing);
  mgr.register('flight', flight);
  return { host, mgr, landingEl, log };
}

describe('ScreenManager', () => {
  it('starts inactive with no canvas cover', () => {
    const { mgr } = setup();
    expect(mgr.active).toBeNull();
    expect(mgr.coversCanvas).toBe(false);
  });

  it('opens the target screen, stamps the host, and focuses the overlay', () => {
    const { host, mgr, landingEl } = setup();
    mgr.show('landing');
    expect(mgr.active).toBe('landing');
    expect(host.dataset.screen).toBe('landing');
    expect(landingEl.classes.has('open')).toBe(true);
    expect(landingEl.focused).toBe(1);
    expect(mgr.coversCanvas).toBe(true);
  });

  it('closes the previous screen and fires leave before enter', () => {
    const { mgr, landingEl, log } = setup();
    mgr.show('landing');
    mgr.show('flight');
    expect(landingEl.classes.has('open')).toBe(false);
    expect(log).toEqual(['landing:enter', 'landing:leave', 'flight:enter']);
    expect(mgr.coversCanvas).toBe(false);
  });

  it('is idempotent for the active screen', () => {
    const { mgr, log } = setup();
    mgr.show('landing');
    mgr.show('landing');
    expect(log).toEqual(['landing:enter']);
  });

  it('throws on unknown screens', () => {
    const { mgr } = setup();
    expect(() => mgr.show('nope' as never)).toThrow(/unknown screen/);
  });

  it('notifies subscribers and honors unsubscribe', () => {
    const { mgr } = setup();
    const seen: string[] = [];
    const off = mgr.onChange((n) => seen.push(n));
    mgr.show('landing');
    off();
    mgr.show('flight');
    expect(seen).toEqual(['landing']);
  });
});
