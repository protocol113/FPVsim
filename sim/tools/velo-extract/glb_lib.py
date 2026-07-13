"""Shared GLB parsing helpers: hierarchy-aware, stride-aware."""
import json, struct
import numpy as np

HELPER = ("TriggerGate", "Point light", "resetPosition", "origin", "Reference",
          "Indicator", "GateIndicator3D", "FlagIndicator3D", "56FlagCollider")

def parse_glb(path):
    data = open(path, 'rb').read()
    off = 12; doc = None; blob = None
    while off < len(data):
        clen, ctype = struct.unpack('<II', data[off:off+8])
        chunk = data[off+8:off+8+clen]
        if ctype == 0x4E4F534A: doc = json.loads(chunk)
        elif ctype == 0x004E4942: blob = chunk
        off += 8 + clen
    return doc, blob

def accessor(doc, blob, idx):
    a = doc['accessors'][idx]
    bv = doc['bufferViews'][a['bufferView']]
    base = bv.get('byteOffset', 0) + a.get('byteOffset', 0)
    ncomp = {'SCALAR':1,'VEC2':2,'VEC3':3,'VEC4':4}[a['type']]
    dt = {5126:'f4',5123:'u2',5125:'u4',5121:'u1',5122:'i2',5120:'i1'}[a['componentType']]
    isz = np.dtype(dt).itemsize
    stride = bv.get('byteStride') or ncomp*isz
    if stride == ncomp*isz:
        return np.frombuffer(blob, dtype=dt, count=a['count']*ncomp, offset=base).reshape(-1, ncomp)
    out = np.empty((a['count'], ncomp), dtype=dt)
    for i in range(a['count']):
        out[i] = np.frombuffer(blob, dtype=dt, count=ncomp, offset=base+i*stride)
    return out

def node_matrix(n):
    m = np.eye(4)
    if 'matrix' in n: return np.array(n['matrix']).reshape(4,4).T
    t = n.get('translation',[0,0,0]); q = n.get('rotation',[0,0,0,1]); s = n.get('scale',[1,1,1])
    x,y,z,w = q
    R = np.array([[1-2*(y*y+z*z),2*(x*y-z*w),2*(x*z+y*w)],
                  [2*(x*y+z*w),1-2*(x*x+z*z),2*(y*z-x*w)],
                  [2*(x*z-y*w),2*(y*z+x*w),1-2*(x*x+y*y)]])
    m[:3,:3] = R @ np.diag(s); m[:3,3] = t
    return m

def walk(doc, cb):
    """cb(node, world_matrix, path_names) over the default scene."""
    scene = doc['scenes'][doc.get('scene', 0)]
    def rec(idx, parent, path):
        n = doc['nodes'][idx]
        world = parent @ node_matrix(n)
        name = n.get('name', '')
        cb(n, world, path + [name])
        for c in n.get('children', []):
            rec(c, world, path + [name])
    for root in scene['nodes']:
        rec(root, np.eye(4), [])

def main_mesh_triangles(doc, blob):
    """(verts Nx3 world, tris Mx3 indices) for non-helper mesh nodes."""
    all_v = []; all_t = []; base = 0
    def cb(n, world, path):
        nonlocal base
        if 'mesh' not in n: return
        if any(any(p.startswith(h) or p == h for h in HELPER) for p in path if p): return
        for prim in doc['meshes'][n['mesh']]['primitives']:
            if prim.get('mode', 4) != 4: continue
            pos = accessor(doc, blob, prim['attributes']['POSITION']).astype('f8')
            pts = (world[:3,:3] @ pos.T).T + world[:3,3]
            if 'indices' in prim:
                idx = accessor(doc, blob, prim['indices']).reshape(-1)
            else:
                idx = np.arange(len(pts))
            tris = idx.reshape(-1, 3) + base
            all_v.append(pts); all_t.append(tris); base += len(pts)
    walk(doc, cb)
    if not all_v: return np.zeros((0,3)), np.zeros((0,3), dtype=int)
    return np.vstack(all_v), np.vstack(all_t).astype(int)

def trigger_world(doc):
    """world (center, half_extents, rotation 3x3) of the TriggerGate node, or None."""
    found = []
    def cb(n, world, path):
        if n.get('name','').startswith('TriggerGate'):
            found.append(world.copy())
    walk(doc, cb)
    if not found: return None
    w = found[0]
    center = w[:3,3]
    # column norms = scale magnitudes
    scale = np.linalg.norm(w[:3,:3], axis=0)
    rot = w[:3,:3] / scale
    return center, scale, rot
