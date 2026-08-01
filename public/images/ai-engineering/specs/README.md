# Diagram specs

Source specs for the `ai-engineering` diagrams that live one directory up. Edit
a spec and re-render rather than rebuilding a diagram by hand.

These were recovered from a session scratchpad after the fact, which is why
they are here now and were not committed alongside the images they produce. A
scratchpad is temporary storage; when it goes, an undocumented 52-block layout
is not something anyone is going to reconstruct.

| Spec | Renders to |
| --- | --- |
| `lifecycle-full.spec.json` | `../lifecycle-full.png`, and via `compress-inline` `../lifecycle-full-inline.gif` |
| `lifecycle-stage4.spec.json` | `../lifecycle-stage4.png` |
| `lifecycle-stage4-inline.spec.json` | `../lifecycle-stage4-inline.gif` |
| `renaming-chain.spec.json` | `../renaming-chain.png` |
| `renaming-chain-inline.spec.json` | `../renaming-chain-inline.gif` |
| `topology-dag.spec.json` | `../topology-dag.png` + `-inline.gif` |
| `topology-fsm.spec.json` | `../topology-fsm.png` + `-inline.gif` |
| `topology-loop.spec.json` | `../topology-loop.png` + `-inline.gif` |
| `topology-sequential.spec.json` | `../topology-sequential.png` + `-inline.gif` |

The three trigger diagrams keep their spec in their own folder next to the
images: `../scheduled-trigger/`, `../event-driven-trigger/` and
`../daemon-trigger/`.

`renaming-chain.spec.json` does not reproduce the committed PNG exactly. A
re-render adds arrowheads to the four `replaces` links that the shipped image
does not have, so the shipped image came from either an older renderer or a
variant with `"arrow": false`. The difference is confined to a 21px band at
y 320-341. Re-render that diagram only when you actually want it changed, and
expect the arrowheads.

## Rendering

```bash
python3 ~/.claude/skills/flowchart-gif-maker/scripts/render_flowchart.py \
  --spec public/images/ai-engineering/specs/<name>.spec.json \
  --outdir /tmp/flowchart-out --basename <name> --verify --check
```

`lifecycle-full` is the exception. Its inline GIF is not rendered from its own
spec; it is the full 2010x1310 render put through
`scripts/diagrams/compress-inline.py`, which is where its 1447x943 size and
30 frames come from.

## Before shipping

```bash
python3 scripts/diagrams/check-labels.py public/images/ai-engineering/specs/*.spec.json
```

This catches edge labels the renderer draws a line through, or drops on top of
a block. `--check` does not. See `scripts/diagrams/README.md` for why.

Then look at the PNG. Neither tool catches text that overflows its block: on
the stage-4 inline layout `Regression tests` rendered as `Regressi / on /
tests` for months, because at `title_h = h * 0.34` and `floor_size=13` the
renderer had 52px of width to work with and chose to break mid-word rather than
shrink. Widening the block to 112 and setting `title_h: 26` fixed it.
