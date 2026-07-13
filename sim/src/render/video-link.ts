import type { BoxSpec, CourseItem, CylinderSpec } from '../map/course';
import { conformCourseToTerrain, TerrainField, type TerrainSettings } from '../map/terrain';

export interface VideoLinkSettings {
  enabled: boolean;
  powerMw: 25 | 100 | 400 | 1000;
  rangeScale: number;
  interference: number;
}

export const DEFAULT_VIDEO_LINK: VideoLinkSettings = {
  enabled: false, powerMw: 25, rangeScale: 1, interference: 0,
};

export interface VideoLinkState {
  quality: number;
  distanceM: number;
  obstacleHits: number;
  terrainBlocked: boolean;
}

export function sanitizeVideoLinkSettings(value: unknown): VideoLinkSettings {
  const raw = value && typeof value === 'object' ? value as Partial<VideoLinkSettings> : {};
  const powers = [25, 100, 400, 1000] as const;
  const power = powers.includes(raw.powerMw as typeof powers[number]) ? raw.powerMw as typeof powers[number] : 25;
  const finite = (input: unknown, fallback: number): number =>
    typeof input === 'number' && Number.isFinite(input) ? input : fallback;
  return {
    enabled: raw.enabled === true,
    powerMw: power,
    rangeScale: Math.max(0.25, Math.min(2, finite(raw.rangeScale, 1))),
    interference: Math.max(0, Math.min(1, finite(raw.interference, 0))),
  };
}

const smoothstep = (a: number, b: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

function localPoint(item: CourseItem, point: ArrayLike<number>): [number, number, number] {
  const x = point[0] - item.position[0], z = point[2] - item.position[2];
  const c = Math.cos(item.yaw), s = Math.sin(item.yaw);
  return [c * x - s * z, point[1] - item.position[1], s * x + c * z];
}

function segmentBox(a: ArrayLike<number>, b: ArrayLike<number>, collider: BoxSpec): boolean {
  let near = 0, far = 1;
  for (let axis = 0; axis < 3; axis++) {
    const d = b[axis] - a[axis];
    const min = collider.center[axis] - collider.size[axis] / 2;
    const max = collider.center[axis] + collider.size[axis] / 2;
    if (Math.abs(d) < 1e-9) { if (a[axis] < min || a[axis] > max) return false; continue; }
    const t0 = (min - a[axis]) / d, t1 = (max - a[axis]) / d;
    near = Math.max(near, Math.min(t0, t1));
    far = Math.min(far, Math.max(t0, t1));
    if (near > far) return false;
  }
  return far > 0.001 && near < 0.999;
}

function segmentCylinder(a: ArrayLike<number>, b: ArrayLike<number>, collider: CylinderSpec): boolean {
  const dx = b[0] - a[0], dz = b[2] - a[2];
  const ox = a[0] - collider.center[0], oz = a[2] - collider.center[2];
  const aa = dx * dx + dz * dz;
  if (aa < 1e-12) return false;
  const bb = 2 * (ox * dx + oz * dz);
  const cc = ox * ox + oz * oz - collider.radius * collider.radius;
  const discriminant = bb * bb - 4 * aa * cc;
  if (discriminant < 0) return false;
  const root = Math.sqrt(discriminant);
  for (const t of [(-bb - root) / (2 * aa), (-bb + root) / (2 * aa)]) {
    if (t > 0.001 && t < 0.999) {
      const y = a[1] + (b[1] - a[1]) * t;
      if (Math.abs(y - collider.center[1]) <= collider.height / 2) return true;
    }
  }
  return false;
}

export class VideoLinkModel {
  private sourceCourse: CourseItem[];
  private course: CourseItem[];
  private terrain: TerrainField;
  private settings: VideoLinkSettings;
  private receiver: [number, number, number] = [0, 1.7, 0];

  constructor(course: readonly CourseItem[], terrain: TerrainSettings, settings: VideoLinkSettings) {
    this.sourceCourse = [...course];
    this.terrain = new TerrainField(terrain);
    this.course = conformCourseToTerrain(this.sourceCourse, this.terrain);
    this.settings = sanitizeVideoLinkSettings(settings);
    this.updateReceiver();
  }

  setCourse(course: readonly CourseItem[]): void {
    this.sourceCourse = [...course];
    this.course = conformCourseToTerrain(this.sourceCourse, this.terrain);
    this.updateReceiver();
  }
  setTerrain(settings: TerrainSettings): void {
    this.terrain = new TerrainField(settings);
    this.course = conformCourseToTerrain(this.sourceCourse, this.terrain);
    this.updateReceiver();
  }
  setSettings(settings: VideoLinkSettings): void { this.settings = sanitizeVideoLinkSettings(settings); }

  evaluate(cameraWorld: ArrayLike<number>): VideoLinkState {
    const settings = this.settings;
    const dx = cameraWorld[0] - this.receiver[0];
    const dy = cameraWorld[1] - this.receiver[1];
    const dz = cameraWorld[2] - this.receiver[2];
    const distanceM = Math.hypot(dx, dy, dz);
    if (!settings.enabled) return { quality: 1, distanceM, obstacleHits: 0, terrainBlocked: false };

    let terrainBlocked = false;
    for (let i = 1; i < 32; i++) {
      const t = i / 32;
      const x = this.receiver[0] + dx * t, y = this.receiver[1] + dy * t, z = this.receiver[2] + dz * t;
      // Terrain blocks only when it rises above the direct ray. A negative
      // clearance margin falsely classifies a low VTX antenna at the segment
      // endpoint as buried while sitting normally above flat ground.
      if (this.terrain.heightAtWorld(x, z) > y + 0.02) { terrainBlocked = true; break; }
    }

    let obstacleHits = 0;
    for (const item of this.course) {
      const a = localPoint(item, this.receiver), b = localPoint(item, cameraWorld);
      for (const collider of item.colliders) {
        if (collider.kind === 'box' ? segmentBox(a, b, collider) : segmentCylinder(a, b, collider)) obstacleHits++;
      }
    }

    const powerRange = Math.sqrt(settings.powerMw / 25) * settings.rangeScale;
    const distanceLoss = smoothstep(140 * powerRange, 650 * powerRange, distanceM);
    const obstructionLoss = terrainBlocked ? 0.72 : 1 - Math.exp(-obstacleHits * 0.18);
    const interferenceLoss = settings.interference * 0.5;
    const quality = Math.max(0, Math.min(1, 1 - distanceLoss - obstructionLoss - interferenceLoss));
    return { quality, distanceM, obstacleHits, terrainBlocked };
  }

  receiverPosition(): readonly [number, number, number] { return this.receiver; }

  private updateReceiver(): void {
    const start = this.course.find((item) => item.type === 'arch');
    const x = start?.position[0] ?? 0, z = start?.position[2] ?? 0;
    this.receiver = [x, this.terrain.heightAtWorld(x, z) + 1.7, z];
  }
}
