/**
 * Element groups (plan turn 5): a built structure saved as a reusable,
 * NAMED template and re-placed anywhere. A placed group is an ordinary
 * structure with freshly remapped ids, so its open sockets stay live — you
 * keep snapping pipes onto a placed group exactly like hand-built ones.
 *
 * Storage mirrors track-library.ts: bounded localStorage list, every entry
 * re-validated on load, injectable storage for tests.
 */
import { emptyStructure, type Structure } from './graph';
import { BUILTIN_SNAP_GROUPS } from './presets';
import { isSnapStructureJSON, serializeStructure, type SnapStructureJSON } from './serialize';

export const SNAP_GROUP_KEY = 'fpvsim-snap-groups-v1';
export const MAX_SNAP_GROUPS = 50;
export const MAX_GROUP_NAME = 40;

export interface SnapGroup {
  name: string;
  structure: SnapStructureJSON;
  savedAt: string;
  /** Built-ins are shipped reference templates and cannot be deleted. */
  builtin?: boolean;
}

function validGroup(value: unknown): value is SnapGroup {
  if (!value || typeof value !== 'object') return false;
  const group = value as Partial<SnapGroup>;
  return typeof group.name === 'string' && group.name.length >= 1 && group.name.length <= MAX_GROUP_NAME
    && typeof group.savedAt === 'string' && group.savedAt.length <= 40
    && isSnapStructureJSON(group.structure);
}

/**
 * Template form of a structure: root reset to the origin. Structure-local
 * y = 0 is its anchor ground by construction, so a template re-grounds
 * wherever it is placed.
 */
export function normalizeGroupStructure(structure: Structure): SnapStructureJSON {
  const json = serializeStructure(structure);
  return { ...json, root: { pos: [0, 0, 0], quat: [0, 0, 0, 1] } };
}

export function loadSnapGroups(storage: Pick<Storage, 'getItem'> = localStorage): SnapGroup[] {
  try {
    const raw = JSON.parse(storage.getItem(SNAP_GROUP_KEY) ?? '[]');
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, MAX_SNAP_GROUPS).filter(validGroup)
      .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  } catch {
    return [];
  }
}

/** MultiGP presets first, followed by the user's newest saved groups. */
export function availableSnapGroups(storage: Pick<Storage, 'getItem'> = localStorage): SnapGroup[] {
  return [...BUILTIN_SNAP_GROUPS, ...loadSnapGroups(storage)];
}

export function isBuiltinSnapGroup(name: string): boolean {
  return BUILTIN_SNAP_GROUPS.some((group) => group.name === name);
}

export function storeSnapGroup(
  name: string, structure: SnapStructureJSON,
  storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage,
): SnapGroup[] {
  const cleanName = name.trim().slice(0, MAX_GROUP_NAME) || 'Unnamed group';
  const groups = loadSnapGroups(storage).filter((entry) => entry.name !== cleanName);
  groups.unshift({ name: cleanName, structure, savedAt: new Date().toISOString() });
  const bounded = groups.slice(0, MAX_SNAP_GROUPS);
  storage.setItem(SNAP_GROUP_KEY, JSON.stringify(bounded));
  return bounded;
}

export function removeSnapGroup(
  name: string, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage,
): SnapGroup[] {
  const groups = loadSnapGroups(storage).filter((entry) => entry.name !== name);
  storage.setItem(SNAP_GROUP_KEY, JSON.stringify(groups));
  return groups;
}

export interface GroupIdGen {
  structureId(): string;
  pipeId(): string;
  fabricId(): string;
}

/**
 * Instantiate a template as a brand-new structure at a world anchor point.
 * Every id (structure, pipe, junction, fabric) is remapped through the
 * caller's generators so multiple placements coexist; junction socket
 * references and fabric cycles are remapped consistently.
 */
export function instantiateGroup(
  template: SnapStructureJSON, at: { x: number; y: number; z: number }, ids: GroupIdGen,
): Structure {
  const sid = ids.structureId();
  const structure = emptyStructure(sid, { pos: [at.x, at.y, at.z], quat: [...template.root.quat] });
  const pipeMap = new Map<string, string>();
  for (const pipe of template.pipes) {
    const nid = ids.pipeId();
    pipeMap.set(pipe.id, nid);
    structure.pipes.set(nid, {
      id: nid, length: pipe.length, diameter: pipe.diameter,
      pose: { pos: [...pipe.pos], quat: [...pipe.quat] },
    });
  }
  const remapSocket = (socketId: string): string => {
    const [pipeId, ...rest] = socketId.split(':');
    return [pipeMap.get(pipeId) ?? pipeId, ...rest].join(':');
  };
  const junctionMap = new Map<string, string>();
  for (const junction of template.junctions) {
    const njid = `j_${sid}_${junctionMap.size}`;
    junctionMap.set(junction.id, njid);
    structure.junctions.set(njid, {
      id: njid, position: [...junction.pos], socketIds: junction.socketIds.map(remapSocket),
    });
  }
  structure.fabricFaces = template.fabric.map((face) => ({
    ...face,
    id: ids.fabricId(),
    cycleJunctionIds: face.cycleJunctionIds.map((id) => junctionMap.get(id) ?? id),
  }));
  structure.attachments = template.attachments.map((attachment) => ({
    ...attachment, pipeId: pipeMap.get(attachment.pipeId) ?? attachment.pipeId,
  }));
  return structure;
}
