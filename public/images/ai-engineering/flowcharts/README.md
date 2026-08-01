# Generated flowcharts

Diagrams rendered by the `flowchart-gif-maker` skill. Each one ships as three
files sharing a basename:

| File | Purpose |
| --- | --- |
| `<name>.png` | Static version. Linked from the article as the click-through. |
| `<name>-inline.gif` | Animated version. What the article embeds. |
| `<name>.spec.json` | The source spec. Edit and re-render rather than rebuilding by hand. |

## Re-rendering

```bash
python3 ~/.claude/skills/flowchart-gif-maker/scripts/render_flowchart.py \
  --spec public/images/ai-engineering/flowcharts/<name>.spec.json \
  --outdir /tmp/flowchart-out \
  --basename <name> \
  --verify --check
```

Then copy the PNG in place and the GIF in as `<name>-inline.gif`.

## Conventions worth keeping

**A passing `--check` does not mean the diagram is readable.** It verifies the
files exist, dimensions match, and the GIF has motion. It does not catch clipped
text or blocks sitting on top of each other. Every diagram here needed two or
three passes where the exit code was 0 and the picture was still wrong. Look at
the PNG before shipping.

**Edge labels need horizontal room.** The renderer places a tag at the midpoint
of its link, and if the gap between two blocks is narrower than the label, the
label goes under a block. Roughly 100px of clear space between blocks is enough
for a short tag like `every 30 min`.

**Keep the GIF near 1.5 MB.** Frame count is the lever, not canvas size: 72
frames at 24fps produced 3.1 MB, 28 frames at 12fps produced 1.6 MB of the same
diagram. 12fps also reads better, since a dot crossing five nodes in 1.2
seconds is too fast to follow.

**Palette** matches `src/styles/global.css` so diagrams sit with the site
rather than on top of it. Ink drop is `#2f5f8f` (`--blue`).
