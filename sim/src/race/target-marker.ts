import type { CourseItem } from '../map/course';
import { itemQuaternion, type CourseQuaternion } from '../map/course-transform';

export interface RaceTargetMarkerSpec {
  id: string;
  position: [number, number, number];
  rotation: CourseQuaternion;
  center: [number, number, number];
  width: number;
  height: number;
}

/** Resolve one route id into the aperture outline rendered during flight. */
export function raceTargetMarkerSpec(
  course: readonly CourseItem[], checkpointId: string | null,
): RaceTargetMarkerSpec | null {
  if (!checkpointId) return null;
  const item = course.find((candidate) => candidate.id === checkpointId);
  if (!item || (item.type !== 'gate' && item.type !== 'arch')) return null;
  const aperture = item.aperture;
  const height = aperture?.height ?? item.colliders.reduce((max, collider) => {
    const top = collider.kind === 'box'
      ? collider.center[1] + collider.size[1] / 2
      : collider.center[1] + collider.height / 2;
    return Math.max(max, top);
  }, item.size);
  return {
    id: checkpointId,
    position: [...item.position],
    rotation: itemQuaternion(item),
    center: aperture ? [...aperture.center] : [0, height / 2, 0],
    width: Math.max(0.4, aperture?.width ?? item.size),
    height: Math.max(0.4, height),
  };
}
