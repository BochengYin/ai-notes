---
title: Engineer Development Lifecycle
summary: A ten-agent workflow that takes a JIRA ticket through classification, research, planning, implementation, and adversarial review. Built to test whether graph engineering holds up on a real coding task, then run against real code until it broke. Every crash had a different cause, the release gate turned out to be measuring the wrong thing entirely, and the fix cut token spend on one ticket by 80 percent.
status: active
tags:
  - agents
  - orchestration
  - claude-code
  - workflow
  - evaluation
updated: 2026-08-01
---

# Engineer Development Lifecycle

## The question

Can a multi-agent workflow take a JIRA-style ticket through an entire
engineering lifecycle, from classification to an open pull request, with enough
discipline that a person only has to review the result?

That question has two halves that are easy to conflate. The first is whether
the orchestration works at all: do the agents coordinate, does the pipeline
finish, does it crash. The second is whether it should be trusted with the
result: does "the pipeline says it's done" mean the ticket is actually
satisfied. Most of what follows came out of discovering that those are separate
problems, and that solving the first one well can make the second one worse.

The implementation lives in `dev-lifecycle/workflow.v2.js`, with the ten agent
identities in `.claude/agents/engineer-development-lifecycle/`.

## The design

Five stages, mapped onto six workflow patterns Anthropic documents for dynamic
workflows in Claude Code. The patterns came first and the pipeline was built to
instantiate them, rather than the mapping being found afterwards.

<figure>
  <a href="../../images/ai-engineering/edl-six-patterns-static.jpg" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/edl-six-patterns-static.jpg" alt="The Engineer Development Lifecycle diagram: six workflow patterns embedded in one end-to-end coding workflow. Stage 1, JIRA Intake (classify-and-act), routes an issue by work type into a bug, feature, refactor, or risk/ops path, producing an engineering work brief. Stage 2, Codebase Discovery (fanout-and-synthesize), fans out to four research angles (architecture, relevant code, tests and fixtures, git history and docs) that merge into a repository context. Stage 3, Planning (generate-and-filter, tournament), generates three candidate plans, filters to two finalists, and runs a pairwise comparison to produce a selected plan and ordered task pieces. Stage 4, Build Each Task Piece (loop-until-done), writes code, runs targeted unit tests, lint and type checks, and regression tests in parallel, loops back to fix on failure, and loops to the next piece on success, until a completed change set exists. Stage 5, Verify and Release (adversarial verification), runs a requirements reviewer, a tests and edge cases reviewer, and a security and performance reviewer in parallel, synthesizes findings, and either adds a fix task looping back to Stage 4 or proceeds through full CI, opens a PR, and merges, deploys, and closes the JIRA ticket." />
  </a>
  <figcaption>Click to open the full-size version. The four research angles and three candidate plans shown here are the fixed baseline; the current version computes both counts from risk signals instead.</figcaption>
</figure>

The stage-to-pattern mapping:

1. **JIRA Intake** is classify-and-act.
2. **Codebase Discovery** is fanout-and-synthesize.
3. **Planning** is generate-and-filter followed by tournament.
4. **Build Each Task Piece** is loop-until-done.
5. **Verify and Release** is adversarial verification.

All six named patterns, across one five-stage pipeline.

<figure>
  <img src="../../images/ai-engineering/anthropic-six-workflow-patterns.jpg" alt="Anthropic's six workflow patterns for dynamic workflows in Claude Code. 1. Classify-And-Act: a classifier routes a task to one of several agents. 2. Fanout-And-Synthesize: a task splits across several agents whose outputs are synthesized into one result. 3. Adversarial Verification: a worker's output is checked by several independent verifiers. 4. Generate-And-Filter: several generators produce ideas, which pass through a filter (rubric plus dedupe) that keeps the best and discards the rest. 5. Tournament: several attempts are pairwise-judged in a bracket down to one final winner. 6. Loop Until Done: an agent checks for new findings and spawns another pass if yes, or stops if no." />
  <figcaption>Source: Anthropic, <a href="https://claude.com/blog/a-harness-for-every-task-dynamic-workflows-in-claude-code" target="_blank" rel="noopener">A Harness for Every Task: Dynamic Workflows in Claude Code</a>.</figcaption>
</figure>

### Model tier per agent

- **Haiku**, for bounded or mechanical work: `code-investigator` (one research
  angle), `release-manager` (executing an already-approved change set),
  `risk-router` (extracting structured signals), `evidence-runner` (running one
  pre-specified command).
- **Sonnet**, the default for work needing real reasoning: `ticket-classifier`,
  `plan-strategist`, `report-synthesizer`, `code-implementer`,
  `adversarial-reviewer` (escalated to Opus for its security lens).
- **Opus**, for the single highest-stakes decision: `plan-judge`, which picks
  which plan gets built.

Ten agents, three tiers, assigned by what each step requires rather than
defaulting everything to the strongest model. Worth being honest that this is
my own judgment about where the stakes sit, not a documented convention and not
something I A/B tested per step. `plan-judge` on Opus and `code-implementer` on
Sonnet is a starting point, not a settled result.

### The shape of each stage

Three questions distinguish one stage's structure from another's: does
execution split into more than one next step, do the splits run at the same
time, does execution ever return to something it already did.

| Stage | Branches? | Parallel? | Cycles? | Shape |
|---|---|---|---|---|
| 1. JIRA Intake | Yes | No | No | Routing |
| 2. Codebase Discovery | Yes | Yes | No | Orchestrator-workers |
| 3. Planning | Yes | Yes | No | Orchestrator-workers (generate-and-filter) |
| 4. Build Each Task Piece | Yes | Yes | Yes | State machine with retry |
| 5. Verify + Release | Yes | Yes | Yes | State machine with retry |

Stage 4 is where all three answers turn yes at once.

<figure>
  <a href="../../images/ai-engineering/lifecycle-stage4.png" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/lifecycle-stage4-inline.gif" alt="A single dot travels from Take next task piece to Write code, splits into three dots that each visit a parallel check (unit tests, lint, regression), then merges back into one dot at Piece checks pass?, continuing to Mark piece complete and on toward Completed change set. Two dashed loop-back paths are also visible: a short one from the checks-pass decision back to Write code, and a longer one from More task pieces? back to Take next task piece." />
  </a>
  <figcaption>Click to open the full-size version.</figcaption>
</figure>

### Two design rules that carried most of the weight

**No agent decides how much scrutiny its own ticket gets.** `risk-router`
reports raw signals: blast radius, and hazard tags from a fixed list. Plain
functions in the orchestrating script convert those into counts. Comparing two
tickets from the same batch:

- SYN-1013 (risk score 0): two discovery angles, two review lenses.
- SYN-1009 (risk score 8): five discovery angles, three planning strategies,
  six review lenses.

An agent can be wrong about a signal and still cannot widen or narrow its own
coverage.

**An agent's claim that its checks passed is not evidence.** `code-implementer`
self-reports, and that report is informational only. A separate
`evidence-runner` runs one exact pre-specified command and reports its raw exit
code without judging it. The orchestrating script computes
`passed = exitCode === 0` in its own code. `evidence-runner` cannot produce a
pass by reinterpreting a failure, because it is never asked whether the result
counts.

### The finding ledger

Verification runs in rounds, so a problem reported in round one has to still be
recognisable as the same problem in round three. Findings live in a persistent
ledger, each identified by a fingerprint of four parts: the review lens, the
rule, the criterion id, and the location with any trailing line number
stripped, since line numbers move on every unrelated edit.

Each entry carries a state, and those states are what the loop reads to decide
what happens next:

| State | Meaning |
| --- | --- |
| `open` | Reported, not yet fixed |
| `fixing` | A fix task is running for it |
| `ready_for_retest` | Fixed, and its own closure check passed by real exit code. Waiting for a reviewer to look again |
| `resolved_pending_check` | A reviewer stopped reporting it, but its closure check has not run yet |
| `resolved` | Closure check passed. Done |
| `waived` | Consciously set aside, with a recorded reason |

Only `open` entries generate fix tasks. Only a passing closure check moves
something to `resolved`. The release gate refuses to proceed while anything
actionable sits in a non-terminal state.

Three of the failures below are this table failing to be closed under its own
transitions: a state that nothing could leave, a state that nothing could
enter, and a state every finding reached at once with no round left to clear
it.

## How the experiment is set up

Real orchestration against real code, because the interesting failures do not
appear in mocks.

- **`dev-lifecycle/validation/fixture-app/`** is a small real Node.js codebase
  standing in for a product: a date picker, an API server with rate limiting,
  three ETL jobs, a note model. Tests run under `node --test`.
- **Sixteen synthetic tickets** in
  `dev-lifecycle/validation/synthetic-data/tickets.json`, spanning work type
  (bug, feature, refactor, risk/ops), complexity, and ambiguity (clear, vague,
  conflicting). Six have fixture code behind them. The other ten deliberately
  do not, so they exercise how the pipeline handles a request with nothing real
  to build against.
- **A committed baseline** so every run starts from the same tree:
  `git checkout <baseline> -- dev-lifecycle/validation/fixture-app/`.
- **Twelve regression tests** that execute the real `workflow.v2.js` source
  with a mocked `agent()`, so orchestration logic can be checked in seconds
  without spending a real run. Every one of them fails against a reverted copy
  of the fix it covers, which is the part that makes them worth having.

The two layers catch different things. The mocked tests catch "did I break the
orchestrator's own logic." Only a real run catches "does a real model actually
comply with the interface I wrote for it." Every crash below came from the
second layer, and none would have been caught by the first.

## What went wrong

### The length caps caused the crashes they were added to prevent

Each subagent returns structured data through a `StructuredOutput` tool call
that has to validate against a JSON Schema. Failed validation sends the error
back for another attempt, five times, and the fifth failure throws and ends the
run.

Early crashes correlated with long free-text fields, so `maxLength` went onto
those fields. That was a guess wearing a fix's clothing, and it inverted.

Three consecutive runs died on a single 400-character cap on one field. The
clearest one measured a first attempt of 1572 characters and a fifth of 425,
each attempt shorter than the last. The model understood the constraint and was
closing on it. It ran out of retry budget 25 characters short of passing, and
the run died.

The mechanism: a `maxLength` violation is enforced by client-side validation
running before the orchestrator sees the value. The over-length text is not
clipped. It is rejected, and the rejection costs one of five attempts.

The same thing happened on other fields.

- Array items in the repository-context schema were capped first at 200, then
  400. A run died under 200 where every attempt was one to four items a handful
  of characters over, all of it well-formed content.
- `diffSummary` was capped at 800. Measuring all 124 real attempts at that
  field across eight runs gives a maximum of 2758, a p99 of 2252, and a p90 of
  1631. The cap sat below the field's normal output.

Two successive guesses at the same field, both wrong in the same direction, is
the part worth keeping. Once measured, every cap was too tight.

### Retries share one conversation

Reading the failing agents' transcripts answered a question nobody had asked:
does a retry start clean, or does it keep the failure?

It keeps it. In one 24-message transcript the five `StructuredOutput` attempts
sit at message indices 13, 15, 17, 19 and 22, each followed by a tool result
carrying the validation error. In another, every attempt's `parentUuid` points
at the message immediately before it. Both are a single linear chain.

So on attempt five, the model's context holds four of its own rejected outputs
and four validation errors. The retry budget is one increasingly polluted
conversation.

This reframes what a cap costs. A rejection does not only consume an attempt.
It adds a failed example to the context the next attempt is generated from.

### The vendor's real fix exists and is unreachable from this harness

Anthropic's documented answer to malformed tool calls is decode-time schema
enforcement: `strict: true` on a tool definition constrains token sampling to a
compiled grammar so schema-invalid output becomes structurally impossible. The
[strict tool use docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/strict-tool-use)
say "No need to validate and retry tool calls" and name one of these exact
failures: "Without strict mode, Claude might return incompatible types (`"2"`
instead of `2`) or omit required fields."

Whether it was reachable from `agent({schema})` was worth probing rather than
researching further. Three probes:

1. A schema carrying `maxLength` was accepted and returned normally. Under real
   grammar-constrained sampling, `maxLength` is outside the supported subset and
   returns HTTP 400. Acceptance means no grammar is being compiled.
2. `strict: true` inside the schema was rejected:
   `agent({schema}) received an invalid JSON Schema: strict mode: unknown keyword: "strict"`.
3. `strict: true` as an `agent()` option was rejected identically.

The error text in probes 2 and 3 rewards a close read. That "strict mode" is
Ajv's own strict-schema-validation setting complaining about an unrecognized
keyword, with no relation to Anthropic's strict tool use. The harness hands the
schema to Ajv and validates client-side, which is the same conclusion probe 1
reaches from the other direction.

Two further constraints matter for anyone who can reach strict mode. It would
not have fixed all of these crashes: two of three observed shapes become
unrepresentable, but a literal `</diffSummary><parameter name=...>` inside a
string value is valid JSON and no grammar excludes it. And enabling it would
reject these schemas outright, since `minLength`, `maxLength` and numeric
bounds are unsupported in the strict subset. Anthropic's documented remedy for
a constraint the decoder cannot enforce is to state it in the field
`description`, which is what this pipeline now does, arrived at the slow way.

### What replaced the caps

Length is guidance in each schema's `description`, and the orchestrator clips
on read. One limit of 4000 characters sits above every length measured across
the batch, so it works as a fuse rather than a budget.

The bloat those caps were meant to prevent lived somewhere else entirely, and
it was structural:

- `changeSet` grew by `concat` every verify round and was never pruned.
- Each entry carried `evidence` and `closureCheckResults`, both embedding
  `evidence-runner`'s `stdoutHead` and `stderrHead`, which that identity is
  instructed to fill with 40 verbatim lines of build or test output.
- The whole array was pretty-printed into every reviewer prompt, up to six
  lenses across four rounds, then again at release.

By the last round each of six reviewer prompts carried every fix piece from
every earlier round with all of its raw failure output attached. The fix is a
projection keeping the verdict (which check, what exit code, pass or fail) and
dropping the output text. I did not measure before-and-after prompt sizes, so
treat the magnitude as an estimate; the reasoning is that a field cap bounds one
string once, while this payload was tens of lines per check, times the checks in
every piece, times 24 reviewer calls.

### The bugs that mattered were missing interface information

Two review passes turned up more than a dozen interface defects. A sample:

- `code-investigator` supported a `dependencies` research angle in the
  orchestrator's code, but the angle was absent from the agent's own frontmatter
  description and its system prompt.
- `plan-strategist`'s only worked example taught the test command as a single
  string, while the schema requires an argv array. A string fails the
  eligibility check. If all three strategy agents wrote one, planning would have
  nothing eligible and the run would stop there.
- `plan-judge` was instructed to produce an ordered `taskPieces` list. The
  tournament schema deliberately has no field for it, because letting the judge
  rewrite task pieces would let a rejected plan reacquire a hard-eligibility
  violation after clearing it.
- `adversarial-reviewer` was never told `criteriaStatus` exists, though the
  orchestrator mints a blocker finding for every acceptance criterion missing
  from it. An incomplete list manufactures blockers no implementer can act on.
- `release-manager`'s mandatory first step was to confirm the PR's head commit
  against the snapshot the gate evaluated. The release prompt passes no commit
  SHA, so the step could not be performed, and the agent was told to stop when
  it could not confirm.

None of these are reasoning failures. A stronger model makes the same mistakes,
because the information needed to avoid them was absent from the prompt. This is
the concrete argument for why quality-first does not reduce to running the most
capable model everywhere: the floor is set by whether each agent's interface is
complete and internally consistent.

### A synthetic file path deadlocked the verify loop

Requirements findings are minted with a location of the form
`acceptance-criteria:AC-2`, since an unmet criterion has no single file. A fix
piece derives its file list by stripping a trailing `:<digits>` suffix. The
suffix here is not numeric, so nothing was stripped and the fix piece received
`files: ['acceptance-criteria:AC-2']`.

`code-implementer` is instructed to write nothing outside its files list and to
report a failure when a task piece's premise does not match the codebase. Both
instructions are correct. Together with a nonexistent path they guarantee the
piece blocks, the finding stays in `fixing` forever, and the gate can never
pass. Verified by reverting the fix and watching the prompt reappear:
`Files likely involved: ["acceptance-criteria:AC-2"]`.

Two individually reasonable decisions produced a deadlock at their seam.

### A blocked fix piece stranded its findings permanently

When a fix piece blocked, its findings stayed in the `fixing` state, on the
reasoning that a failed fix should not be quietly recycled. That turned out to
be a dead end with no exit:

- New fix pieces are generated only from `open`.
- A reappearing finding is explicitly not reset out of `fixing`.
- Only `open` and `ready_for_retest` can reach a resolved state.
- The gate counts `fixing` as non-terminal.

One blocked piece in round 1 therefore made the run unpassable, and the
remaining rounds were spent unable to touch the thing blocking them. One ticket
lost four findings across two blocked pieces this way, and the reverted-copy
test shows it plainly: only round 1 ever generated a fix piece, and rounds two
through four ran to no effect.

`MAX_FIX_ATTEMPTS` bounds retries within one piece. The verify loop has its own
separate round budget, and a finding that defeated one fix piece deserves the
remaining rounds. A blocked piece now returns its findings to `open` and records
how many pieces have been spent on them.

### The verify loop could not confirm its own last round

Three runs ended with every non-terminal finding in `ready_for_retest` and none
in `open` or `fixing`. That state means the fix landed and its closure check
already passed by real exit code. All that was missing was one review round
declining to reproduce it.

Raising the round budget does not fix this. Every round may apply fixes, a fix
that changes files clears lens coverage, and the gate requires every lens to
have reported since the last code change. So the last round's fixes are
structurally unconfirmable, and a larger budget just relocates the same wall.

The fix is one fix-free confirmation round after the budget is exhausted, when
retest confirmation is the only thing outstanding. It cannot introduce a fix, so
it cannot re-invalidate lens coverage, which is what makes it terminate. It
either resolves the findings or reproduces them honestly.

It earned its place on the hardest ticket in the batch. SYN-1009 (risk score 8,
conflicting acceptance criteria) went 2, 2, 1, 1, 0 across five rounds, with the
zero landing on the confirmation round.

### The gate was measuring the wrong thing

This is the finding I would keep if I had to discard the rest, and I did not see
it until the person I was building this with pointed at the assumption
underneath it.

Every metric above treats a reviewer's finding as work to be done. That
assumption made the release gate require an empty finding ledger, which made the
fix loop chase every finding any reviewer raised.

What that produced across five runs:

| Ticket | Acceptance criteria | All met by | Rounds run | Findings | AC-linked |
| --- | --- | --- | --- | --- | --- |
| SYN-1002 | 4 | round 1 | 4 | 53 | 0 |
| SYN-1001 | 2 | round 1 | 4 | 12 | 1 |
| SYN-1013 | 2 | round 1 | 4 | 12 | 0 |
| SYN-1003 | 3 | round 1 | 4 | 27 | 1 |
| SYN-1014 | 3 | never | 4 | 19 | 1 |

Four of five tickets satisfied every acceptance criterion in round one. They
then ran three more rounds and produced 123 findings between them, three of
which were tied to an acceptance criterion. Pulling all 58 findings SYN-1002's
reviewers reported: none carried a `criterionId` at all. By lens, 24 came from
data integrity and 15 from security. The requirements lens, the one that checks
the ticket, reported 2 findings and marked all four criteria met in every round.

The self-feeding part is what makes this more than wasted spend. Most of those
findings describe code that earlier fixes **in the same run** had introduced:

- a legacy-key backfill reopening a collision an earlier piece had closed
- a deferred-persist change swallowing errors it previously propagated
- a schema-version guard covering the read path but not the write path
- an untested sanitizer added by round three's own fix

All three of that run's blocker-severity findings were about machinery the loop
itself built. The ticket asked for per-key rate limiting with a default of 120
per minute, a 429 with `Retry-After`, per-key config, and survival across
restart. Rounds two through four worked on persistence error latching, orphaned
temp files, schema version guards, a backfill walking sixty past windows,
uid-scoped temp directories, and defending an in-memory Redis stand-in inside a
test fixture against maliciously planted negative counters.

Each fix adds real surface area. The next round's reviewers correctly flag it.
The loop never runs out of work, and the code drifts further from the ticket
with every round that "succeeds."

**The reviewers were not malfunctioning.** Those observations are largely
accurate and some are genuinely valuable. The defect was treating "a reviewer
noticed something" as equivalent to "the pipeline must change code."

The policy now separates the two:

- **Actionable**, allowed to drive the fix loop: findings tied to an acceptance
  criterion, plus anything at blocker severity.
- **Advisory**, recorded and reported and never auto-fixed: everything else.

Regressions stay out of reviewer judgment. A change that breaks a
previously-passing test surfaces as a failed build piece or a failed required
check at release, both from real exit codes rather than an opinion about
severity.

Advisory findings go into the run report with description, location, lens and
severity, because the point is for a person to read them and decide whether any
deserves its own ticket. The pipeline's job ends when the ticket's own criteria
are met and the evidence confirms it.

One consequence stated plainly, since it is the honest cost: a real defect at
major severity, in code the ticket never asked about, now ships in the report
instead of getting fixed. That is the intended trade. The alternative, measured
above, is a loop that edits indefinitely and drifts further from what was
requested.

### The same mistake, one level down

Splitting actionable from advisory keyed on `!!f.criterionId`. That was too
loose, and the next run showed why: a requirements reviewer attaches a criterion
id to its own commentary. Two findings blocked a run:

- `criterion-cannot-be-closed-in-loop`, minor severity
- `fix-addresses-adjacent-not-literal-bug`, minor severity

Both are the reviewer editorializing about the process. Reviewers also invent
rule names containing the string "acceptance-criterion"
(`untestable-acceptance-criterion`, `unverifiable-acceptance-criterion-half`),
so matching on the rule name is no safer.

This is the same error the policy change was meant to correct, relocated:
treating "a reviewer mentioned an acceptance criterion" as "the criterion is
unmet."

Actionability now keys on `acGate`, a flag set only where the orchestrator mints
a finding from the requirements reviewer's structured `criteriaStatus`. Reviewer
free-text findings never carry it. Re-running the same ticket: 45 agents, 5
rounds, not converged, blocked became 29 agents, 3 rounds, converged, gate
passed.

### The release agent deleted the definitions that make the pipeline exist

`release-manager` is the only identity that legitimately needs git write access,
since opening a pull request requires committing and pushing. Two runs showed
how wide that door is.

On the first, with the gate passed, it committed directly onto the caller's
active working branch and pushed. The commit contents were clean, only the two
files the ticket touched. Its identity file simply never said to create a
branch, so it used whatever was checked out.

On the next run it decided it needed a clean tree first:

```
git checkout main && git pull origin main
git stash -u
git checkout main && git checkout -b 20260731.syn-1001.edl
```

Three separate failures came out of those three lines:

1. **`git stash -u` swept every untracked file in the repository.** Thirty-eight
   files: this site's drafts and its 24 images, the workflow's own README, the
   evaluation schemas, the sixteen synthetic tickets, two earlier orchestrator
   versions. All recoverable, because `-u` stores untracked files in the stash's
   third parent, but recoverable is not the same as safe, and
   `git show stash@{0}:path` does not find them, which is where I first looked.
2. **Branching from `main` produced a branch predating the code under test.**
   The fixture app was added after `main`'s tip.
3. **The agent definitions vanished, and with them the pipeline's ability to run
   at all.** `.claude/agents/engineer-development-lifecycle/*.md` is tracked on
   the feature branch and absent from `main`, so checking out `main` deleted all
   eleven files. Claude Code loads its subagent registry at session start and
   does not rescan, so every custom agent type stayed unregistered even after
   the files were restored. A probe confirmed it: `ticket-classifier`,
   `risk-router` and `evidence-runner` all returned
   `agent type '<name>' not found`.

The third is the one worth carrying forward. It does not announce itself as data
loss. It surfaces as a run dying in four seconds with a confusing message about
intake being blocked, several steps removed from the git command that caused it.
An agent with repository write access can delete the definitions that constitute
the system it is part of, and the failure lands somewhere that looks unrelated.

The fix is a prohibition list rather than a principle, because the principle
("only touch your own files") had already been stated and was not enough.
`release-manager` may create a branch from the current commit and stage its own
files, and is forbidden from `git stash` in any form, `git clean`, checking out
or pulling any other branch, and anything that rewrites history. The reasoning
is spelled out in the identity file: the working tree it receives already
contains the change set, so there is nothing to prepare, and unrelated dirty
files are not its to clear.

The same run tried `gh auth status --show-token` while diagnosing an
authentication failure. A policy classifier blocked it before it executed, no
token literal appears in any transcript, and the keyring token was already
invalid. Forbidden outright now, along with an instruction that broken auth is a
finished diagnosis to report rather than a problem to work around.

Both fixes held. The four runs after them each branched correctly from the
current commit and chained cleanly, touching nothing outside their own files.

## Results

Seven runs under the corrected gate policy. Wall-clock and token figures are
from each run's own usage record.

| Ticket | Config | Agents | Wall | Rounds | Converged | Advisory | Gate |
| --- | --- | --- | --- | --- | --- | --- | --- |
| SYN-1002 | real identities | 27 | 40m | 1 | yes | 7 | **passed** |
| SYN-1001 | real identities | 29 | 29m | 3 | yes | 15 | **passed** |
| SYN-1013 | inlined | 21 | 26m | 1 | yes | 2 | blocked |
| SYN-1003 | inlined | 27 | 24m | 1 | yes | 7 | **passed** |
| SYN-1014 | inlined | 45 | 35m | 4 | no | 7 | blocked |
| SYN-1009 | inlined | 65 | 41m | 5 | yes | 63 | **passed** |
| SYN-1006 | inlined | 41 | 33m | 2 | yes | 30 | **passed** |

Five of seven passed the gate, six of seven converged. Under the previous
policy: zero of five passed, one of five converged.

### Cost, same ticket, both policies

| Ticket | Old policy | New policy | Token change |
| --- | --- | --- | --- |
| SYN-1002 | 2.8h / 150 agents / 5.68M | 40m / 27 agents / 1.11M | **-80%** |
| SYN-1003 | 1.3h / 92 agents / 2.94M | 24m / 27 agents / 1.29M | **-56%** |
| SYN-1013 | 35m / 60 agents / 1.59M | 26m / 21 agents / 0.89M | **-44%** |
| SYN-1001 | 36m / 52 agents / 1.52M | 29m / 29 agents / 0.92M | **-39%** |

Cost tracks the computed risk score, which is the deterministic fan-out doing
its job rather than random variation: SYN-1013 (risk 0) spent 0.89M tokens,
SYN-1003 (risk 4) 1.29M, SYN-1006 (risk 7) 1.95M, SYN-1009 (risk 8) 3.28M.

### The two blocks were correct refusals

**SYN-1013** blocked because a build piece declared a test command that cannot
execute: `node --test <dir>/` fails on Node v23 before running anything. The
eligibility check verifies that `testCommandArgv` is a non-empty array and
nothing more.

**SYN-1014** blocked on an acceptance criterion the codebase cannot satisfy.
AC-1 asks that right-clicking a note shows a Duplicate option, and the fixture
has no DOM and no event handling. SYN-1001 hit the same shape: its AC-1 asks
that changing the year never renders an incorrect month grid, a render-frame
guarantee in a fixture with no rendering layer.

Both times `plan-judge` identified the situation unprompted rather than letting
a plan claim the criterion was met. From the SYN-1014 tournament:

> The honest state of this codebase is that AC-1 is not verifiable at the model
> layer, and paying invented surface area plus an unaddressed state hazard for a
> self-confirming assertion is a bad trade. Verifiability theater does not
> outweigh a real correctness guard.

It rejected the plan that would have covered AC-1 with a test asserting that a
hardcoded metadata array contains the string 'Duplicate', a test that verifies
the fixture it just wrote.

## Caveats

**The last five runs used a different configuration.** After the git incident
destroyed the agent registry mid-session, the remaining tickets ran with each
identity's system prompt inlined into a `general-purpose` agent. Model and
effort per identity are preserved; the `tools:` frontmatter is not. Under real
identities, `adversarial-reviewer`, `plan-judge`, `plan-strategist` and
`code-investigator` cannot call Write or Edit at all, so a reviewer that tries
to patch what it found gets a failed tool call regardless of its prompt. Inlined,
that separation drops from an enforced property to an instruction. An integrity
check on one inlined run found only `code-implementer` calling write tools, but
one run is evidence, not proof. The two configurations should not be presented
as one dataset.

**No run has opened a pull request.** The `gh` keyring token on this machine is
invalid, so every release step stops at the same place. "Gate passed" is the
meaningful signal in the table above; everything downstream of it is untested
end to end.

**Four known gaps in the deterministic filter**, three of them reported by
`plan-judge` while operating inside the gate it was flagging:

1. Declared test commands are checked for shape, not for whether they run.
2. Acceptance-criterion coverage is checked declaratively. A task piece listing
   `AC-1` counts as covering it, even when every assertion the piece declares is
   about something else. `plan-judge` caught exactly this: "TP-1 claims AC-1 but
   every assertion it declares is about duplication fidelity, nothing
   menu-shaped."
3. `npm run build` is accepted as a real test command, though it is
   `astro check && astro build` and catches type errors rather than behavior.
4. Scope checking does not encode documented scoping holds. SYN-1006 crossed a
   hold written into its own scoping request.

**A ticket with no fixture code targets whatever real code it can find.**
SYN-1006 has no fixture by design, so the agents wrote into the actual Astro
site: a notifications page, seed data, a client script, tests, and edits to the
layout and stylesheet. Committed to its own branch and not merged, but worth
knowing before pointing this at a repository that matters.

## Open questions

- Does memoizing evidence checks per normalized command materially cut wall
  clock? Of 46 build-loop evidence calls in one run, only 37 were distinct
  commands, and the same suite ran five times under an absolute path plus four
  more under a relative one.
- What actually causes literal tool-call syntax to appear inside a string value?
  A dedicated research pass across five angles fetched 21 sources and
  adversarially verified 25 claims; two angles produced nothing that survived,
  including this one. My hypothesis is that retaining failed attempts in context
  leads the model to imitate its own half-structured output, which would explain
  why the leakage appears on later attempts. That is induction from eight runs
  with no independent evidence behind it.
- Does `input_examples`, which Anthropic documents for exactly the gap JSON
  Schema cannot express, reach through `agent({schema})`? Untested.
- Would semantic acceptance-criterion coverage work through mutation testing
  (break the AC-relevant code, confirm the piece's test goes red), or is
  assertion-level mapping the better trade?
