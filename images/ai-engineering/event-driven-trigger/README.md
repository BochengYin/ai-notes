# Event-driven trigger

An @mention-driven agent run, rendered by the `flowchart-gif-maker` skill.
Used in `content/ai-engineering/loop-and-graph-engineering.md`, Section 1, as the
companion to `../scheduled-trigger/`.

| File | Purpose |
| --- | --- |
| `event-driven-trigger.png` | Static version. The article's click-through. |
| `event-driven-trigger-inline.gif` | Animated version. What the article embeds. |
| `event-driven-trigger.spec.json` | Source spec. Edit and re-render rather than rebuilding by hand. |

## What it shows

The documented Claude Tag session flow. A teammate reports a bug in a Slack
thread, someone @mentions Claude, and that mention is the trigger. A
`Coding task?` gate routes non-coding mentions to a plain chat reply; coding
ones open a session that reads the thread for context, does the work, and
@mentions you with a summary and a PR button.

Structure worth noting against the scheduled version:

| | Scheduled | Event-driven |
| --- | --- | --- |
| Where the run starts | `Cron`, inside the diagram | `Slack thread`, outside it |
| What starts it | the clock reaching a time | a message arriving |
| Return edge | none | `progress updates`, back to the origin |

That return edge is the thing the scheduled diagram has no equivalent for. Cron
has nowhere to report back to. An event-driven run does, because the event came
from somewhere with a thread attached to it.

## Re-rendering

```bash
python3 ~/.claude/skills/flowchart-gif-maker/scripts/render_flowchart.py \
  --spec public/images/ai-engineering/event-driven-trigger/event-driven-trigger.spec.json \
  --outdir /tmp/flowchart-out \
  --basename event-driven-trigger \
  --verify --check
```

Copy the PNG in place, and the GIF in as `event-driven-trigger-inline.gif`.

## Conventions shared with the scheduled-trigger diagram

Main flow sits at y 215-330, branch outcomes at y 452, canvas 1260 x 640, 28
frames at 12fps. Keeping those aligned is what makes the two diagrams read as a
pair when scrolled past one after the other.

A passing `--check` does not mean the diagram is readable: it verifies the files
exist, dimensions match, and the GIF moves, and it catches neither clipped text
nor overlapping blocks. Look at the PNG. On this diagram `someone types it`
needed about 140px of clear space before it stopped landing under the @Claude
card, and the Work card had to come in from the right edge before
`on completion` had room.

`no` and `on completion` are free-floating `tag` blocks, not link tags. Both
label vertical links, and the renderer centres a link tag on the link midpoint,
so the line gets drawn straight through the text. See
`../scheduled-trigger/README.md` for the block shape, and
`scripts/diagrams/check-labels.py` for finding these before shipping.

The badge reads `Webhook`, not `webhook`. The renderer does not case-normalise
it.
