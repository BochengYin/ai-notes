# Diagram tooling

Three small tools for the `flowchart-gif-maker` diagrams under
`public/images/ai-engineering/`. They exist because the renderer places every
link label the same way, and that placement is wrong for some link shapes.

## The problem they solve

`render.py` centres a link's tag on the link midpoint:

```python
mid = motion.point_at_progress(self.soften(points), 0.5, easing="linear")
self.write(draw, link["tag"], mid[0] - 46, mid[1] - 22, 92, 20, 12, ...)
```

The tag box is horizontally centred on the midpoint and sits 12px above it.
For a horizontal link the label lands above the line and reads fine. For a
**vertical** link the line is drawn straight through the middle of the label.
For a link whose midpoint happens to fall over a block, the label lands on top
of the block.

Neither case is caught by `--check`, which only verifies that the files exist,
the dimensions match, and the GIF moves.

## check-labels.py

Reports both failure modes without rendering anything.

```bash
python3 scripts/diagrams/check-labels.py public/images/ai-engineering/specs/*.spec.json
```

- `PIERCED` — the link runs vertically at its midpoint, so the line crosses the label.
- `UNDER:<ids>` — the label box overlaps those blocks.

Text width is estimated at 6.2px per character (size 12), which is close enough
to avoid the false positives a full 92px box produces on short tags like `yes`.

## fix-labels.py

Converts a link's tag into a free-floating `tag` block placed in nearby clear
space, and drops the `tag` key from the link.

```bash
python3 scripts/diagrams/fix-labels.py <spec.json> <link-index> [<link-index> ...]
```

Placement searches outward from the midpoint, perpendicular to the line first,
rejecting any position that overlaps a block or comes within 4px of any link
segment. It edits the spec in place, so commit before running it.

It is not always right. On `lifecycle-full` it put `no - fix` below the
`Lint + type checks` block, technically clear but reading as a label for the
wrong block. Placement was corrected by hand to the arrowhead end of the dashed
line. Run `check-labels.py` again after any hand edit, then look at the PNG.

## compress-inline.py

Builds the inline GIF the article embeds from a full-size render: 0.72
geometry, every other frame, quantised to 112 colours.

```bash
python3 scripts/diagrams/compress-inline.py <full.gif> <out-inline.gif>
```

Used for `lifecycle-full-inline.gif`, whose full render is 12.7 MB and whose
inline version is 2.0 MB at 1447x943. The other inline GIFs are rendered
natively from their own `-inline.spec.json` instead.

## Why the labels are `tag` blocks and not a renderer change

Changing where `render.py` puts link tags would change every diagram every
other skill user has built. A `tag` block is an existing documented spec kind
that happens to be a hand-placed piece of text, so it does the job with no
shared behaviour change.

Two changes to the skill were needed to make that work.

**`tag` blocks can take a `color`.** They previously always drew in `ink`,
while link tags draw in `ink_soft`, so a converted label came out darker than
its neighbours. `render.py` now reads an optional `color` field and falls back
to the old behaviour when it is absent.

**`tag` blocks no longer take a proximity flash.** Every non-backdrop block was
in `proximity_blocks`, so when a travelling ink drop arrived near one,
`breathing_outline` drew three concentric rounded rectangles around it. On a
card that reads as the card lighting up. On a `tag`, which has no outline at
all in the base render, a border appeared out of nowhere and pulsed, and
because the radius is a fixed 18 the 14px-tall label came out as a stretched
pill. The same list also tints the dot by whichever block's zone it is in, and
a floating label is not a zone. Both now skip `kind == "tag"`.

Neither change affects a spec that does not use `tag` blocks.
