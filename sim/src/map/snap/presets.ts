/**
 * Built-in MultiGP obstacle templates. Dimensions are true clear apertures
 * from MultiGP's obstacle guide; pipe centerlines expand by one OD so the
 * compiled opening remains exact after the pipe-radius inset.
 */
import { findFaces } from './faces';
import { FABRIC_BAND } from './compile';
import { emptyStructure, PVC, type FabricFace, type Pipe, type Quat, type Structure } from './graph';
import { applyOps, type GraphOp } from './ops';
import { serializeStructure, type SnapStructureJSON } from './serialize';
import type { Vec3 } from './vec';

const FT = 0.3048;
const ALONG_X: Quat = [0, 0, -Math.SQRT1_2, Math.SQRT1_2];

export interface BuiltinSnapGroup {
  name: string;
  structure: SnapStructureJSON;
  savedAt: string;
  builtin: true;
}

export interface MgpPresetSpec {
  id: string;
  label: string;
  aperture: { width: number; height: number };
  structure: SnapStructureJSON;
}

function pipe(id: string, length: number, pos: Vec3, quat: Quat): Pipe {
  return { id, length, diameter: PVC.diameter, pose: { pos, quat } };
}

function addFrame(
  structure: Structure, prefix: string, centerX: number, bottomCenterY: number,
  openingWidth: number, openingHeight: number, pattern: FabricFace['pattern'],
): { leftBottomSocket: string; rightBottomSocket: string } {
  const d = PVC.diameter;
  const span = openingWidth + d;
  const rise = openingHeight + d;
  const leftX = centerX - span / 2;
  const rightX = centerX + span / 2;
  const topY = bottomCenterY + rise;
  const ids = { bottom: `${prefix}b`, top: `${prefix}t`, left: `${prefix}l`, right: `${prefix}r` };
  const ops: GraphOp[] = [
    { kind: 'addPipe', pipe: pipe(ids.bottom, span, [centerX, bottomCenterY, 0], ALONG_X) },
    { kind: 'addPipe', pipe: pipe(ids.top, span, [centerX, topY, 0], ALONG_X) },
    { kind: 'addPipe', pipe: pipe(ids.left, rise, [leftX, bottomCenterY + rise / 2, 0], [0, 0, 0, 1]) },
    { kind: 'addPipe', pipe: pipe(ids.right, rise, [rightX, bottomCenterY + rise / 2, 0], [0, 0, 0, 1]) },
    { kind: 'connect', socketA: `${ids.bottom}:end0`, socketB: `${ids.left}:end0` },
    { kind: 'connect', socketA: `${ids.bottom}:end1`, socketB: `${ids.right}:end0` },
    { kind: 'connect', socketA: `${ids.right}:end1`, socketB: `${ids.top}:end1` },
    { kind: 'connect', socketA: `${ids.top}:end0`, socketB: `${ids.left}:end1` },
  ];
  applyOps(structure, ops);
  const face = findFaces(structure).find((candidate) => candidate.junctionIds.every((jid) =>
    structure.junctions.get(jid)!.socketIds.some((socketId) => socketId.startsWith(prefix))));
  if (!face) throw new Error(`failed to derive preset face ${prefix}`);
  const horizontalAt = face.junctionIds.findIndex((jid, index) => {
    const a = structure.junctions.get(jid)!.position;
    const b = structure.junctions.get(face.junctionIds[(index + 1) % face.junctionIds.length])!.position;
    return Math.abs(b[0] - a[0]) > Math.abs(b[1] - a[1]);
  });
  const ordered = horizontalAt < 0
    ? face.junctionIds
    : [...face.junctionIds.slice(horizontalAt), ...face.junctionIds.slice(0, horizontalAt)];
  structure.fabricFaces.push({
    id: `${prefix}fabric`, cycleJunctionIds: ordered,
    color: pattern === 'open' ? '#56e37b' : '#e8622a', pattern, inset: d / 2,
  });
  return { leftBottomSocket: `${ids.left}:end0`, rightBottomSocket: `${ids.right}:end0` };
}

function gatePreset(id: string, label: string, widthFt: number, heightFt: number, elevationFt = 0): MgpPresetSpec {
  const structure = emptyStructure(id);
  const elevation = elevationFt * FT;
  const clearWidth = widthFt * FT;
  const clearHeight = heightFt * FT;
  // MultiGP dimensions describe the clear opening INSIDE the four 1 ft cloth
  // bands. Grow the PVC frame around those bands instead of covering part of
  // the advertised opening. Ground gates put the lower band on the ground;
  // tower elevation likewise refers to the lower edge of the clear opening.
  const fabricWidth = clearWidth + 2 * FABRIC_BAND;
  const fabricHeight = clearHeight + 2 * FABRIC_BAND;
  const bottomCenterY = elevation > 0
    ? elevation - FABRIC_BAND + PVC.diameter / 2
    : PVC.diameter / 2;
  const frame = addFrame(structure, `${id}_`, 0, bottomCenterY, fabricWidth, fabricHeight, 'gate');
  if (elevation > 0) {
    const supportLength = bottomCenterY - PVC.diameter / 2;
    const span = fabricWidth + PVC.diameter;
    for (const [side, x, socket] of [
      ['ls', -span / 2, frame.leftBottomSocket],
      ['rs', span / 2, frame.rightBottomSocket],
    ] as const) {
      const supportId = `${id}_${side}`;
      applyOps(structure, [
        { kind: 'addPipe', pipe: pipe(supportId, supportLength, [x, PVC.diameter / 2 + supportLength / 2, 0], [0, 0, 0, 1]) },
        { kind: 'connect', socketA: `${supportId}:end1`, socketB: socket },
      ]);
    }
  }
  return {
    id, label, aperture: { width: clearWidth, height: clearHeight },
    structure: serializeStructure(structure, label, true),
  };
}

function hurdlePreset(): MgpPresetSpec {
  const id = 'mgp_hurdle';
  const structure = emptyStructure(id);
  const openingWidth = 10 * FT;
  const height = 5 * FT;
  const panelWidth = 1 * FT;
  const y = PVC.diameter / 2;
  addFrame(structure, `${id}_open_`, 0, y, openingWidth, height, 'open');
  const offset = (openingWidth + panelWidth) / 2 + 2 * PVC.diameter;
  addFrame(structure, `${id}_left_`, -offset, y, panelWidth, height, 'solid');
  addFrame(structure, `${id}_right_`, offset, y, panelWidth, height, 'solid');
  return {
    id, label: 'MGP 5×10 hurdle', aperture: { width: openingWidth, height },
    structure: serializeStructure(structure, 'MGP 5×10 hurdle', true),
  };
}

export const MGP_PRESET_SPECS: readonly MgpPresetSpec[] = [
  gatePreset('mgp_gate_5x5', 'MGP 5×5 gate', 5, 5),
  gatePreset('mgp_gate_7x6', 'MGP 7×6 gate', 7, 6),
  gatePreset('mgp_tower_7x6', 'MGP 7×6 tower · 6 ft elevated', 7, 6, 6),
  hurdlePreset(),
];

export const BUILTIN_SNAP_GROUPS: readonly BuiltinSnapGroup[] = MGP_PRESET_SPECS.map((preset) => ({
  name: `★ ${preset.label}`,
  structure: preset.structure,
  savedAt: 'builtin',
  builtin: true,
}));
