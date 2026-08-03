# Scheduled trigger

A cron-driven agent loop, rendered by the `flowchart-gif-maker` skill. Used in
`content/ai-engineering/loop-and-graph-engineering.md`, Section 1.

| File | Purpose |
| --- | --- |
| `scheduled-trigger.png` | Static version. The article's click-through. |
| `scheduled-trigger-inline.gif` | Animated version. What the article embeds. |
| `scheduled-trigger.spec.json` | Source spec. Edit and re-render rather than rebuilding by hand. |

## What it shows

Cron fires on a clock, issues get read, and an `Eligible?` gate decides whether
this one should be touched at all. High risk goes to a human and the path ends
there. Low risk goes to Execute, then a `Meets AC?` gate. Failure loops back
into Execute along the top edge; passing drops to Done.

The two gates are the point. One decides whether to act, the other decides
whether what happened counts as done.

## Re-rendering

```bash
python3 ~/.claude/skills/flowchart-gif-maker/scripts/render_flowchart.py \
  --spec public/images/ai-engineering/scheduled-trigger/scheduled-trigger.spec.json \
  --outdir /tmp/flowchart-out \
  --basename scheduled-trigger \
  --verify --check
```

Copy the PNG in place, and the GIF in as `scheduled-trigger-inline.gif`.

## Things learned building this one

**A passing `--check` does not mean the diagram is readable.** It verifies the
files exist, dimensions match, and the GIF has motion. It does not catch clipped
text or overlapping blocks. This diagram took four passes where the exit code
was 0 and the picture was still wrong. Look at the PNG before shipping.

**Edge labels need horizontal room.** The renderer puts a tag at the midpoint of
its link, so if the gap between two blocks is narrower than the label, the label
lands under a block. Roughly 100px of clear space is enough for a short tag like
`every 30 min`. Both `every 30 min` and `low risk` got clipped before the
spacing was widened.

**A vertical link draws its own line through its label.** The tag box is
centred horizontally on the link midpoint, which works for a horizontal link
and fails for a vertical one. `high risk` and `pass` both hang off vertical
links, so both are free-floating `tag` blocks here rather than link tags, with
the `tag` removed from the link itself:

```json
{"id": "t_pass", "kind": "tag", "title": "pass", "x": 1144, "y": 370,
 "w": 80, "h": 16, "size": 12, "bold": false, "color": "#6b7280"}
```

`size` is the field a `tag` block reads, not `title_size`, and `bold` defaults
to true. Get either wrong and the label renders heavier and larger than the
link tags beside it. `color` matches `ink_soft`, which is what the renderer
uses for link tags.

`python3 scripts/diagrams/check-labels.py <spec>` finds both failure modes
without rendering.

**Check the animation, not only the PNG.** These labels looked right in the
static render and wrong in the GIF: a `tag` block used to take the same
proximity flash a card does, so a rounded border appeared around `high risk`
and pulsed whenever the ink drop went past, on text that has no border at all
when nothing is moving. Fixed in the skill rather than the spec. A `--check`
pass says the GIF moves; it does not say what moved.

**Frame count drives GIF weight, not canvas size.** 72 frames at 24fps produced
3.1 MB; 28 frames at 12fps produced 1.6 MB of the same diagram. 12fps also reads
better, since a dot crossing five nodes in 1.2 seconds is too fast to follow.

**Palette** matches `src/styles/global.css` so the diagram sits with the site
rather than on top of it. Ink drop is `#2f5f8f` (`--blue`).
