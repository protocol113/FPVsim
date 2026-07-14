"""velo-manifest.json -> sim/src/map/velocidrone-manifest.generated.ts"""
import json, sys

SRC = "/private/tmp/claude-501/-Volumes-BERNIES-DRIVE-Apps-FPVsim/45e99118-9137-4f12-8d6f-82da73e21035/scratchpad/velo-manifest.json"
DST = "/Volumes/BERNIES DRIVE/Apps/FPVsim/.claude/worktrees/velocidrone-import/sim/src/map/velocidrone-manifest.generated.ts"
# GLB files whose name differs from the prefab name they serve
ALIASES = {"race-flag": "Race Flag"}

d = json.load(open(SRC))
manifest, report = d["manifest"], d["report"]

def fmt_collider(c):
    ctr = ", ".join(str(round(x, 3)) for x in c["center"])
    sz = ", ".join(str(round(max(0.04, x), 3)) for x in c["size"])
    return f"{{ kind: 'box', center: [{ctr}], size: [{sz}] }}"

lines = []
skipped = []
needs_review = []
emitted = {}
# real-prefab entries first so aliases never clobber a genuine match
order = sorted(manifest, key=lambda n: (manifest[n]["prefabId"] is None, n))
for name in order:
    e = manifest[name]
    prefab_name = ALIASES.get(name, name)
    if e["prefabId"] is None and name not in ALIASES:
        skipped.append(name); continue
    if prefab_name in emitted:
        skipped.append(f"{name} (dup of {emitted[prefab_name]})"); continue
    emitted[prefab_name] = name
    colliders = e["colliders"]
    if not colliders: skipped.append(name + " (no colliders)"); continue
    bbox = e["bbox"]
    principal = max(bbox["max"][i] - bbox["min"][i] for i in range(3))
    if principal < 0.15:
        skipped.append(name + f" (implausible size {principal:.3f}m)"); continue
    # Trust an aperture only when it was measured from an actual mesh hole AND
    # its inner 80% is clear of every collider. Trigger-derived apertures and
    # obstructed ones are dropped (asset still renders as a mesh prop; if used
    # as a checkpoint the importer falls back to a name-based primitive gate).
    ap = e.get("aperture")
    if ap:
        drop = None
        if ap.get("source") != "hole":
            drop = f"{ap.get('source','?')}-derived"
        elif ap["width"] < 0.4 or ap["height"] < 0.4:
            drop = f"narrow {ap['width']}x{ap['height']}"
        else:
            hw, hh = ap["width"]*0.8/2, ap["height"]*0.8/2
            for c in colliders:
                ox = c["size"][0]/2 + hw - abs(c["center"][0]-ap["center"][0])
                oy = c["size"][1]/2 + hh - abs(c["center"][1]-ap["center"][1])
                if ox > 0.1 and oy > 0.1:
                    drop = f"obstructed by {ox:.2f}x{oy:.2f}m"; break
        if drop:
            needs_review.append(f"{name} (aperture dropped: {drop})")
            e = {**e, "aperture": None}
    if len(colliders) > 32: colliders = colliders[:32]
    bbox = e["bbox"]
    size = round(max(bbox["max"][i] - bbox["min"][i] for i in range(3)), 3)
    parts = [f"file: '{name}.glb'", f"sizeM: {size}"]
    if e.get("upFix") == "x-90":
        parts.append("rotateX: -Math.PI / 2")
    ap = e.get("aperture")
    if ap and ap.get("width"):
        ctr = ", ".join(str(round(x, 3)) for x in ap["center"])
        parts.append(f"aperture: {{ width: {ap['width']}, height: {ap['height']}, center: [{ctr}] }}")
    parts.append("colliders: [\n    " + ",\n    ".join(fmt_collider(c) for c in colliders) + ",\n  ]")
    lines.append(f"  '{prefab_name}': {{ {', '.join(parts[:-1])},\n  {parts[-1]} }},")

out = f"""/**
 * GENERATED — do not edit by hand. Produced by extract_velo_manifest.py +
 * manifest_to_ts.py from the VelociDrone GLB asset library: per prefab, the
 * asset file, principal dimension, race aperture (hole-measured from mesh
 * vertices, or VelociDrone's own trigger volume x1.6), and primitive box
 * colliders from occupancy-grid decomposition with the aperture carved out.
 * Hand-tuned overrides live in velocidrone-meshes.ts and win on merge.
 * Snapshot 2026-07-13: {len(lines)} assets.
 */
import type {{ VelocidroneMeshSpec }} from './velocidrone-meshes';

export const GENERATED_VELO_MANIFEST: Record<string, VelocidroneMeshSpec> = {{
{chr(10).join(lines)}
}};
"""
open(DST, "w").write(out)
print(f"wrote {len(lines)} entries")
print("skipped:", skipped)
print("aperture needs-review:", needs_review)
