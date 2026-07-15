/**
 * NEEDFPV pixel icons — 16×16 grid SVGs in the OSD glyph language.
 * Single color via currentColor; crispEdges keeps whole-pixel rendering.
 * Animated variants carry frame groups driven by CSS in styles/screens.css
 * (retro sprite style: steps() timing, whole-pixel jumps).
 * Canonical drawings live in design/components/00-foundations/icons.html —
 * keep in sync.
 */

const SVG = (size: number, cls: string, body: string): string =>
  `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 16 16" ` +
  `shape-rendering="crispEdges" fill="currentColor" aria-hidden="true">${body}</svg>`;

const R = (x: number, y: number, w: number, h: number): string =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}"/>`;

const FLY_CORE = R(5, 5, 2, 2) + R(9, 5, 2, 2) + R(5, 9, 2, 2) + R(9, 9, 2, 2)
  + R(6, 6, 4, 4) + R(7, 4, 2, 1);
const FLY_SOLID_PROPS = R(1, 1, 4, 4) + R(11, 1, 4, 4) + R(1, 11, 4, 4) + R(11, 11, 4, 4);
const FLY_STATIC = FLY_SOLID_PROPS + FLY_CORE;

const FLAG_STATIC = R(2, 1, 1, 14)
  + R(4, 1, 2, 2) + R(8, 1, 2, 2) + R(12, 1, 2, 2)
  + R(6, 3, 2, 2) + R(10, 3, 2, 2)
  + R(4, 5, 2, 2) + R(8, 5, 2, 2) + R(12, 5, 2, 2);

const BUILD_STATIC = R(1, 4, 5, 5) + R(1, 10, 5, 5) + R(7, 10, 5, 5)
  + R(11, 2, 2, 6) + R(9, 4, 6, 2);

const MULTI_Q1 = R(1, 2, 2, 2) + R(6, 2, 2, 2) + R(1, 7, 2, 2) + R(6, 7, 2, 2) + R(3, 4, 3, 3);
const MULTI_Q2 = R(8, 7, 2, 2) + R(13, 7, 2, 2) + R(8, 12, 2, 2) + R(13, 12, 2, 2) + R(10, 9, 3, 3);

const RESULTS_STATIC = R(3, 1, 10, 2) + R(4, 3, 8, 3) + R(1, 2, 2, 3) + R(13, 2, 2, 3)
  + R(7, 6, 2, 3) + R(5, 9, 6, 2) + R(4, 11, 8, 1);

const GEAR_TEETH_A = R(7, 1, 2, 3) + R(7, 12, 2, 3) + R(1, 7, 3, 2) + R(12, 7, 3, 2);
const GEAR_TEETH_B = R(3, 3, 2, 2) + R(11, 3, 2, 2) + R(3, 11, 2, 2) + R(11, 11, 2, 2);
const GEAR_CORE = R(5, 5, 6, 6) + `<rect x="7" y="7" width="2" height="2" fill="var(--bg-2)"/>`;

export type IconName = 'fly' | 'race' | 'build' | 'multi' | 'results' | 'settings';

/** Static (non-animated) icon markup. */
export function iconSvg(name: IconName, size: number): string {
  switch (name) {
    case 'fly': return SVG(size, 'px-icon', FLY_STATIC);
    case 'race': return SVG(size, 'px-icon', FLAG_STATIC);
    case 'build': return SVG(size, 'px-icon', BUILD_STATIC);
    case 'multi': return SVG(size, 'px-icon', MULTI_Q1 + MULTI_Q2);
    case 'results': return SVG(size, 'px-icon', RESULTS_STATIC);
    case 'settings': return SVG(size, 'px-icon', GEAR_TEETH_A + GEAR_TEETH_B + GEAR_CORE);
  }
}

/** Animated variant with CSS-driven sprite frame groups (hover animations). */
export function animatedIconSvg(name: IconName, size: number): string {
  switch (name) {
    case 'fly':
      return SVG(size, 'px-icon fly-icon',
        `<g class="prop-solid">${FLY_SOLID_PROPS}</g>`
        + `<g class="prop-a">${R(1, 1, 2, 2) + R(3, 3, 2, 2) + R(11, 1, 2, 2) + R(13, 3, 2, 2)
          + R(1, 11, 2, 2) + R(3, 13, 2, 2) + R(11, 11, 2, 2) + R(13, 13, 2, 2)}</g>`
        + `<g class="prop-b">${R(3, 1, 2, 2) + R(1, 3, 2, 2) + R(13, 1, 2, 2) + R(11, 3, 2, 2)
          + R(3, 11, 2, 2) + R(1, 13, 2, 2) + R(13, 11, 2, 2) + R(11, 13, 2, 2)}</g>`
        + FLY_CORE);
    case 'race':
      return SVG(size, 'px-icon flag-icon',
        R(2, 1, 1, 14)
        + `<g class="fc1">${R(4, 1, 2, 2) + R(4, 5, 2, 2)}</g>`
        + `<g class="fc2">${R(6, 3, 2, 2)}</g>`
        + `<g class="fc3">${R(8, 1, 2, 2) + R(8, 5, 2, 2)}</g>`
        + `<g class="fc4">${R(10, 3, 2, 2)}</g>`
        + `<g class="fc1">${R(12, 1, 2, 2) + R(12, 5, 2, 2)}</g>`);
    case 'build':
      return SVG(size, 'px-icon build-icon',
        `<g class="placing">${R(1, 4, 5, 5)}</g>`
        + R(1, 10, 5, 5) + R(7, 10, 5, 5)
        + `<g class="plus">${R(11, 2, 2, 6) + R(9, 4, 6, 2)}</g>`);
    case 'multi':
      return SVG(size, 'px-icon multi-icon',
        `<g class="q1">${MULTI_Q1}</g><g class="q2">${MULTI_Q2}</g>`);
    case 'settings':
      return SVG(size, 'px-icon gear-icon',
        `<g class="teeth-a">${GEAR_TEETH_A}</g><g class="teeth-b">${GEAR_TEETH_B}</g>` + GEAR_CORE);
    case 'results':
      return iconSvg('results', size);
  }
}

/** Pilot avatars (profile dialog + chips). Keys match PILOT_AVATARS ids. */
export const AVATAR_SVGS: Record<string, (size: number) => string> = {
  quad: (s) => SVG(s, 'px-icon', R(1, 1, 4, 4) + R(11, 1, 4, 4) + R(1, 11, 4, 4) + R(11, 11, 4, 4)
    + R(5, 5, 2, 2) + R(9, 5, 2, 2) + R(5, 9, 2, 2) + R(9, 9, 2, 2) + R(6, 6, 4, 4)),
  helmet: (s) => SVG(s, 'px-icon', R(3, 2, 10, 6) + R(2, 4, 12, 5) + R(3, 9, 3, 3) + R(10, 9, 3, 3)
    + R(4, 12, 2, 2) + R(10, 12, 2, 2)),
  bolt: (s) => SVG(s, 'px-icon', R(8, 1, 4, 2) + R(6, 3, 4, 2) + R(4, 5, 4, 2) + R(2, 7, 8, 2)
    + R(7, 9, 4, 2) + R(6, 11, 4, 2) + R(5, 13, 3, 2)),
  skull: (s) => SVG(s, 'px-icon', R(4, 2, 8, 2) + R(3, 4, 10, 5) + R(4, 9, 8, 2) + R(4, 11, 2, 3)
    + R(7, 11, 2, 3) + R(10, 11, 2, 3)
    + `<rect x="5" y="5" width="2" height="2" fill="var(--bg-well)"/>`
    + `<rect x="9" y="5" width="2" height="2" fill="var(--bg-well)"/>`),
  gate: (s) => SVG(s, 'px-icon', R(2, 3, 1, 10) + R(3, 3, 10, 2) + R(3, 11, 10, 2) + R(12, 3, 1, 10)
    + R(6, 7, 4, 2)),
  ghost: (s) => SVG(s, 'px-icon', R(5, 2, 6, 2) + R(3, 4, 10, 8) + R(3, 12, 2, 2) + R(7, 12, 2, 2)
    + R(11, 12, 2, 2)
    + `<rect x="5" y="6" width="2" height="2" fill="var(--bg-well)"/>`
    + `<rect x="9" y="6" width="2" height="2" fill="var(--bg-well)"/>`),
};
