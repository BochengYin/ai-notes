import json, sys, math
sys.path.insert(0, '/Users/by/.claude/skills/flowchart-gif-maker/scripts')
from flowchart_gif_maker import motion

def audit(path):
    s = json.load(open(path))
    by_id = {b["id"]: b for b in s.get("blocks", [])}
    blocks = s.get("blocks", [])
    out = []
    for i, link in enumerate(s.get("links", [])):
        tag = link.get("tag")
        if not tag: continue
        pts = motion.link_route(link, by_id)
        mid = motion.point_at_progress(pts, 0.5, easing="linear")
        a   = motion.point_at_progress(pts, 0.47, easing="linear")
        b   = motion.point_at_progress(pts, 0.53, easing="linear")
        dx, dy = abs(b[0]-a[0]), abs(b[1]-a[1])
        steep = dy > dx                       # vertical-ish -> line runs through the label
        # tag box, per render.py:336
        tw = max(18, len(tag)*6.2); th = 13
        tx, ty = mid[0]-tw/2, mid[1]-12-th/2
        under = [bl["id"] for bl in blocks
                 if bl.get("layer") != "backdrop"
                 and tx < bl["x"]+bl["w"] and tx+tw > bl["x"]
                 and ty < bl["y"]+bl["h"] and ty+th > bl["y"]]
        if steep or under:
            out.append((i, tag, "PIERCED" if steep else "", "UNDER:"+",".join(under) if under else "",
                        round(mid[0]), round(mid[1])))
    return out

for p in sys.argv[1:]:
    res = audit(p)
    name = p.split('/')[-1]
    if res:
        print(f"\n{name}")
        for r in res: print(f"   link[{r[0]}] {r[1]!r:24} {r[2]:8} {r[3]:20} mid=({r[4]},{r[5]})")
    else:
        print(f"\n{name}  clean")
