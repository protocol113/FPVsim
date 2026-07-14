/**
 * Structure ↔ versioned JSON. Fittings and colliders are NOT serialized — they
 * re-derive on load. This payload becomes a new `"snapStructure"` element in
 * the track file (additive; old tracks omit it and load unchanged).
 */
import {
  emptyStructure, IDENTITY_QUAT, type Attachment, type FabricFace, type Pose,
  type Quat, type Structure,
} from './graph';
import type { Vec3 } from './vec';

export const SNAP_SCHEMA_VERSION = 1 as const;

export interface SnapStructureJSON {
  schemaVersion: number;
  id: string;
  root: { pos: Vec3; quat: Quat };
  pipes: { id: string; length: number; diameter: number; pos: Vec3; quat: Quat }[];
  junctions: { id: string; pos: Vec3; socketIds: string[] }[];
  fabric: FabricFace[];
  attachments: Attachment[];
  meta: { name?: string; irlBuildable?: boolean };
}

const vec3 = (v: unknown): v is Vec3 =>
  Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));
const quat = (v: unknown): v is Quat =>
  Array.isArray(v) && v.length === 4 && v.every((n) => typeof n === 'number' && Number.isFinite(n));

export function serializeStructure(s: Structure, name?: string, irlBuildable?: boolean): SnapStructureJSON {
  return {
    schemaVersion: SNAP_SCHEMA_VERSION,
    id: s.id,
    root: { pos: [...s.root.pos], quat: [...s.root.quat] },
    pipes: [...s.pipes.values()].map((p) => ({
      id: p.id, length: p.length, diameter: p.diameter,
      pos: [...p.pose.pos], quat: [...p.pose.quat],
    })),
    junctions: [...s.junctions.values()].map((j) => ({
      id: j.id, pos: [...j.position], socketIds: [...j.socketIds],
    })),
    fabric: s.fabricFaces.map((f) => ({ ...f, cycleJunctionIds: [...f.cycleJunctionIds] })),
    attachments: s.attachments.map((a) => ({ ...a })),
    meta: { name, irlBuildable },
  };
}

/** Structurally validate untrusted JSON before adopting it. */
export function isSnapStructureJSON(value: unknown): value is SnapStructureJSON {
  if (!value || typeof value !== 'object') return false;
  const j = value as Partial<SnapStructureJSON>;
  if (j.schemaVersion !== SNAP_SCHEMA_VERSION) return false;
  if (typeof j.id !== 'string') return false;
  if (!j.root || !vec3(j.root.pos) || !quat(j.root.quat)) return false;
  if (!Array.isArray(j.pipes) || j.pipes.length > 2000) return false;
  if (!j.pipes.every((p) => typeof p.id === 'string' && typeof p.length === 'number'
    && p.length > 0 && p.length <= 100 && typeof p.diameter === 'number' && p.diameter > 0
    && vec3(p.pos) && quat(p.quat))) return false;
  if (!Array.isArray(j.junctions) || !j.junctions.every((jn) =>
    typeof jn.id === 'string' && vec3(jn.pos) && Array.isArray(jn.socketIds)
    && jn.socketIds.every((s) => typeof s === 'string'))) return false;
  if (!Array.isArray(j.fabric) || !Array.isArray(j.attachments)) return false;
  return true;
}

export function deserializeStructure(json: unknown): Structure {
  if (!isSnapStructureJSON(json)) throw new Error('invalid snap structure JSON');
  const root: Pose = { pos: [...json.root.pos], quat: [...json.root.quat] as Quat };
  const s = emptyStructure(json.id, root);
  for (const p of json.pipes) {
    s.pipes.set(p.id, {
      id: p.id, length: p.length, diameter: p.diameter,
      pose: { pos: [...p.pos], quat: [...p.quat] as Quat },
    });
  }
  for (const jn of json.junctions) {
    s.junctions.set(jn.id, { id: jn.id, position: [...jn.pos], socketIds: [...jn.socketIds] });
  }
  s.fabricFaces = json.fabric.map((f) => ({ ...f, cycleJunctionIds: [...f.cycleJunctionIds] }));
  s.attachments = json.attachments.map((a) => ({ ...a }));
  return s;
}

export { IDENTITY_QUAT };
