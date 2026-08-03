# Figure specs: loop engineering section

Three figures for `content/ai-engineering/loop-and-graph-engineering.md`, Section 1.
Written to be handed to a diagramming tool or drawn by hand.

## Status

| Figure | Built? | Where it ended up |
| --- | --- | --- |
| 1. Three trigger shapes | Replaced | Split into three separate diagrams, one per trigger: `scheduled-trigger/`, `event-driven-trigger/`, `daemon-trigger/`. The single shared-time-axis version below was never drawn |
| 2. Finding ledger state machine | Built, with corrections | `finding-ledger/`, embedded in `content/experiments/engineer-development-lifecycle.md` rather than here, since the State section now points at that page instead of carrying the detail |
| 3. One turn of a loop | Not built | Still optional, still lowest priority |

Two edges in the Figure 2 spec below turned out to be wrong when checked
against `dev-lifecycle/workflow.v2.js`, and the built version does not have
them:

- **`open` → `waived`, "consciously set aside"** does not exist. Nothing in the
  script ever assigns `waived`. The gate still counts it as terminal, so the
  built diagram draws it as a state with no inbound edge at all, which is the
  more interesting fact anyway.
- **`fixing` → `ready_for_retest` as the only exit** is right for the bug but
  incomplete for the fix. The transition that was added is `fixing` → `open` on
  a blocked piece, so the built diagram draws that edge in amber and labels it
  as the one that was missing, instead of crossing out the exit that existed.

`open` → `resolved_pending_check` is also missing from the spec below and is in
the built version: a reviewer that stops reporting a still-`open` finding moves
it there directly, without it ever passing through `fixing`.

## Shared conventions

Match the existing figures on this site (`lifecycle-stage4.png`,
`edl-six-patterns-static.jpg`).

**Palette**, from `src/styles/global.css`:

| Token | Hex | Use |
| --- | --- | --- |
| `--bg` | `#f7f6f1` | canvas |
| `--surface` | `#fffdf8` | node fill |
| `--surface-strong` | `#eeebe2` | secondary fill, header bands |
| `--ink` | `#242722` | primary text, strong strokes |
| `--muted` | `#667064` | secondary text, labels |
| `--line` | `#d8d3c6` | borders, gridlines |
| `--green` | `#2f6f5e` | the "good"/terminal path |
| `--blue` | `#2f5f8f` | active/in-progress |
| `--amber` | `#a7651a` | the failure being called out |

**Type**: Inter (the site font). Node labels 15-16px semibold, annotations
13-14px regular in `--muted`, monospace for identifiers like `fixing`.

**Geometry**: 8px corner radius on boxes, 1px `--line` borders, matching the
site's card styling.

**Canvas**: 1260px wide for full-width figures (matches `lifecycle-stage4.png`).
Height per figure below. Export PNG at 2x for retina. Animated GIF versions
optional; the site already pairs a static PNG with an inline GIF for the
Stage 4 figure and the same pattern would work here.

**Accessibility**: every figure needs a real `alt` describing what it shows,
not "diagram of triggers". The existing figures on this site have long
descriptive alt text; match that.

---

## Figure 1: Three trigger shapes

**Placement**: end of the "Something has to pull the trigger" subsection, after
the paragraph beginning "The three are not exclusive."

**What it has to make obvious**: cron starts and stops; a daemon stays up. That
single contrast is the whole reason this figure exists, and it is the part
prose handles worst.

**Canvas**: 1260 x 520.

**Layout**: three horizontal lanes stacked, sharing one time axis that runs
left to right across the full width. Label the axis `time →` in `--muted` at
the bottom right. Do not put numbers on it; this is about shape, not duration.

### Lane 1: Scheduled (cron)

- Lane label on the left, `--ink` semibold: **Scheduled**, with
  `cron: */30 * * * *` beneath it in monospace `--muted`.
- Along the lane, five evenly spaced tick marks on the axis.
- At each tick, a short process block: a `--surface` rounded rect with
  `--blue` border, roughly 90px wide and 34px tall, sitting above the axis.
- **Critical detail**: gaps between the blocks must be visibly empty. Nothing
  connects one block to the next. That emptiness is the point.
- Inside each block, small `--muted` text: `check issues`.
- Under the third block only, a thin `--muted` caption: `starts, works, exits`.

### Lane 2: Event-driven (webhook)

- Lane label: **Event-driven**, with `webhook / @mention` beneath it.
- Along the lane, four arrows entering from **above**, at irregular intervals
  (deliberately uneven, e.g. at roughly 12%, 20%, 55%, 82% of the width), drawn
  in `--amber`, pointing down at the axis.
- Label the first arrow `@Claude fix this` in 13px `--amber`.
- At each arrow's landing point, a process block like Lane 1's but
  `--green`-bordered, again with empty gaps between them.
- The irregular spacing versus Lane 1's regular spacing is a second thing this
  figure is quietly teaching, so exaggerate it.

### Lane 3: Daemonized

- Lane label: **Daemonized**, with `long-lived process` beneath it.
- **One continuous bar** spanning the entire lane width, `--surface` fill,
  `--ink` border, same height as the blocks above. It must read as unbroken.
- Inside the bar, at four points, small filled circles in `--blue` with a soft
  glow, indicating internal activity without the process restarting.
- At the far left of the bar, a small `--muted` label `boot`; at the far right,
  the bar runs off the canvas edge (do not close it) to signal "still running".
- Beneath the bar, a `--muted` caption: `stays resident, holds state between
  events`.

### Bottom annotation

A single line under all three lanes, centered, `--ink` 14px:

> Cron starts a fresh run and exits. A daemon stays up.

**Alt text draft**: "Three horizontal lanes on a shared left-to-right time axis,
comparing trigger shapes. The Scheduled lane shows five evenly spaced short
process blocks with empty gaps between them, each labelled 'check issues',
annotated 'starts, works, exits'. The Event-driven lane shows four arrows
arriving from above at irregular intervals, the first labelled '@Claude fix
this', each landing on a short process block with empty gaps between them. The
Daemonized lane shows one continuous unbroken bar spanning the full width and
running off the right edge, labelled 'boot' at its start, with four glowing dots
inside it marking internal activity, annotated 'stays resident, holds state
between events'. A caption below reads: Cron starts a fresh run and exits. A
daemon stays up."

---

## Figure 2: The finding ledger state machine

**Placement**: immediately after the six-row state table in the "State: how the
loop knows where it is" subsection, before the paragraph beginning "Getting
this wrong is not subtle."

**What it has to make obvious**: `fixing` has arrows in and no arrow out. A
reader should see the dead end before reading the paragraph that explains it.

**Canvas**: 1260 x 560.

**Nodes**: six rounded rects, `--surface` fill, `--line` border, label in
`--ink` monospace 16px. Suggested positions on a left-to-right flow:

| Node | Position | Styling |
| --- | --- | --- |
| `open` | far left, vertically centered | normal |
| `fixing` | left-center | **`--amber` border, 2px, `--amber` tinted fill** |
| `ready_for_retest` | center | normal |
| `resolved_pending_check` | right-center | normal |
| `resolved` | far right | **`--green` border, 2px** (terminal) |
| `waived` | below `resolved` | **`--green` border, 2px** (terminal) |

**Edges**, each labelled in 13px `--muted`:

1. `open` → `fixing`, label `fix task generated`
2. `fixing` → `ready_for_retest`, label `fix piece completed`, drawn as a
   **dashed `--amber` line with a small ✕ crossing it**
3. `ready_for_retest` → `resolved_pending_check`, label `reviewer stops
   reporting it`
4. `resolved_pending_check` → `resolved`, label `closure check passes by exit
   code`, drawn in `--green`
5. `open` → `waived`, curving below, label `consciously set aside`
6. A return edge from `resolved` back to `open`, curving above the whole row,
   dashed, label `reappears in a later round`

**The callout**, the reason this figure exists. A `--amber` annotation box
placed just under the `fixing` node, connected to it by a short leader line:

> **Dead end.** Nothing generates a fix task from here. Nothing resets a
> reappearing entry out of here. Nothing reaches a terminal state from here.
> And the release gate counts it as unresolved.

Draw edge 2 as broken (the ✕) to show the only path out was the one that
failed. Every other node should have at least one visible outbound edge, so
`fixing` reads as the odd one out.

**Optional animated version**, matching the site's existing inline GIFs: a dot
enters at `open`, travels to `fixing`, and stops there, pulsing. Meanwhile a
second dot completes the full path through to `resolved`. The contrast between
one dot finishing and one dot stuck is the entire lesson.

**Alt text draft**: "A six-state machine for the finding ledger. States left to
right: open, fixing, ready for retest, resolved pending check, resolved, with
waived below. Arrows: open to fixing labelled 'fix task generated'; fixing to
ready for retest labelled 'fix piece completed', drawn as a dashed amber line
crossed out; ready for retest to resolved pending check labelled 'reviewer stops
reporting it'; resolved pending check to resolved in green, labelled 'closure
check passes by exit code'; open curving down to waived labelled 'consciously
set aside'; and a dashed edge curving from resolved back to open labelled
'reappears in a later round'. The fixing node is outlined in amber and carries a
callout reading: Dead end. Nothing generates a fix task from here. Nothing
resets a reappearing entry out of here. Nothing reaches a terminal state from
here. And the release gate counts it as unresolved."

---

## Figure 3: One turn of a loop (optional)

**Placement**: end of the `/goal` subsection, closing Section 1.

**Priority**: lowest of the three. The prose already carries this and the figure
is reinforcement rather than explanation. Build figures 1 and 2 first.

**Canvas**: 900 x 340, narrower than the others since it is a simple cycle.

**Layout**: four nodes in a ring, clockwise, `--surface` fill with `--line`
border:

1. **Trigger** (top), `--muted` sublabel `cron / event / daemon`
2. **Work** (right), sublabel `agent does the task`
3. **Verify** (bottom), sublabel `something other than the agent checks`
4. **Condition met?** (left), drawn as a diamond rather than a rect

From the diamond, two outbound edges:

- **no** → curves back up to **Work**, drawn in `--blue`, labelled `go around
  again`
- **yes** → exits the ring to the left into a small `--green` terminal node
  labelled **Stop**

Annotate the Verify node with a `--muted` note: `an exit code, not an opinion`.
That line is doing real work, since it is the distinction Section 4 develops.

**Alt text draft**: "A four-node loop drawn as a clockwise ring. Trigger at the
top, sublabelled 'cron, event, or daemon'; Work on the right, sublabelled 'agent
does the task'; Verify at the bottom, sublabelled 'something other than the agent
checks' and annotated 'an exit code, not an opinion'; and a Condition met?
diamond on the left. From the diamond, a blue 'no' edge curves back to Work
labelled 'go around again', and a green 'yes' edge exits left to a terminal node
labelled Stop."

---

## Where each file goes

Save to `public/images/ai-engineering/` using the existing naming pattern:

| Figure | Static | Animated (optional) |
| --- | --- | --- |
| 1 | `loop-trigger-shapes.png` | `loop-trigger-shapes-inline.gif` |
| 2 | `finding-ledger-states.png` | `finding-ledger-states-inline.gif` |
| 3 | `loop-one-turn.png` | not needed |

Reference them from the article the same way the existing figures do, with
`../../images/ai-engineering/<file>` and a `<figcaption>`. The stylesheet now
bounds `.article img` to the column width, so intrinsic size beyond 772px is
fine and will scale down.
