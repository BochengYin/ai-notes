"""Shrink a full-size render into the inline GIF the article embeds.
Mirrors the original pipeline: 0.72 geometry, every other frame, 112 colours."""
import sys
from PIL import Image
SRC, OUT, SCALE, KEEP = sys.argv[1], sys.argv[2], 0.72, 2
src = Image.open(SRC)
frames, durations, i = [], [], 0
try:
    while True:
        if i % KEEP == 0:
            f = src.convert("RGB").resize(
                (round(src.width*SCALE), round(src.height*SCALE)), Image.Resampling.LANCZOS)
            frames.append(f.quantize(colors=112, method=Image.MEDIANCUT, dither=Image.FLOYDSTEINBERG))
            durations.append(src.info.get("duration", 80) * KEEP)
        i += 1
        src.seek(i)
except EOFError:
    pass
frames[0].save(OUT, save_all=True, append_images=frames[1:], duration=durations, loop=0, optimize=True)
print(f"{OUT.split('/')[-1]}: {len(frames)} frames {frames[0].size}")
