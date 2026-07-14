import * as THREE from 'three';
import {
  arch, box, cloneCourse, createCourseItem, flag, gate, hurdle, pylon, wall,
  type CourseAssetId, type CourseItem,
} from './course';
import type { CourseQuaternion } from './course-transform';
import type { SnapStructureJSON } from './snap/serialize';

export interface EditorTransformUpdate {
  index: number;
  position: [number, number, number];
  rotation: CourseQuaternion;
  size: number;
}

export interface TrackEditSnapshot {
  course: CourseItem[];
  selected: number[];
  /** Snap-built structures, serialized (the graph is the undo truth too). */
  structures?: SnapStructureJSON[];
}

function cloneSnapshot(snapshot: TrackEditSnapshot): TrackEditSnapshot {
  return {
    course: cloneCourse(snapshot.course),
    selected: [...snapshot.selected],
    structures: (snapshot.structures ?? []).map((entry) => structuredClone(entry)),
  };
}

/** Viewport-independent edit history shared by the 2D and future 3D editor. */
export class TrackEditHistory {
  private undoStack: TrackEditSnapshot[] = [];
  private redoStack: TrackEditSnapshot[] = [];

  constructor(private readonly limit = 80) {}

  capture(course: CourseItem[], selected: Iterable<number>, structures?: readonly SnapStructureJSON[]): void {
    this.undoStack.push(cloneSnapshot({ course, selected: [...selected], structures: [...structures ?? []] }));
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  undo(current: TrackEditSnapshot): TrackEditSnapshot | null {
    const previous = this.undoStack.pop();
    if (!previous) return null;
    this.redoStack.push(cloneSnapshot(current));
    return cloneSnapshot(previous);
  }

  redo(current: TrackEditSnapshot): TrackEditSnapshot | null {
    const next = this.redoStack.pop();
    if (!next) return null;
    this.undoStack.push(cloneSnapshot(current));
    return cloneSnapshot(next);
  }

  clear(): void {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
  }

  get canUndo(): boolean { return this.undoStack.length > 0; }
  get canRedo(): boolean { return this.redoStack.length > 0; }
}

export function snap(value: number, increment: number): number {
  return increment > 0 ? Math.round(value / increment) * increment : value;
}

/** Shared by click placement and palette drag/drop so both author identical data. */
export function createSnappedCourseItem(
  asset: CourseAssetId, x: number, z: number, increment: number, id: string,
): CourseItem {
  const item = createCourseItem(asset, snap(x, increment), snap(z, increment));
  item.id = id;
  return item;
}

function resized(item: CourseItem, size: number): CourseItem {
  const [x, , z] = item.position;
  const yaw = item.yaw * 180 / Math.PI;
  const result = item.assetId ? createCourseItem(item.assetId, x, z, yaw, size) : (() => { switch (item.type) {
    case 'gate': return gate(x, z, yaw, size);
    case 'flag': return flag(x, z, yaw, size);
    case 'pylon': return pylon(x, z, size);
    case 'box': return box(x, z, size, yaw);
    case 'arch': return arch(x, z, yaw, size);
    case 'wall': return wall(x, z, yaw, size);
    case 'hurdle': return hurdle(x, z, yaw, size);
  } })();
  result.id = item.id;
  result.position[1] = item.position[1];
  result.rotation = item.rotation ? [...item.rotation] : undefined;
  return result;
}

/** Apply a whole gizmo gesture as one immutable, collider-complete state update. */
export function applyCourseTransformUpdates(
  course: readonly CourseItem[], updates: readonly EditorTransformUpdate[], increment: number,
): CourseItem[] {
  const nextCourse = cloneCourse(course);
  for (const update of updates) {
    const old = nextCourse[update.index];
    if (!old) continue;
    const next = resized(old, Math.max(0.1, update.size));
    next.position = update.position.map((value) => snap(value, increment)) as [number, number, number];
    next.rotation = [...update.rotation];
    next.yaw = new THREE.Euler().setFromQuaternion(new THREE.Quaternion(...update.rotation), 'YXZ').y;
    nextCourse[update.index] = next;
  }
  return nextCourse;
}

export function translatedSelection(
  course: CourseItem[],
  selected: Iterable<number>,
  dx: number,
  dz: number,
  increment: number,
): CourseItem[] {
  const next = cloneCourse(course);
  for (const index of selected) {
    const item = next[index];
    if (!item) continue;
    item.position[0] = snap(item.position[0] + dx, increment);
    item.position[2] = snap(item.position[2] + dz, increment);
  }
  return next;
}
