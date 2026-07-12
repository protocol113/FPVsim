/** Shared deterministic tall-grass patches in three.js world coordinates. */
export interface TallGrassPatch { x: number; z: number; radius: number; height: number }

export const TALL_GRASS_PATCHES: readonly TallGrassPatch[] = [
  { x: 12, z: -42, radius: 5.0, height: 0.32 },
  { x: 44, z: -68, radius: 6.5, height: 0.38 },
  { x: 64, z: -16, radius: 5.5, height: 0.35 },
  { x: -22, z: 18, radius: 6.0, height: 0.30 },
  { x: 142, z: -18, radius: 7.5, height: 0.42 },
  { x: 184, z: 4, radius: 8.0, height: 0.40 },
];

export function tallGrassHeightAtThree(x: number, z: number): number {
  let height = 0;
  for (const p of TALL_GRASS_PATCHES) {
    const edge = Math.min(Math.max((p.radius - Math.hypot(x - p.x, z - p.z)) / (p.radius * 0.45), 0), 1);
    const blend = edge * edge * (3 - 2 * edge);
    height = Math.max(height, p.height * blend);
  }
  return height;
}

/** Nested GLSL max expression generated from the same patches as physics. */
export function tallGrassGlsl(worldCenter: string): string {
  const terms = TALL_GRASS_PATCHES.map((p) =>
    `(${p.height.toFixed(3)} * (1.0 - smoothstep(${(p.radius * 0.55).toFixed(3)}, ${p.radius.toFixed(3)}, distance(${worldCenter}, vec2(${p.x.toFixed(3)}, ${p.z.toFixed(3)})))))`,
  );
  return terms.reduce((a, b) => `max(${a}, ${b})`, '0.0');
}
