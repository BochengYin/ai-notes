# finding-ledger

The six states a review finding can hold in the Engineer Development Lifecycle
verify loop, and the transition between them that was missing. Sits in
`content/experiments/engineer-development-lifecycle.md`, in "The finding
ledger", directly under the six-row state table.

## Re-render

```bash
python3 ~/.claude/skills/flowchart-gif-maker/scripts/render_flowchart.py \
  --spec public/images/ai-engineering/finding-ledger/finding-ledger.spec.json \
  --outdir public/images/ai-engineering/finding-ledger \
  --basename finding-ledger --verify --check

python3 scripts/diagrams/compress-inline.py \
  public/images/ai-engineering/finding-ledger/finding-ledger.gif \
  public/images/ai-engineering/finding-ledger/finding-ledger-inline.gif

rm public/images/ai-engineering/finding-ledger/finding-ledger.gif
```

The shared 0.72 / every-other-frame defaults land this one at 1.0MB, in line
with the other inline GIFs in the article, so unlike `edl-agent-graph` it needs
no custom settings.

## Where the content came from

Every edge is a line in `dev-lifecycle/workflow.v2.js`, not a recollection. If
any of these move, the diagram is stale:

| Edge on the diagram | Source |
| --- | --- |
| `open` → `fixing`, "fix piece created" | `f.state = 'fixing'`, `workflow.v2.js:1857` |
| `fixing` → `ready_for_retest`, "piece completed" | `workflow.v2.js:1952`, guarded by `piece.status === 'complete'` |
| `fixing` → `open`, "piece blocked" | `workflow.v2.js:1955`, the fix this diagram is about |
| `open` and `ready_for_retest` → `resolved_pending_check` | `applyReviewRound`, `workflow.v2.js:390-393` |
| `resolved_pending_check` → `resolved`, "exit code 0" | `resolveIfClosureCheckPassed`, `workflow.v2.js:417` |
| `resolved` → `open`, labelled "regression: a later round reproduces it, even from resolved" | `workflow.v2.js:349-351`. It resets any finding not in `open` or `fixing`, and deliberately does not special-case `waived` |
| `waived` having no inbound edge at all | Nothing in the file assigns `'waived'`. The gate at `:2125` still counts it as terminal, and the run report at `:2389` still carries `waivedReason`. The auto-waive step that used to set it was removed, and the comment at `:1795-1803` says why |

That last row is the one most likely to date. If a human-waiver path is ever
added, `waived` needs an inbound edge and its block detail needs rewriting.

## Layout notes

One row of four states left to right, with the two terminal-ish states dropped
to a second row so the return edges have a clear lane. Three lanes carry the
edges that go backward or skip ahead: y=262 above the row for `open` skipping
straight to `resolved_pending_check`, y=545 just below it for the amber
`fixing` → `open` recovery, and y=940 along the bottom for `resolved` → `open`.
Moving any block means re-checking those three for collisions.

`fixing` and its "Dead end" callout are the only red blocks, and the pale red
leader between them is deliberately lighter than the amber recovery edge so the
two dashed lines dropping out of `fixing` do not read as one bracket.
