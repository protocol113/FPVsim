# VelociDrone asset manifest extraction

Regenerates `src/map/velocidrone-manifest.generated.ts` — per-prefab mesh
file, up-axis fix, race aperture, and primitive box colliders — from the
VelociDrone GLB asset library (the `_<Prefab>.glb` files in the FPV Track
Editor app's `public/Assets/PrefabHierarchyObject`).

## Pipeline

```
python3 extract_velo_manifest.py   # GLBs + settings.db -> velo-manifest.json
python3 manifest_to_ts.py          # velo-manifest.json -> ...generated.ts
```

- `glb_lib.py` — stride/hierarchy-aware GLB parser (no deps beyond numpy).
- `extract_velo_manifest.py` — for each GLB: matches the prefab id via the
  VelociDrone `settings.db` `trackprefabs` table; picks the up-axis (identity
  vs X −90°) by a base-grounding heuristic, cross-checked against
  `velo-calibration.json` (the source app's verified rotation overrides);
  measures the fly-through aperture by flood-filling the largest interior hole
  on the gate plane (skipping the ground edge for floor-open gates), else
  falls back to the prefab's trigger volume; decomposes the mesh occupancy
  grid into box colliders with the aperture carved out.
- `manifest_to_ts.py` — emits the TypeScript, keeping only **hole-measured,
  unobstructed** apertures (trigger-derived ones are dropped — the asset still
  renders as a mesh prop, it just isn't a verified timed checkpoint).

## Env overrides

- `FPVSIM_VELO_ASSETS` inside `extract_velo_manifest.py` (edit `ASSET_DIR`) if
  the library lives elsewhere.
- The VelociDrone `settings.db` path is `DB` in the same file.

## Hand-tuned overrides

`src/map/velocidrone-meshes.ts` `HAND_TUNED` entries win over anything
generated. Add a prefab there when the automated geometry needs correction
(e.g. the MultiGP square/flag gates).

## Snapshot

140 assets mapped; 39 with verified apertures. See DECISIONS.md (2026-07-13)
for the needs-review list (dropped apertures, unmatched GLBs).
