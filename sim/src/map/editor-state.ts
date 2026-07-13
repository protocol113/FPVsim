import { cloneCourse, createCourseItem, type CourseAssetId, type CourseItem } from './course';

export interface TrackEditSnapshot {
  course: CourseItem[];
  selected: number[];
}

/** Viewport-independent edit history shared by the 2D and future 3D editor. */
export class TrackEditHistory {
  private undoStack: TrackEditSnapshot[] = [];
  private redoStack: TrackEditSnapshot[] = [];

  constructor(private readonly limit = 80) {}

  capture(course: CourseItem[], selected: Iterable<number>): void {
    this.undoStack.push({ course: cloneCourse(course), selected: [...selected] });
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  undo(current: TrackEditSnapshot): TrackEditSnapshot | null {
    const previous = this.undoStack.pop();
    if (!previous) return null;
    this.redoStack.push({ course: cloneCourse(current.course), selected: [...current.selected] });
    return { course: cloneCourse(previous.course), selected: [...previous.selected] };
  }

  redo(current: TrackEditSnapshot): TrackEditSnapshot | null {
    const next = this.redoStack.pop();
    if (!next) return null;
    this.undoStack.push({ course: cloneCourse(current.course), selected: [...current.selected] });
    return { course: cloneCourse(next.course), selected: [...next.selected] };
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
