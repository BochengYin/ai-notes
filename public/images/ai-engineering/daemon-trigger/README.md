# Daemonized trigger

A resident agent process, rendered by the `flowchart-gif-maker` skill. Used in
`content/ai-engineering/loop-and-graph-engineering.md`, Section 1, as the third
of three trigger shapes alongside `../scheduled-trigger/` and
`../event-driven-trigger/`.

| File | Purpose |
| --- | --- |
| `daemon-trigger.png` | Static version. The article's click-through. |
| `daemon-trigger-inline.gif` | Animated version. What the article embeds. |
| `daemon-trigger.spec.json` | Source spec. Edit and re-render rather than rebuilding by hand. |

## What it shows

A supervisor starts the process at boot and brings it back when it dies. The
process stays resident and watches something, a queue or a file tree or a build
status. When that thing changes it acts, and what it learned goes into State
and is still there for the next event.

The load-bearing detail is what the diagram does not contain. There is no
`Done`. Three edges leave the flow and all three come back:

| Edge | Returns to | Says |
| --- | --- | --- |
| `nothing yet` | Watch | nothing changed, and the process is still up |
| `next event` | Watch | the work finished, and the process is still up |
| `restarted` | Supervisor | the process died, and it is up again |

That is the whole difference from the scheduled diagram, which starts at Cron
and terminates at Done. Cron starts a fresh run and exits. This one never
exits, which is why it can hold state across events and cron cannot.

The `nothing yet` branch is deliberately drawn as a real edge rather than
omitted. In a cron diagram the equivalent case is not a branch at all, it is
the run simply not happening.

## Re-rendering

```bash
python3 ~/.claude/skills/flowchart-gif-maker/scripts/render_flowchart.py \
  --spec public/images/ai-engineering/daemon-trigger/daemon-trigger.spec.json \
  --outdir /tmp/flowchart-out \
  --basename daemon-trigger \
  --verify --check
```

Copy the PNG in place, and the GIF in as `daemon-trigger-inline.gif`.

## Conventions shared with the other two trigger diagrams

Canvas 1260 x 640, main flow at y 215-327, lower row at y 452-552, return edges
along y 155 at the top and y 502 at the bottom, 28 frames at 12fps, ink drop
`#2f5f8f`. Keeping those aligned is what makes the three read as a set when
scrolled past one after another.

`if it dies` and `restarted` label vertical or corner-adjacent links, so both
are free-floating `tag` blocks rather than link tags. The renderer centres a
link tag on the link midpoint, which puts the line through the text. Run
`python3 scripts/diagrams/check-labels.py <spec>` to catch that before
rendering, then look at the PNG anyway: `--check` verifies the files exist,
the dimensions match and the GIF moves, and nothing more.

Text that overflows its block is the failure `check-labels.py` does not catch.
The first render of this diagram broke both `no terminal attached` and
`a queue, a file tree,` onto a third line. Widening `daemon` to 175 and `watch`
to 180 fixed it, at the cost of shorter arrows between the middle blocks.
