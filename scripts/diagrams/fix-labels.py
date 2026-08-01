"""Move link tags that a line runs through, or that land on a block, out to a
free-floating `tag` block placed in nearby clear space.

The renderer centres a link's tag on the link midpoint (render.py:336), so any
vertical link has its own line drawn straight through the label. Rather than
change that shared behaviour, convert the offending labels into `tag` blocks
and hand-place them.
"""
import json, math, sys
sys.path.insert(0, '/Users/by/.claude/skills/flowchart-gif-maker/scripts')
from flowchart_gif_maker import motion
from flowchart_gif_maker.typeset import measure
from flowchart_gif_maker.palette import GlyphSource
from PIL import Image, ImageDraw

SIZE, INK_SOFT = 12, "#6b7280"
_g, _d = GlyphSource(dpi=1), ImageDraw.Draw(Image.new("RGB", (10, 10)))

def text_wh(t, size=SIZE):
    f = _g.get(size, script=False, cjk=False, bold=False)
    w, h = measure(_d, t, f, line_gap=4, dpi=1)
    return w, h

def seg_hits(box, p, q, m=4):
    """Does segment p-q come within m of the box? Sampled, which is enough at
    these lengths and avoids a full segment/rect intersection routine."""
    x0, y0, x1, y1 = box[0]-m, box[1]-m, box[0]+box[2]+m, box[1]+box[3]+m
    n = max(2, int(math.hypot(q[0]-p[0], q[1]-p[1]) / 2))
    for i in range(n+1):
        t = i/n
        x, y = p[0]+(q[0]-p[0])*t, p[1]+(q[1]-p[1])*t
        if x0 <= x <= x1 and y0 <= y <= y1:
            return True
    return False

def place(spec, by_id, mid, tangent, w, h, skip_link=None):
    blocks = [b for b in spec["blocks"] if b.get("layer") != "backdrop"]
    segs = []
    for i, l in enumerate(spec["links"]):
        pts = motion.link_route(l, by_id)
        for a, b in zip(pts, pts[1:]):
            segs.append((a, b))
    # perpendicular to the line first, then the four axes
    tx, ty = tangent
    n = math.hypot(tx, ty) or 1
    perp = (-ty/n, tx/n)
    dirs = [perp, (-perp[0], -perp[1]), (0, -1), (0, 1), (-1, 0), (1, 0),
            (-.71, -.71), (.71, -.71), (-.71, .71), (.71, .71)]
    for dist in (20, 26, 33, 42, 52, 64, 78, 94):
        for dx, dy in dirs:
            cx, cy = mid[0]+dx*dist, mid[1]+dy*dist
            box = (cx-w/2, cy-h/2, w, h)
            if any(box[0] < b["x"]+b["w"] and box[0]+w > b["x"]
                   and box[1] < b["y"]+b["h"] and box[1]+h > b["y"] for b in blocks):
                continue
            if any(seg_hits(box, a, b) for a, b in segs):
                continue
            return round(box[0], 1), round(box[1], 1)
    return None

def fix(path, indices):
    spec = json.load(open(path))
    by_id = {b["id"]: b for b in spec["blocks"]}
    added = []
    for i in indices:
        link = spec["links"][i]
        tag = link.pop("tag")
        pts = motion.link_route(link, by_id)
        mid = motion.point_at_progress(pts, 0.5, easing="linear")
        a = motion.point_at_progress(pts, 0.45, easing="linear")
        b = motion.point_at_progress(pts, 0.55, easing="linear")
        tw, th = text_wh(tag)
        w, h = tw+6, max(14, th+3)
        pos = place(spec, by_id, mid, (b[0]-a[0], b[1]-a[1]), w, h)
        if pos is None:
            print(f"  link[{i}] {tag!r}: NO CLEAR SPOT"); link["tag"] = tag; continue
        blk = {"id": f"lbl_{i}", "kind": "tag", "title": tag,
               "x": pos[0], "y": pos[1], "w": round(w, 1), "h": round(h, 1),
               "size": SIZE, "bold": False, "align": "center", "color": INK_SOFT}
        spec["blocks"].append(blk); added.append((i, tag, pos))
    json.dump(spec, open(path, "w"), indent=2)
    for i, t, p in added:
        print(f"  link[{i}] {t!r} -> tag block at {p}")
    return len(added)

if __name__ == "__main__":
    fix(sys.argv[1], [int(x) for x in sys.argv[2:]])
