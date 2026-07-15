# PVC Snap-Together Builder — Integration Plan

## What exists (explored)

- **Editor UI** (`map/editor.ts`): a full-screen DOM panel + `TrackEditorViewport`. Owns
  `course: CourseItem[]`, `race`, `terrain`; commits via `onApply(course, …)`. Palette
  drag/click placement, gizmos, library save/load, share links, VelociDrone import.
- **Viewport** (`map/editor-viewport.ts`): builds one `THREE.Group` per `CourseItem` from its
  colliders; `TransformControls`; raycast selection (`this.raycaster`), place/select/transform
  callbacks. Renders phantom items specially (green/red panels) — a precedent for our fabric/
  constraint editor-only visuals.
- **Undo** (`map/editor-state.ts` `TrackEditHistory`): **snapshot-based** — `capture(course,
  selected)` deep-clones the whole course; undo/redo swap snapshots.
- **Course model** (`map/course.ts`): `CourseItem { type, position, yaw, rotation?, size,
  colliders: ColliderSpec[], mesh?, meshScale?, aperture?, phantom? }`. `ColliderSpec` =
  `box{center,size}` | `cylinder{center,radius,height}` (cylinder axis = local **Y**).
- **Serialization** (`map/track-package.ts`): `TrackPackage {format,version,course,race,terrain}`,
  `parseTrackPackage`/`validCourse`, versioned (currently 7), gzip share codes.
- **Physics** (`physics/collision.ts`): builds Rapier cuboid/cylinder colliders from
  `CourseItem.colliders`; the worker rebuilds on `course-update`. Phantom items build nothing.
- **Race/lap** (`race/tracker.ts`): `RaceTracker` sweeps segment crossings against checkpoint
  apertures; `definitionFromAuthoredRace` maps `AuthoredRace.checkpointIds` → checkpoints.
- **Math** (`map/course-transform.ts`): `rotateVector`, `normalizedQuaternion`, `yawQuaternion`,
  `itemAxes`, `localToWorld`. Reuse these; no new math lib.

## Convention deviations from the spec (mandate §4)

1. **Undo is snapshot-based, not op-based.** GraphOps still model every mutation and carry
   inverses (needed for mirror duplication + testing), but editor undo integration snapshots the
   structure alongside the course through the existing `TrackEditHistory`. No parallel op stack.
2. **Colliders are `box`/`cylinder` primitives** exactly as `ColliderSpec` defines them; a pipe is
   a `cylinder` (axis Y, so pipe local axis = **+Y**, matching the spec's noted convention). No
   capsules (Rapier layer here consumes cuboid/cylinder).
3. **Structures compile to derived colliders**, fed to physics/render through the same paths
   `CourseItem` uses — the graph stays the single serialized source of truth; colliders/fittings
   re-derive and are never serialized.

## Where new code lives

All under `sim/src/map/snap/` (pure, no imports from editor/physics so it can't break them):

| Module | Responsibility | Turn |
|---|---|---|
| `graph.ts` | Types (Pipe/Socket/Junction/Structure), socket derivation, junction detection | 1 ✅ |
| `ops.ts` | `GraphOp` union, `applyOp`, inverses, `mirrorOp` | 1 ✅ |
| `fittings.ts` | `resolveFitting` — junction angle set → fitting type + orientation | 1 ✅ |
| `faces.ts` | minimal cycle basis → planar `FabricFace` detection | 1 ✅ |
| `grounding.ts` | grounded/reachable BFS → floating set | 1 ✅ |
| `colliders.ts` | `structureColliders(graph)` → `ColliderSpec[]` (pipes/fittings/fabric) | 1 ✅ |
| `serialize.ts` | graph ↔ versioned JSON, round-trip | 1 ✅ |
| `builder-controller.ts` | pointer→snap candidates→ghost→commit, hooks viewport raycaster | 2 ✅ |
| ~~`render.ts`~~ | folded into collider paths: fabric compiles to real colliders, flight draws snap items via a merged branch in `map/assets.ts` (visuals==physics) | 3 ✅ |
| ~~`constraints.ts`~~ | DirectionalGate = fabric gates are type-`gate` checkpoints (tracker is already directional); Orbit/Corridor deferred — product semantics undefined, see DECISIONS 2026-07-14 | 4 ✅ (partial) |
| `groups.ts` | ElementGroup save/place/live-sockets + library entry | 5 ✅ |

## Integration points (later turns)

- **TrackPackage** gains an optional `structures?: SnapStructureJSON[]` (additive; absent ⇒ empty,
  so all existing tracks load unchanged; `validCourse` untouched). At load, each structure compiles
  to colliders appended to the course-collider set the worker builds — structures collide in flight
  exactly like built-ins.
- **Editor**: a "Build" mode toggle beside the palette; `builder-controller` reuses
  `viewport.raycaster` and pushes a `TrackEditHistory.capture` per committed op.
- **Constraints** register with the existing `RaceTracker` as extra checkpoint predicates in the
  authored sequence slot — no parallel rules engine.

## This turn's deliverable (foundation, step 2 + algorithmic cores)

Pure modules + the spec's requested tests: fitting-resolution table, cycle/face detection,
grounding BFS, serialization round-trip, and `structureColliders` validity. Zero edits to existing
files ⇒ the editor is shippable and untouched.
