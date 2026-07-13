"""Extract placement manifest entries for every VelociDrone GLB asset. v2

- Hole detection seeds the exterior flood from every edge EXCEPT the ground
  row, so floor-open racing gates keep their opening.
- Gate colliders decompose as bands around the aperture (left/right/top/
  bottom), then leftovers via maximal rectangles; the aperture region is
  carved out of occupancy first so no gate can be blocked (membrane meshes).
- Membrane/3D gates without a detectable hole fall back to trigger x k,
  k calibrated from gates where both hole and trigger are known.
- 3D props: voxel occupancy, per-slab maximal rectangles merged vertically.
"""
import json, os, sqlite3, sys, traceback
import numpy as np
from collections import deque
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glb_lib import parse_glb, main_mesh_triangles, trigger_world

ASSET_DIR = "/Volumes/BERNIES DRIVE/Dev/FPV Track Editor/fpv-track-editor-app/public/Assets/PrefabHierarchyObject"
DB = "/Users/justin/Library/Application Support/com.velocidrone.velocidrone/settings.db"
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "velo-manifest.json")
HOLE_CELL = 0.06
COLL_CELL = 0.10
MAX_COLLIDERS = 20

def sample_triangles(verts, tris, spacing):
    a, b, c = verts[tris[:,0]], verts[tris[:,1]], verts[tris[:,2]]
    out = [a, b, c, (a+b)/2, (b+c)/2, (a+c)/2, (a+b+c)/3]
    area = 0.5*np.linalg.norm(np.cross(b-a, c-a), axis=1)
    for i in np.where(area > spacing*spacing)[0]:
        n = min(14, int(np.sqrt(area[i])/spacing) + 2)
        for u in np.linspace(0, 1, n):
            row = max(1, int(n*(1-u)))
            for v in np.linspace(0, 1-u, row):
                out.append((a[i]*(1-u-v) + b[i]*u + c[i]*v)[None, :])
    return np.vstack(out)

def occupancy(pts, ax_u, ax_v, lo, hi, cell):
    nu = max(2, int(np.ceil((hi[ax_u]-lo[ax_u])/cell)))
    nv = max(2, int(np.ceil((hi[ax_v]-lo[ax_v])/cell)))
    g = np.zeros((nu, nv), dtype=bool)
    iu = np.clip(((pts[:, ax_u]-lo[ax_u])/cell).astype(int), 0, nu-1)
    iv = np.clip(((pts[:, ax_v]-lo[ax_v])/cell).astype(int), 0, nv-1)
    g[iu, iv] = True
    return g

def close_grid(grid, it=1):
    """Binary close: seals gaps up to ~2*it cells so scallop gaps don't leak holes."""
    g = grid.copy()
    for _ in range(it):  # dilate
        g = g | np.roll(g,1,0) | np.roll(g,-1,0) | np.roll(g,1,1) | np.roll(g,-1,1)
    for _ in range(it):  # erode
        g = g & np.roll(g,1,0) & np.roll(g,-1,0) & np.roll(g,1,1) & np.roll(g,-1,1)
    return g | grid

def flood_exterior(grid, skip_low_v):
    nu, nv = grid.shape
    ext = np.zeros_like(grid); dq = deque()
    def seed(u, v):
        if not grid[u, v] and not ext[u, v]: ext[u, v] = True; dq.append((u, v))
    for u in range(nu):
        seed(u, nv-1)
        if not skip_low_v: seed(u, 0)
    for v in range(nv):
        seed(0, v); seed(nu-1, v)
    while dq:
        u, v = dq.popleft()
        for du, dv in ((1,0),(-1,0),(0,1),(0,-1)):
            x, y = u+du, v+dv
            if 0 <= x < nu and 0 <= y < nv and not grid[x,y] and not ext[x,y]:
                ext[x,y] = True; dq.append((x,y))
    return ext

def largest_hole(grid, skip_low_v):
    ext = flood_exterior(grid, skip_low_v)
    nu, nv = grid.shape
    seen = np.zeros_like(grid); best, best_area = None, 0
    for u in range(nu):
        for v in range(nv):
            if grid[u,v] or ext[u,v] or seen[u,v]: continue
            dq = deque([(u,v)]); seen[u,v] = True; cells = []
            while dq:
                x, y = dq.popleft(); cells.append((x,y))
                for dx, dy in ((1,0),(-1,0),(0,1),(0,-1)):
                    p, q = x+dx, y+dy
                    if 0 <= p < nu and 0 <= q < nv and not grid[p,q] and not ext[p,q] and not seen[p,q]:
                        seen[p,q] = True; dq.append((p,q))
            if len(cells) > best_area:
                best_area = len(cells); best_cells = cells
                best = cells
    if best is None: return None, 0
    # max inscribed rectangle inside the hole region = true flyable rect
    mask = np.zeros_like(grid)
    for (x, y) in best: mask[x, y] = True
    rect, _ = max_rectangle(mask)
    return rect, best_area

def max_rectangle(grid):
    """Largest all-True rectangle -> (u0,v0,u1,v1) or None. Histogram method."""
    nu, nv = grid.shape
    heights = np.zeros(nv, dtype=int)
    best = None; best_area = 0
    for u in range(nu):
        heights = np.where(grid[u], heights+1, 0)
        stack = []
        for v in range(nv+1):
            h = heights[v] if v < nv else 0
            start = v
            while stack and stack[-1][1] > h:
                s, sh = stack.pop()
                area = sh*(v-s)
                if area > best_area:
                    best_area = area; best = (u-sh+1, s, u+1, v)
                start = s
            if not stack or h > (stack[-1][1] if stack else -1):
                stack.append((start, h))
    return best, best_area

def components(grid):
    seen = np.zeros_like(grid); out = []
    nu, nv = grid.shape
    for u in range(nu):
        for v in range(nv):
            if not grid[u,v] or seen[u,v]: continue
            dq = deque([(u,v)]); seen[u,v] = True; cells = [(u,v)]
            while dq:
                x, y = dq.popleft()
                for dx, dy in ((1,0),(-1,0),(0,1),(0,-1)):
                    p, q = x+dx, y+dy
                    if 0 <= p < nu and 0 <= q < nv and grid[p,q] and not seen[p,q]:
                        seen[p,q] = True; dq.append((p,q)); cells.append((p,q))
            out.append(cells)
    return out

def rect_cover(grid, cap, min_area=2):
    """Cover True cells with <=cap maximal rects + per-component leftovers."""
    g = grid.copy(); rects = []
    while g.any() and len(rects) < cap:
        r, area = max_rectangle(g)
        if r is None or area < min_area: break
        u0, v0, u1, v1 = r
        rects.append(r); g[u0:u1, v0:v1] = False
    if g.any():
        comps = sorted(components(g), key=len, reverse=True)
        for cells in comps[:max(0, cap+3-len(rects))]:
            us = [c[0] for c in cells]; vs = [c[1] for c in cells]
            rects.append((min(us), min(vs), max(us)+1, max(vs)+1))
    return rects

def plane_box(rect, ax_u, ax_v, thin_ax, lo, cell, mid_thin, depth):
    u0, v0, u1, v1 = rect
    center = [0.0, 0.0, 0.0]; size = [0.0, 0.0, 0.0]
    center[ax_u] = float(lo[ax_u] + (u0+u1)/2*cell); size[ax_u] = max(0.04, (u1-u0)*cell)
    center[ax_v] = float(lo[ax_v] + (v0+v1)/2*cell); size[ax_v] = max(0.04, (v1-v0)*cell)
    center[thin_ax] = mid_thin; size[thin_ax] = depth
    return {"kind": "box", "center": [round(x,3) for x in center], "size": [round(x,3) for x in size]}

RX_NEG90 = np.array([[1,0,0],[0,0,1],[0,-1,0]], dtype=float)  # x-axis -90deg

def up_fix(verts, calibrated):
    """Choose identity vs Rx(-90): correct orientation grounds the base near
    y=0 and puts height on Y. His app's verified calibration wins outright."""
    if calibrated == 'x-90': return RX_NEG90, 'x-90'
    if calibrated == 'none': return np.eye(3), 'none'
    def score(R):
        v = (R @ verts.T).T
        lo, hi = v.min(0), v.max(0)
        ground = abs(float(lo[1]))            # base should touch y=0
        below = max(0.0, -float(lo[1]))      # buried is worse than floating
        return ground + 3*below
    s_id, s_rx = score(np.eye(3)), score(RX_NEG90)
    return (RX_NEG90, 'x-90') if s_rx + 0.15 < s_id else (np.eye(3), 'none')

def extract(path, gate_flag, calibrated=None):
    doc, blob = parse_glb(path)
    verts, tris = main_mesh_triangles(doc, blob)
    if len(tris) == 0: return None, "no main mesh"
    if len(tris) > 300_000: tris = tris[::max(1, len(tris)//300_000)]
    R, fix = up_fix(verts, calibrated)
    verts = (R @ verts.T).T
    lo, hi = verts.min(0), verts.max(0); size = hi - lo
    trig = trigger_world(doc)
    if trig is not None and fix != 'none':
        c, sc, rot = trig
        trig = (R @ c, np.abs(R @ sc), R @ rot)
    entry = {"bbox": {"min": lo.round(4).tolist(), "max": hi.round(4).tolist()},
             "verts": int(len(verts)), "upFix": fix}
    if trig is not None:
        c, s, _ = trig
        entry["trigger"] = {"center": c.round(4).tolist(), "scale": s.round(4).tolist()}
    note = ""
    thin_ax = int(np.argmin(size))
    colliders = []
    thin_path = False
    if size[thin_ax] <= 0.7 and size[(thin_ax+1)%3] > 0.3 and size[(thin_ax+2)%3] > 0.3:
        thin_path = True
        ax_u, ax_v = [a for a in (0,1,2) if a != thin_ax]
        pts = sample_triangles(verts, tris, HOLE_CELL)
        fine = occupancy(pts, ax_u, ax_v, lo, hi, HOLE_CELL)
        ground_open = ax_v == 1 or ax_u == 1  # vertical axis in plane
        v_is_y = ax_v == 1
        aperture_rect_c = None  # in COLL_CELL units
        if gate_flag:
            skip_low = v_is_y and lo[1] < 0.3
            hole, area = largest_hole(fine, skip_low_v=skip_low)
            if not (hole and area*HOLE_CELL*HOLE_CELL > 0.2):
                hole, area = largest_hole(close_grid(fine, 2), skip_low_v=skip_low)
                if hole:  # compensate the 2-cell dilation that shrank the hole
                    hole = (max(0, hole[0]-1), max(0, hole[1]-1),
                            min(fine.shape[0], hole[2]+1), min(fine.shape[1], hole[3]+1))
            if hole:
                u0, v0, u1, v1 = hole
                w = (u1-u0)*HOLE_CELL; h = (v1-v0)*HOLE_CELL
            if hole and area*HOLE_CELL*HOLE_CELL > 0.2 and w >= 0.5 and h >= 0.5:
                u0, v0, u1, v1 = hole
                cu = float(lo[ax_u] + (u0+u1)/2*HOLE_CELL)
                cv = float(lo[ax_v] + (v0+v1)/2*HOLE_CELL)
                center = [0.0,0.0,0.0]
                center[ax_u] = round(cu,3); center[ax_v] = round(cv,3)
                center[thin_ax] = round(float((lo[thin_ax]+hi[thin_ax])/2),3)
                # the trigger's centre is VelociDrone's actual scoring point
                if trig is not None and abs(float(trig[0][ax_u])-cu) < w/2 and abs(float(trig[0][ax_v])-cv) < h/2:
                    center[ax_u] = round(float(trig[0][ax_u]),3); center[ax_v] = round(float(trig[0][ax_v]),3)
                    cu, cv = float(trig[0][ax_u]), float(trig[0][ax_v])
                wu = w if ax_u != 1 else h
                entry["aperture"] = {"width": round(w if ax_u == 0 or ax_u == 2 else h,3),
                                     "height": round(h if ax_v == 1 else w,3),
                                     "center": center, "source": "hole"}
                aperture_world = (cu-w/2, cv-h/2, cu+w/2, cv+h/2)
            elif trig is not None:
                c, s, _ = trig
                k = 1.6
                w = float(s[0])*k; h = float(s[1])*k
                entry["aperture"] = {"width": round(w,3), "height": round(h,3),
                                     "center": [round(float(x),3) for x in c], "source": "trigger"}
                cu = float(c[ax_u]); cv = float(c[ax_v])
                aperture_world = (cu-w/2, cv-h/2, cu+w/2, cv+h/2)
                note = "aperture from trigger heuristic"
            else:
                aperture_world = None
                note = "gate but no hole and no trigger"
        else:
            aperture_world = None
        coarse = occupancy(pts, ax_u, ax_v, lo, hi, COLL_CELL)
        carve_ok = True
        if aperture_world is not None:
            # carve the aperture so colliders can never block the crossing
            au0 = max(0, int((aperture_world[0]-lo[ax_u])/COLL_CELL))
            av0 = max(0, int((aperture_world[1]-lo[ax_v])/COLL_CELL))
            au1 = min(coarse.shape[0], int(np.ceil((aperture_world[2]-lo[ax_u])/COLL_CELL)))
            av1 = min(coarse.shape[1], int(np.ceil((aperture_world[3]-lo[ax_v])/COLL_CELL)))
            total = int(coarse.sum())
            inside = int(coarse[au0:au1, av0:av1].sum())
            if total and inside/total > 0.6:
                # flag/pylon-style: the crossing zone contains the structure
                # itself; keep the body solid (VD triggers include the pole).
                carve_ok = False
                entry.setdefault("aperture", {})["overlapsBody"] = True
                note = (note + "; " if note else "") + "aperture overlaps body; not carved"
            else:
                coarse[au0:au1, av0:av1] = False
        depth = max(0.04, float(size[thin_ax]))
        mid_thin = float((lo[thin_ax]+hi[thin_ax])/2)
        for r in rect_cover(coarse, MAX_COLLIDERS-1):
            colliders.append(plane_box(r, ax_u, ax_v, thin_ax, lo, COLL_CELL, mid_thin, depth))
    else:
        pts = sample_triangles(verts, tris, max(0.1, float(size.max())/40))
        cell3 = max(0.12, float(size.max())/20)
        n = np.maximum(2, np.ceil(size/cell3).astype(int))
        vox = np.zeros(tuple(int(x) for x in n), dtype=bool)
        idx = np.clip(((pts-lo)/cell3).astype(int), 0, n-1)
        vox[idx[:,0], idx[:,1], idx[:,2]] = True
        if gate_flag and trig is not None:
            c, s, _ = trig
            w = float(s[0])*1.6; h = float(s[1])*1.6
            entry["aperture"] = {"width": round(w,3), "height": round(h,3),
                                 "center": [round(float(x),3) for x in c], "source": "trigger"}
            note = "3d gate: aperture from trigger heuristic"
            au = np.clip([int((c[0]-w/2-lo[0])/cell3), int(np.ceil((c[0]+w/2-lo[0])/cell3))], 0, int(n[0]))
            av = np.clip([int((c[1]-h/2-lo[1])/cell3), int(np.ceil((c[1]+h/2-lo[1])/cell3))], 0, int(n[1]))
            az = np.clip([int((c[2]-0.6-lo[2])/cell3), int(np.ceil((c[2]+0.6-lo[2])/cell3))], 0, int(n[2]))
            total3 = int(vox.sum()); inside3 = int(vox[au[0]:au[1], av[0]:av[1], az[0]:az[1]].sum())
            if total3 and inside3/total3 > 0.6:
                entry["aperture"]["overlapsBody"] = True
                note = (note + "; " if note else "") + "aperture overlaps body; not carved"
            else:
                vox[au[0]:au[1], av[0]:av[1], az[0]:az[1]] = False
        # per-y-slab rectangles, merged across consecutive identical slabs
        runs = {}
        for yi in range(int(n[1])):
            grid = vox[:, yi, :]
            if not grid.any(): continue
            for r in rect_cover(grid, 6, min_area=1):
                key = r
                prev = runs.get((key, yi-1))
                if prev is not None:
                    runs[(key, yi)] = prev; runs.pop((key, yi-1))
                    prev[1] = yi
                else:
                    runs[(key, yi)] = [yi, yi]
        for (r, _), (y0, y1) in list(runs.items()):
            u0, v0, u1, v1 = r
            colliders.append({"kind": "box",
                "center": [round(float(lo[0]+(u0+u1)/2*cell3),3),
                           round(float(lo[1]+(y0+y1+1)/2*cell3),3),
                           round(float(lo[2]+(v0+v1)/2*cell3),3)],
                "size": [round(max(0.05,(u1-u0)*cell3),3), round(max(0.05,(y1-y0+1)*cell3),3),
                         round(max(0.05,(v1-v0)*cell3),3)]})
        colliders.sort(key=lambda cd: -(cd["size"][0]*cd["size"][1]*cd["size"][2]))
        if len(colliders) > MAX_COLLIDERS:
            rest = colliders[MAX_COLLIDERS-1:]
            mins = np.array([[c["center"][i]-c["size"][i]/2 for i in range(3)] for c in rest])
            maxs = np.array([[c["center"][i]+c["size"][i]/2 for i in range(3)] for c in rest])
            blo, bhi = mins.min(0), maxs.max(0)
            colliders = colliders[:MAX_COLLIDERS-1] + [{"kind":"box",
                "center":[round(float(x),3) for x in (blo+bhi)/2],
                "size":[round(float(x),3) for x in np.maximum(0.05, bhi-blo)]}]
            note = (note + "; " if note else "") + "collider overflow merged"
    ap = entry.get("aperture")
    # plane-based subtraction is only valid for thin gates; the 3D path
    # already carves a bounded z-slab in voxel space.
    if thin_path and ap is not None and ap.get("width") and not ap.get("overlapsBody"):
        colliders = subtract_aperture(colliders, ap)
    entry["colliders"] = colliders[:MAX_COLLIDERS + 8]
    return entry, note

def subtract_aperture(colliders, ap):
    """Split boxes so nothing intersects the aperture's inner 92% rectangle
    (x/y in item space; apertures live in the item's upright plane)."""
    ax, ay, _ = ap["center"]
    hw = ap["width"]*0.92/2; hh = ap["height"]*0.92/2
    out = []
    for c in colliders:
        cx, cy, cz = c["center"]; sx, sy, sz = c["size"]
        x0, x1 = cx-sx/2, cx+sx/2
        y0, y1 = cy-sy/2, cy+sy/2
        ox0, ox1 = max(x0, ax-hw), min(x1, ax+hw)
        oy0, oy1 = max(y0, ay-hh), min(y1, ay+hh)
        if ox1-ox0 <= 0.01 or oy1-oy0 <= 0.01:
            out.append(c); continue
        # keep the four non-overlapping bands of the box
        def band(bx0, bx1, by0, by1):
            if bx1-bx0 > 0.02 and by1-by0 > 0.02:
                out.append({"kind": "box",
                    "center": [round((bx0+bx1)/2,3), round((by0+by1)/2,3), cz],
                    "size": [round(bx1-bx0,3), round(by1-by0,3), sz]})
        band(x0, ox0, y0, y1)      # left of aperture
        band(ox1, x1, y0, y1)      # right
        band(ox0, ox1, y0, oy0)    # below (within x-overlap)
        band(ox0, ox1, oy1, y1)    # above
    return out

def main():
    db = sqlite3.connect(DB)
    prefabs = {name: (pid, typ, str(g).lower() in ("1","true"))
               for pid, name, typ, g in db.execute("SELECT id, name, type, gate FROM trackprefabs")}
    calpath = os.path.join(os.path.dirname(os.path.abspath(__file__)), "velo-calibration.json")
    calibration = json.load(open(calpath)) if os.path.exists(calpath) else {}
    files = sorted(f for f in os.listdir(ASSET_DIR) if f.endswith(".glb"))
    manifest = {}; report = {"unmatched": [], "errors": [], "notes": []}
    for i, f in enumerate(files):
        name = f[1:-4]
        match = prefabs.get(name)
        if not match: report["unmatched"].append(name)
        pid, typ, gate_flag = match if match else (None, None, False)
        cal = calibration.get(f)
        calibrated = None
        if cal and cal.get("good"):
            calibrated = 'x-90' if any(abs(abs(x)-1.5708) < 0.01 for x in cal.get("rotation", [])) else 'none'
        try:
            entry, note = extract(os.path.join(ASSET_DIR, f), gate_flag, calibrated)
            if entry is None:
                report["errors"].append({"name": name, "error": note}); continue
            entry.update({"file": f, "prefabId": pid, "type": typ, "gate": gate_flag})
            manifest[name] = entry
            if note: report["notes"].append({"name": name, "note": note})
        except Exception as e:
            report["errors"].append({"name": name, "error": f"{e}\n{traceback.format_exc(limit=2)}"})
        print(f"[{i+1}/{len(files)}] {name}", flush=True)
    json.dump({"manifest": manifest, "report": report}, open(OUT, "w"), indent=1)
    print("unmatched:", report["unmatched"])
    print("errors:", len(report["errors"]), "entries:", len(manifest))

if __name__ == "__main__":
    main()
