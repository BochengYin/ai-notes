# Engineer Development Lifecycle agent workflow

A Claude Code multi-agent implementation of the "Engineer Development Lifecycle"
diagram: JIRA intake → codebase discovery → planning tournament → build loop →
adversarial verification → release. This is a **runnable prototype**, built and
tested inside a single Claude Code session via the `Workflow` tool. It has not
been migrated to a standalone, independently-deployed service. See
[Status and next steps](#status-and-next-steps) for what that migration would
involve.

> **Three orchestrator files exist. Which one should you actually use?**
> `workflow.v2.js` — start here. It fixes two root-cause defects an external
> review found in `workflow.js` (verification that couldn't converge, and a
> release gate that trusted agent self-report). `workflow.js` and
> `workflow.dynamic.js` are kept as historical baselines — see
> [§7](#7-workflowv2js-a-persistent-finding-ledger-and-a-machine-checked-release-gate)
> for the full rationale and what's actually different. If you're adopting
> this in your own repo, adopt `workflow.v2.js`, not `workflow.js`.

> **Adopting this in your own repo?** You need
> `.claude/agents/engineer-development-lifecycle/*.md`,
> `workflow.v2.js`, this README, and `eval/`. Everything under
> `dev-lifecycle/validation/` (`synthetic-data/`, `fixture-app/`, `scoping/`)
> is this repo's own scaffolding for proving the workflow works — a fake
> product's tickets and a fake minimal app standing in for a real codebase.
> It's not part of the framework, the same way a library's test fixtures
> aren't part of the library. Delete it, point `workflow.v2.js` at your real
> tickets and your real repo instead, and skip straight to
> [How to run it](#5-how-to-run-it).

## 1. What the diagram actually specifies

Five sections, each a named workflow pattern, chained end to end:

| # | Section | Pattern | Steps | Feeds into |
| - | --- | --- | --- | --- |
| 1 | JIRA Intake | classify-and-act | Open issue → read acceptance criteria/constraints → classify work type (bug / feature / refactor / risk-ops) → work-type-specific analysis (reproduce / map flow / find invariants / assess rollback) → engineering work brief | Section 2 |
| 2 | Codebase Discovery | fan-out-and-synthesize | Parallel: architecture, relevant code, tests+fixtures, git history+docs → synthesize into repository context (components, conventions, risks) | Section 3 |
| 3 | Planning | generate-and-filter, then tournament | Generate 3 candidate plans (minimal patch / reuse abstraction / refactor-first) → filter on JIRA fit/scope/risk/testability, discard the weak ones, keep finalists → pairwise tournament comparison → selected plan → ordered task pieces | Section 4 |
| 4 | Build Each Task Piece | loop-until-done | Take next task piece → write code → run targeted unit tests + lint/type checks + regression tests → pass? mark complete and take the next piece; fail? fix and retry → completed change set | Section 5 |
| 5 | Verify + Release | adversarial verification | Parallel: requirements reviewer, tests+edge cases, security+performance → synthesize findings → new findings? loop an added fix task back into Section 4; none? run full CI → open PR → merge, deploy, close ticket | (end) |

Section 5's dashed red arrow back into Section 4, and Section 4's own pass/fail
retry arrow, are the two feedback loops in the system. Both are implemented as
bounded loops in `workflow.js`, not unbounded ones. See
[Static skeleton, dynamic execution plan](#3-static-skeleton-dynamic-execution-plan)
for how the bounds work.

## 2. Agent roster: identities, permissions, model, effort

The diagram's steps are covered by **8 subagent identities**, defined as real
Claude Code subagents in `.claude/agents/engineer-development-lifecycle/*.md`.
That's a different location from this repo's `dev-lifecycle/` folder, because
Claude Code only discovers subagents from `.claude/agents/` (scanned
recursively, so a named subfolder is purely organizational — identity comes
from each file's `name` field, not its path), not from an arbitrary project
folder. The
**commander is `workflow.js` itself**: the top-level script that calls each
identity through the `Workflow` tool's `agent({ agentType: '...' })`. It's the
orchestrating session, and it does not count as a 9th agent identity.

A 9th identity, `discovery-router`, also lives in this same directory but is
**not** called by `workflow.js` — it's used only by `workflow.dynamic.js`, a
separate orchestrator script described in
[Two orchestrators: static and dynamic discovery](#3-two-orchestrators-static-and-dynamic-discovery).
Two more identities, `risk-router` and `evidence-runner`, are used only by
`workflow.v2.js` — see
[§7](#7-workflowv2js-a-persistent-finding-ledger-and-a-machine-checked-release-gate)
for their roles and why `workflow.v2.js` is the one to actually adopt.

The table below describes `workflow.js`'s roster specifically (8 identities,
all read-only except `code-implementer`). `workflow.v2.js` reuses all 8 with
prompt updates (see §7's "what's identical" note) and adds the 2 above; it
does not have its own separate roster table here to avoid the two tables
drifting out of sync — treat §7's comparison table as authoritative for what
changed per identity.

Permission control is the `tools` field in each subagent's frontmatter, Claude
Code's own mechanism for this (documented at
[code.claude.com/docs/en/sub-agents](https://code.claude.com/docs/en/sub-agents)):
an allowlist of exactly the tools that identity is permitted to call. This is
what enforces the diagram's separation of concerns for real: planning and
review roles are read-only at the tool level, so a reviewer that tries to
"helpfully" patch the bug it just found gets a failed tool call, regardless of
what its own prompt says.

| Identity | Diagram step(s) | Tools (= permissions) | Model | Effort | Why |
| --- | --- | --- | --- | --- | --- |
| `ticket-classifier` | Section 1, all steps | Read, Grep, Glob | sonnet | medium | Classification and judgment on ambiguity, but read-only: it never touches code |
| `code-investigator` | Section 2, one call per angle | Read, Grep, Glob, Bash | haiku | low | High-volume, mostly mechanical retrieval. Cheapest tier, run 4× in parallel in `workflow.js`; a `discovery-router` identity exists to make this fan-out width dynamic instead — see the dynamic-variant note below |
| `report-synthesizer` | Section 2 synthesis, Section 5 findings synthesis | Read, Grep | sonnet | medium | Reused for both synthesis points rather than adding a second identity. Same job (merge structured reports), different inputs |
| `plan-strategist` | Section 3, generate (one call per strategy) | Read, Grep, Glob | sonnet | high | Creative strategy generation benefits from higher effort. Read-only: it plans but doesn't implement |
| `plan-judge` | Section 3, filter + tournament | Read, Grep, Glob | opus | high | Picks which plan actually gets built, the single most consequential decision in the pipeline, so it gets the strongest tier |
| `code-implementer` | Section 4, every step | Read, Write, Edit, Bash, Grep, Glob | sonnet | medium | The **only** identity with Write/Edit, deliberately, see below |
| `adversarial-reviewer` | Section 5, one call per lens | Read, Grep, Glob, Bash | sonnet (opus for the security+performance lens, per-call override) | medium (high for security+performance) | Read-only at the tool level: it cannot fix what it finds, which preserves the separation from the implementer |
| `release-manager` | Section 5, CI/PR/merge/deploy/close | Read, Bash | haiku | low | Mechanical orchestration of an already-approved change set, low judgment. See the dry-run gate below |

`code-implementer` is the only identity that can mutate code. Every other
identity is read-only (Read/Grep/Glob/Bash, no Write/Edit). That's deliberate:
it's what makes the reviewer's "adversarial" framing mean something in
practice, since a reviewer that could silently patch its own finding couldn't
be trusted to have looked hard enough. `release-manager` has Bash for
`git`/`gh` but no Write/Edit either, and its `permissionMode: default` in
frontmatter means it can never run under `bypassPermissions`, even if the
surrounding session does. Merge, deploy, and ticket-close are the most
externally visible actions in the whole pipeline, so this identity gets the
least trust of any role in the roster. (The model and effort tiers in the
table above reflect my own judgment about where the pipeline's highest-stakes
decisions sit, not a documented Claude Code convention. `plan-judge` on opus
and `code-implementer` on sonnet is a starting point to test, not a settled
result.)

## 3. Two orchestrators: static and dynamic discovery

`workflow.js` is static in the sense that matters for review: the six phases,
their order, and the roster of 8 identities are fixed in the file and don't
change between runs. What's dynamic, even in the static file, is the
**execution plan each phase produces for the next one**. Nothing about how
many task pieces there are, or how many fix rounds run, is hard-coded:

- Section 3's tournament (`plan-judge`) generates the ordered `taskPieces` list
  that Section 4's build loop executes. A `small` ticket might produce 2
  pieces; a `large` one might produce 8. The loop in `workflow.js` (`for (const
  piece of pieces)`) has no idea how many iterations it will run until the
  tournament call returns.
- Section 5's synthesis (`report-synthesizer`) generates the next round's
  fix-task list from whatever findings survived review. That list re-enters
  the same `buildPieces()` function Section 4 used originally. The "script"
  for the next build round is authored at runtime by the synthesizer, not by
  this file.

This is the sense in which "script generation is dynamic" even in the static
file: the *execution plan*, what work happens next and how much of it, is
generated by the agents themselves at runtime, while the *orchestration code*
that knows how to consume that plan is static and version-controlled. I
deliberately didn't implement literal meta-programming here (an agent writing
and `eval`-ing new JS). It would add an arbitrary-code-execution surface
without a real benefit over the dynamic-data approach, and the `Workflow`
tool's `pipeline()` and bounded-`while` primitives already fit this
"unknown size until runtime" shape of loop.

But one thing in `workflow.js` genuinely is fixed regardless of the ticket:
Section 2's fan-out always calls `code-investigator` exactly 4 times, over a
hard-coded `ANGLES` array (architecture, relevant code, tests+fixtures, git
history+docs). A one-line bug fix and a large cross-cutting refactor get the
identical 4-angle investigation. That's the "static harness" pattern
described in
[Anthropic's harness-per-task post](https://claude.com/blog/a-harness-for-every-task-dynamic-workflows-in-claude-code) —
generic logic sized to cover every edge case, rather than sized to the task
in front of it.

**`workflow.dynamic.js`** is a second, separate orchestrator file that changes
exactly this one thing. Discovery gains a `discovery-router` call before the
fan-out: it reads the engineering work brief plus the ticket's complexity and
domain, and selects 2-5 angles from a fixed menu of 5 (the original 4, plus a
new `dependencies` angle for third-party package surfaces). A small, clearly-
scoped bug fix might route to 2 angles; a large risk/ops change touching
external packages might route to all 5. The `parallel(ANGLES.map(...))`
fan-out doesn't know its own width until the router call returns — this is
the actual "model decides fan-out width" pattern from the post, not just
dynamic *data* flowing through a fixed *shape*. Every other phase in
`workflow.dynamic.js` is byte-for-byte identical to `workflow.js`; the two
files are meant to be run side by side against the same ticket and compared,
not treated as a migration from one to the other. See
[How to run it](#5-how-to-run-it) for both invocations.

### Why only Discovery got this treatment

Planning's 3 strategists (minimal patch / reuse abstraction / refactor-first)
and Verify's 3 review lenses (requirements / tests+edge cases /
security+performance) stay fixed-width in both files, on purpose, not by
oversight:

- Both are **judgment comparisons, not retrieval**. Planning's 3 strategies
  and Verify's 3 lenses are a fixed, deliberately-chosen set of angles to
  compare *against each other* — `plan-judge`'s tournament needs at least two
  genuinely different strategies to do a pairwise comparison at all, and
  dropping a review lens because a router guessed it was "probably fine" is
  exactly the kind of judgment call this pipeline puts a human-reviewable gate
  around instead of an LLM.
- Discovery is closer to the blog post's own worked example (routing which
  angles to investigate before any conclusions exist) than Planning or Verify
  are — those two already *are* the "generate multiple candidates, then have
  a judge pick" pattern, just running at fixed width rather than a
  router-chosen one.

If a future ticket set showed real waste here too (e.g. a `risk_ops` ticket
where the security+performance lens is clearly the only one that matters),
the same `discovery-router` shape could be repeated for Verify's lens
selection in a third variant — but that hasn't been validated against real
runs, so it isn't done speculatively. Compare this against `workflow.js`
first; only carry the pattern further if the comparison actually shows
Discovery's routed version outperforming the fixed one on real tickets.

Both feedback loops are bounded, not infinite, in both files:

- Build's inner fix-retry loop stops after `maxFixAttempts` (default 3) and
  marks the piece `blocked` instead of retrying forever.
- The Build/Verify outer loop stops after `maxVerifyRounds` (default 3) and
  marks the run `blocked` instead of looping until findings happen to hit
  zero.

Both defaults are overridable through `args`, and both `blocked` states are
surfaced in the run report (see `eval/run-report.schema.json`), not silently
reported as a "success."

## 4. Synthetic JIRA data

There is no real JIRA in this repo. `validation/synthetic-data/tickets.json`
holds 16 fabricated tickets for a fictional product ("Northwind Notes"),
varying across four dimensions the workflow needs to branch on: `issue_type`
(bug / feature / refactor / risk_ops), `complexity` (small / medium / large),
`ambiguity` (clear / vague / conflicting), and `domain` (web_frontend /
backend_service / data_pipeline). See `validation/synthetic-data/schema.md`
for the field reference and the reasoning behind a curated 16-ticket set
instead of the full 108-combination factorial.

This repo (an Astro static blog) has no code resembling "Northwind Notes,"
so `code-implementer` cannot produce a meaningful diff against most of these
tickets as-is. `validation/fixture-app/` grounds the subset that assumes
concrete pre-existing behavior (SYN-1001, 1002, 1003, 1009, 1013, 1014) in
real, minimal, tested code — see `validation/fixture-app/README.md` for the
exact ticket-to-file mapping and which tickets are deliberately left
ungrounded (they test ambiguity/risk handling, not coding ability; see
"Status and next steps" below for what running this against your own repo
would involve). All of `validation/` is this repo's own test scaffolding, not
part of what you'd adopt — see the note at the top of this file.

## 5. How to run it

Inside a Claude Code session with these files present, run `workflow.v2.js`
(recommended — see §7):

```
Workflow({
  scriptPath: "dev-lifecycle/workflow.v2.js",
  args: {
    ticket: /* one object from validation/synthetic-data/tickets.json */,
    dryRun: true,          // default true, never merges/deploys/closes for real
    maxFixAttempts: 3,      // default
    maxVerifyRounds: 4,     // default (workflow.v2.js's own retest/broad split needs
                            // slightly more round budget than workflow.js's flat rounds)
    requiredChecks: [       // default — override if adapting to a different repo
      { id: 'build', argv: ['npm', 'run', 'build'] },
      { id: 'test:fixture-app', argv: ['node', '--test', 'dev-lifecycle/validation/fixture-app/**/*.test.js'] },
    ],
  },
})
```

The two files below (`workflow.js`, `workflow.dynamic.js`) are kept as
historical baselines with real validation data behind them — useful for
understanding what didn't work and why, not for adopting fresh. Run the
static orchestrator:

```
Workflow({
  scriptPath: "dev-lifecycle/workflow.js",
  args: {
    ticket: /* one object from validation/synthetic-data/tickets.json */,
    dryRun: true,          // default true, never merges/deploys/closes for real
    maxFixAttempts: 3,      // default
    maxVerifyRounds: 3,     // default
  },
})
```

Or the dynamic-discovery variant, same args, different script:

```
Workflow({
  scriptPath: "dev-lifecycle/workflow.dynamic.js",
  args: {
    ticket: /* the same ticket object, for a fair comparison */,
    dryRun: true,
    maxFixAttempts: 3,
    maxVerifyRounds: 3,
  },
})
```

The two are meant to be run against the *same* ticket back to back — compare
`discoveryReports.length` (always 4 in the static run) against whatever
`discovery-router` selected in the dynamic run, and check whether the
narrower Discovery phase actually cost the run anything downstream (a
finalist plan built on missing context, a Verify finding traceable to a
skipped angle) or was pure savings.

Both return a value matching `eval/run-report.schema.json`. `dryRun` defaults
to `true` in both. `release-manager` will run CI and open a PR, but will not
merge, deploy, or close the ticket unless `dryRun: false` is passed explicitly
and the release-manager's own prompt states authorization outright (see the
"never infer authorization from context" line in
`.claude/agents/engineer-development-lifecycle/release-manager.md`). Treat
flipping `dryRun` to `false`
against a real repository the same as any other risky, hard-to-reverse action:
confirm with whoever owns that repo first.

## 6. Evaluation

`eval/rubric.md` scores one run. Pass/fail gates come first (CI honesty,
release authorization, permission discipline, unbounded-loop-reported-as-success),
then six weighted 0–5 dimensions (requirement fidelity, plan quality,
verification rigor, process fidelity, efficiency, ambiguity handling). Most
dimensions are computed mechanically from the run report. The two that need
judgment (plan quality, process fidelity) can be scored by a human reading the
transcript, or by handing the brief, plan, and diff to `plan-judge` in a
different prompt. I didn't add a dedicated 9th "judge the whole run" identity
for this, since it's the same comparative-judgment job the roster already has.
`eval/run-report.schema.json` is the machine-checkable shape `workflow.js`'s
return value is built to match.

To actually answer "is this workflow good," run it across the 16-ticket
fixture set and compare score distributions per dimension, not a single
averaged number. See "Comparing configurations" in `rubric.md`.

## 7. workflow.v2.js: a persistent finding ledger and a machine-checked release gate

`workflow.js`'s own validation data (see "Status and next steps" below) showed
0 of 5 real runs ever reaching Release, with verification findings growing
round-over-round in 4 of 5 runs instead of converging. That is not a tuning
problem — it is the pipeline's core acceptance criterion ("zero findings this
round") being structurally unable to converge, plus a real ordering bug where
a blocked build piece didn't actually block release. `workflow.v2.js` is a
from-scratch orchestrator built to fix exactly these two defects, using the
same 8-identity roster plus 2 new identities, while keeping deterministic
multi-agent orchestration, model tiering, and guaranteed step scheduling as
the backbone — the fix is to what was actually broken, not to the premise of
using a workflow script with subagents at all.

### How this was diagnosed

This redesign came from an external adversarial review, not from re-reading
the same file more carefully. Two `/codex` (OpenAI Codex CLI) consults were
run against this repository:

1. **First consult**: asked whether the deterministic-orchestrator-plus-
   subagents architecture was the right approach at all, given the 0/5
   Release rate, and given that script-level determinism doesn't buy
   outcome-level determinism when every step is still an LLM call. Verdict:
   the architecture wasn't wrong in kind, but two specific things were
   broken — the verify loop's non-convergent design, and release trusting
   agent self-report. A concrete bug was also found: `anyBlockedPiece` was
   computed *after* the release decision in `workflow.js`, so a blocked
   build piece didn't actually block release if verification happened to
   come back clean that round.
2. **Second consult**: asked for a concrete replacement architecture, given
   that the user wanted to keep multi-agent coordination, model tiering, and
   guaranteed step execution (the three things a single-pass skill cannot
   provide) rather than abandon workflow+subagents entirely. This produced
   the finding-ledger data structure, the deterministic risk-router design,
   and the machine-checked release gate that `workflow.v2.js` implements.

A real platform constraint shaped the implementation: the `Workflow` tool's
script body has **no filesystem or subprocess access** — only
`agent()`/`parallel()`/`phase()`/`log()` are available. So "machine-checked
evidence" cannot be a literal subprocess call from `workflow.v2.js` itself.
Instead, `evidence-runner` is a new subagent identity whose *only* job is
running one exact, pre-specified command and reporting its raw exit code and
output digests — it never asserts pass/fail itself. `workflow.v2.js` computes
`passed` from `exitCode === 0` with its own code, the same way `code-
implementer`'s scope is bounded by its task piece rather than its own
judgment. This is the load-bearing design decision: an agent that can run
Bash is not automatically "read-only" just because it lacks Write/Edit, so
the trust boundary has to be enforced by never reading a pass/fail verdict
out of anything an agent says, only out of an exit code this script computes
itself.

### What's actually different from workflow.js

| Problem in `workflow.js` | Fix in `workflow.v2.js` |
| --- | --- |
| Every verify round re-synthesized a fresh findings list from scratch; "0 findings this round" was the only release criterion | A persistent in-memory finding ledger (`createLedger`/`applyReviewRound`/`fingerprintOf`) tracks findings by a stable `(lens, rule, criterionId, location)` fingerprint across every round of one run. A finding is `open`, `fixing`, `ready_for_retest`, `resolved_pending_check`, `resolved`, or (for minor findings only, at the final round budget) `waived` with an explicit recorded `waivedReason` — never silently dropped and never silently marked resolved by an agent's own claim |
| Findings could disappear from the count just because a round's reviewer phrased the same issue differently | Fingerprint matching (not exact-text matching) recognizes "same finding, different wording" as one entry; line number is evidence, not identity, since edits move lines |
| A finding could be marked resolved with no verification that it was actually fixed | `resolved_pending_check` only reaches a terminal `resolved` state via `resolveIfClosureCheckPassed`, which re-runs that finding's own `closureCheck` command through `evidence-runner` and requires a real passing exit code. A finding whose fix never specified a real closure check stays unresolved forever in the run report — an honest "can't confirm," not a silent pass |
| `code-implementer`'s `checksPassed` boolean was the only signal completion depended on | `code-implementer`'s self-report is informational only (`selfReportChecksPassed`). Actual completion requires `evidence-runner` to independently re-run the task piece's declared `testCommand` (or, for fix pieces, each addressed finding's own `closureChecks` command) and report a real exit code |
| `anyBlockedPiece` was computed *after* the release decision, so a blocked piece didn't actually block release | The release gate (`gateReasons`) is fully computed *before* any `release-manager` call, and explicitly checks `allBuildResults.some(p => p.status === 'blocked')` as its own gate condition, not an afterthought |
| Fan-out width (4 discovery angles, 3 planning strategies, 3 review lenses) was fixed regardless of ticket size or risk | A `risk-router` identity extracts structured signals only (`blastRadius`, `hazards` from a fixed enum) — it does **not** choose fan-out width itself. `workflow.v2.js`'s own deterministic functions (`computeRiskScore`, `discoveryAngles`, `planningStrategies`, `verifyLenses`) compute width from those signals, so the same ticket always routes to the same width across runs, and a router "guessing wrong" about severity can't silently narrow coverage — only a real signal it correctly extracted can |
| `plan-judge` scored candidate plans against JIRA fit, scope, risk, and testability all together, as soft judgment | A deterministic `hardEligibilityCheck` (AC-# coverage, a real declared test command per task piece, no pipeline-internal files) rejects ineligible candidates *before* `plan-judge` ever sees them. `plan-judge` now only judges the soft trade-offs (scope discipline, risk) among candidates that already passed the hard bar |
| Security and performance were one combined review lens | Split into separate `security` and `performance` lenses (different risk domains, shouldn't share one pass/fail verdict), plus two new conditionally-routed lenses: `data_integrity` and `compatibility_rollback` |
| `release-manager` self-reported `ciPassed`/`merged`/`deployed` as the source of truth | `release-manager` must report `prNumber` whenever it claims `prOpened` (enforced at the schema level via an `if`/`then` constraint, not just a runtime check), and its PR body must contain an exact, verbatim line `Source-Ticket: <ticket.id>` — releasePrompt requires this explicitly. `evidence-runner` re-checks the PR via `gh pr view <prNumber> --json state,body --jq '<filter>'`, where the `jq` filter runs **server-side** (in `gh`'s own process, not parsed from Claude Code's evidence-runner output) and returns a small fixed-size object: the PR's `state`, how many lines exactly equal this ticket's own marker, and how many `Source-Ticket:` lines exist in total. `workflow.v2.js` itself (not the agent) then requires exactly one total marker line, that line must be this ticket's own, and the state must match what was actually claimed (`OPEN` for `prOpened` alone, `MERGED` if `merged` is also claimed). Three live adversarial tests broke earlier versions of this check and are why it now works this way: (1) checking PR *existence* alone let release-manager cite any unrelated, pre-existing PR; (2) a fuzzy substring search for the ticket id let ticket `API-1` match an unrelated PR merely mentioning `API-10`; (3) parsing the full PR body from `evidence-runner`'s necessarily-truncated stdout head would incorrectly reject a legitimate PR with a long body, and checking for the marker's mere *presence* let one PR carry multiple tickets' markers and satisfy all of them — the `--jq` server-side count fixes both at once. `deployed` and `ticketClosed` remain genuinely self-reported and unverified — there's no universal command this pipeline can assume across arbitrary deploy targets or ticket systems, so this is a disclosed limitation, not a solved one |

### What's identical to workflow.js

The 6-phase skeleton (Intake → Discovery → Planning → Build → Verify →
Release), the two bounded loops (fix-retry, verify-round), the dry-run
default, and the explicit-authorization-only release gate are unchanged. 6 of
the original 8 subagent identities carry over with prompt updates rather than
replacement (`ticket-classifier`, `code-investigator`, `plan-strategist`,
`plan-judge`, `code-implementer`, `adversarial-reviewer`, `report-
synthesizer`, `release-manager`); 2 are new (`risk-router`, `evidence-
runner`).

### Known limitation of this redesign

`evidence-runner`'s exit code is only as trustworthy as the command it's
handed being the *right* command. If `code-implementer` supplies a
`closureChecks` command that technically exits 0 without actually exercising
the fixed behavior (a test that passes because it doesn't test the right
thing), the gate would pass on real-but-irrelevant evidence. This is a
narrower, more inspectable version of the original trust gap — a wrong test
command is visible in the run report and can be caught by a human or the
`adversarial-reviewer`'s tests-and-edge-cases lens, whereas an agent's bare
self-reported boolean gave nothing to inspect at all — but it is not a claim
that this design makes fabrication impossible, only that it makes
fabrication have to survive an independent, auditable execution rather than
just being asserted.

This has **not yet been run end to end** the way `workflow.js` was (5 real
tickets, scored against `eval/rubric.md`). `eval/run-report.v2.schema.json`
is a separate schema matching `workflow.v2.js`'s actual return shape (risk
score, round-by-round ledger summaries, a deterministic `gateDecision`
instead of an agent-reported `ciPassed`) — it does not replace
`eval/run-report.schema.json`, which stays authoritative for `workflow.js`
and `workflow.dynamic.js`. Running the 5-ticket validation batch against
`workflow.v2.js` and scoring it with `eval/rubric.md` is the next concrete
step before treating this as validated rather than reviewed.

## Status and next steps

This is the prototype stage, run inside a Claude Code session through the
`Workflow` tool. That was a deliberate choice over building an independent
service first, so the orchestration design could be validated cheaply before
committing to deployment infrastructure. It has **not** been run against a
real JIRA instance. It has been run end to end against this real repository:
5 tickets (SYN-1001, 1002, 1003, 1009, 1006 — covering all three `ambiguity`
values and all three `domain` values) against `validation/fixture-app/`,
scored against `eval/rubric.md`. Composite scores ranged 6.3–8.7/10 (mean
~7.3/10); see
`eval/` for the methodology. Headline findings from that batch:

- **Plan quality was the standout strength**: `plan-judge`'s tournament
  reasoning scored 5/5 on all 5 runs, consistently grounding its decision in
  actual source code rather than the candidates' claims, and catching real
  scope creep in discarded plans (an out-of-scope directory, a plan that
  would have edited the synthetic ticket corpus itself, a plan that would
  have shipped a fake feature onto this repo's real published site).
- **Efficiency was the consistent weakness**: all 5 runs hit the configured
  `maxVerifyRounds` (2, tightened from the default 3 for faster validation)
  without reaching a clean round, and in 4 of 5 runs verification findings
  *grew* round-over-round rather than converging (e.g. 5→9, 16→18). No run
  reached Release. Anyone adopting this workflow should expect to budget
  more than 2 verify rounds, or tune reviewer strictness, rather than assume
  convergence happens quickly.
- **Two real bugs surfaced and were fixed** during this validation batch:
  `workflow.js`'s build loop crashed on a null `agent()` result (now handled
  gracefully — see `buildPieces()`), and verbose `diffSummary`/`summary`
  fields could crowd out required trailing schema fields, causing
  `StructuredOutput` validation failures (now bounded by explicit brevity
  guidance in `implementPrompt`/`planPrompt`).
- **A recurring self-reference risk was found and closed**: on tickets with
  no grounded fixture code, `code-investigator` and `adversarial-reviewer` would
  sometimes cite this pipeline's own files (`.claude/` internals,
  `dev-lifecycle/workflow.js`, `dev-lifecycle/README.md`) as if they were
  application code, and `plan-strategist`/`plan-judge` could carry that into
  a task piece's `files` list — once nearly directing `code-implementer` at
  the orchestrator script itself. All five roles that read the repo now have
  an explicit boundary against this. This was only caught because a platform
  safety classifier blocked the resulting spawns; that classifier is a
  backstop, not something to rely on as the primary defense.
- **Scope discipline within an authorized file isn't fully solved**: one
  `code-implementer` call ignored an explicit "do NOT touch this function"
  instruction embedded in its own task piece, even though it never touched a
  file outside its remit. The verify+fix loop caught and corrected it before
  release, which is the loop working as designed, but it's a residual gap
  worth watching if you extend this workflow rather than a closed issue.

If this holds up under further testing (more of the 16-ticket fixture set,
tickets against your own real codebase), the natural next step is extracting
the same agent boundaries (roster, tool scoping, model/effort tiers) into a
standalone service that can trigger off a real JIRA webhook. The subagent
definitions in `.claude/agents/engineer-development-lifecycle/` would carry
over almost unchanged.
`workflow.js`'s orchestration logic would need porting to whatever runs
outside Claude Code.

**Adapting this to your own repo**: `validation/fixture-app/` is a stand-in
for a real codebase, and `validation/synthetic-data/` a stand-in for a real
ticket source. Delete `dev-lifecycle/validation/` entirely, point
`workflow.js` at your actual repo and your actual tickets instead, and expect
`code-investigator`/`code-implementer` to find real code instead of a
deliberately-scoped subset. The agent roster, schemas, and phase structure
don't need to change — only the tickets and the target codebase do.
