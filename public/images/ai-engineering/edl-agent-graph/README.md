# edl-agent-graph

The ten agents of the Engineer Development Lifecycle and how they connect.
Complements `../edl-six-patterns-static.jpg`, which shows the five stages and
the six workflow patterns but never names the agents.

## Re-render

```bash
python3 ~/.claude/skills/flowchart-gif-maker/scripts/render_flowchart.py \
  --spec public/images/ai-engineering/edl-agent-graph/edl-agent-graph.spec.json \
  --outdir public/images/ai-engineering/edl-agent-graph \
  --basename edl-agent-graph --verify --check
```

That writes `edl-agent-graph.png` and a full-size `edl-agent-graph.gif`. The
full GIF is ~14MB and is not committed. Shrink it to the inline one and delete
it, the same way the other diagram folders do:

```bash
python3 - <<'PY'
from PIL import Image
SRC = "public/images/ai-engineering/edl-agent-graph/edl-agent-graph.gif"
OUT = "public/images/ai-engineering/edl-agent-graph/edl-agent-graph-inline.gif"
SCALE, KEEP = 0.56, 3
src = Image.open(SRC)
frames, durations, i = [], [], 0
try:
    while True:
        if i % KEEP == 0:
            f = src.convert("RGB").resize(
                (round(src.width * SCALE), round(src.height * SCALE)),
                Image.Resampling.LANCZOS)
            frames.append(f.quantize(colors=96, method=Image.MEDIANCUT,
                                     dither=Image.FLOYDSTEINBERG))
            durations.append(src.info.get("duration", 80) * KEEP)
        i += 1
        src.seek(i)
except EOFError:
    pass
frames[0].save(OUT, save_all=True, append_images=frames[1:],
               duration=durations, loop=0, optimize=True)
PY
rm public/images/ai-engineering/edl-agent-graph/edl-agent-graph.gif
```

`scripts/diagrams/compress-inline.py` is the shared version of that, but its
0.72 / every-other-frame defaults leave this diagram at 4.2MB, roughly double
every other inline GIF in the article. The settings above bring it to 1.9MB,
in line with the rest.

## Where the content came from

Everything on the diagram is read off the source, not from memory. If any of
these change, the diagram is stale:

| On the diagram | Source |
| --- | --- |
| Which ten agents, and the call order | `agentType:` call sites in `dev-lifecycle/workflow.v2.js` |
| Model tier per agent | `model:` in `.claude/agents/engineer-development-lifecycle/*.md` |
| `computeRiskScore()` feeding all three fan-outs | `workflow.v2.js:205-283` |
| Fan-out widths (2-5 angles, 2-3 strategies, 2-6 lenses) | `discoveryAngles()`, `planningStrategies()`, `verifyLenses()` |
| `plan-judge` running twice (filter, then tournament) | `workflow.v2.js:1379` and `:1412` |
| `code-implementer` as the only agent that can write | `tools:` across all eleven agent definitions |
| Max 3 build attempts, max 4 verify rounds | `MAX_FIX_ATTEMPTS`, `MAX_VERIFY_ROUNDS`, `workflow.v2.js:59-60` |
| The release gate deciding before `release-manager` runs | `workflow.v2.js:2103-2180` |

Note the count: there are **eleven** agent definitions in that directory, and
`workflow.v2.js` calls **ten** of them. `discovery-router` is the one it never
calls, because v2 replaced that LLM judgment call with the deterministic
`discoveryAngles(risk)` function.

## Layout notes

Two columns of three stage panels. The flow runs down the left column
(Intake, Discovery, Planning), crosses the middle channel once, then runs down
the right column (Build, Verify, Release). The single crossing is deliberate:
a serpentine wrap would have put a full-width sweep between every row.

The middle channel (x 930-1080) carries three vertical runs at x 1000, 1040
and 1100. They are hand-placed and hand-separated, so moving any panel means
re-checking them for overlap. Blue is an agent, orange is the orchestrating
script; that contrast is the whole point of the diagram and should survive any
future edit.
