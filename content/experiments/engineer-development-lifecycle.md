---
title: Engineer Development Lifecycle
summary: A ten-agent workflow that takes a JIRA ticket through classification, research, planning, implementation, and adversarial review, then run against real code until it broke. Every crash had a different cause, the release gate turned out to be measuring the wrong thing, and fixing that cut token spend on one ticket by 80 percent.
status: active
tags:
  - agents
  - orchestration
  - claude-code
  - workflow
  - evaluation
updated: 2026-08-03
---

# Engineer Development Lifecycle

## The question

Can a multi-agent workflow take a JIRA ticket all the way to an open pull
request, well enough that a person only has to review the result?

That splits into two questions, and they are easy to confuse:

- **Does it run?** Do the agents coordinate, does the pipeline finish, does it
  crash.
- **Should you believe it?** When the pipeline says done, is the ticket
  actually satisfied.

Most of what follows came out of learning those are separate problems, and that
solving the first one well can make the second one worse.

The code: `dev-lifecycle/workflow.v2.js` is the script, and
`.claude/agents/engineer-development-lifecycle/` holds eleven agent
definitions, ten of which the script calls. It never calls
<span class="agent">discovery-router</span>, because v2 replaced that judgment call with a plain
function.

[Graph Engineering](../../ai-engineering/graph-engineering/) makes the case for
a script over a markdown file naming the same ten agents. This page is what
happened when the script met real code.

## The design

Five stages use the six workflow patterns Anthropic documents for dynamic
workflows in Claude Code.

The patterns came first; I built the pipeline to use them.

<figure>
  <a href="../../images/ai-engineering/edl-six-patterns-static.jpg" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/edl-six-patterns-static.jpg" alt="The Engineer Development Lifecycle diagram: six workflow patterns embedded in one end-to-end coding workflow. Stage 1, JIRA Intake (classify-and-act), routes an issue by work type into a bug, feature, refactor, or risk/ops path, producing an engineering work brief. Stage 2, Codebase Discovery (fanout-and-synthesize), fans out to four research angles (architecture, relevant code, tests and fixtures, git history and docs) that merge into a repository context. Stage 3, Planning (generate-and-filter, tournament), generates three candidate plans, filters to two finalists, and runs a pairwise comparison to produce a selected plan and ordered task pieces. Stage 4, Build Each Task Piece (loop-until-done), writes code, runs targeted unit tests, lint and type checks, and regression tests in parallel, loops back to fix on failure, and loops to the next piece on success, until a completed change set exists. Stage 5, Verify and Release (adversarial verification), runs a requirements reviewer, a tests and edge cases reviewer, and a security and performance reviewer in parallel, synthesizes findings, and either adds a fix task looping back to Stage 4 or proceeds through full CI, opens a PR, and merges, deploys, and closes the JIRA ticket." />
  </a>
  <figcaption>Click to open the full-size version. The four research angles and three candidate plans shown here are the fixed baseline; the current version computes both counts from risk signals instead. The last box overshoots too: runs stop at the open PR, and merge, deploy, and close never ran without a human saying so.</figcaption>
</figure>

The stage-to-pattern mapping:

1. **JIRA Intake** is classify-and-act.
2. **Codebase Discovery** is fanout-and-synthesize.
3. **Planning** is generate-and-filter followed by tournament.
4. **Build Each Task Piece** is loop-until-done.
5. **Verify and Release** is adversarial verification.

<figure>
  <img src="../../images/ai-engineering/anthropic-six-workflow-patterns.jpg" alt="Anthropic's six workflow patterns for dynamic workflows in Claude Code. 1. Classify-And-Act: a classifier routes a task to one of several agents. 2. Fanout-And-Synthesize: a task splits across several agents whose outputs are synthesized into one result. 3. Adversarial Verification: a worker's output is checked by several independent verifiers. 4. Generate-And-Filter: several generators produce ideas, which pass through a filter (rubric plus dedupe) that keeps the best and discards the rest. 5. Tournament: several attempts are pairwise-judged in a bracket down to one final winner. 6. Loop Until Done: an agent checks for new findings and spawns another pass if yes, or stops if no." />
  <figcaption>Source: Anthropic, <a href="https://claude.com/blog/a-harness-for-every-task-dynamic-workflows-in-claude-code" target="_blank" rel="noopener">A Harness for Every Task: Dynamic Workflows in Claude Code</a>.</figcaption>
</figure>

The next diagram names the agents and marks the steps handled by plain
functions:

<figure>
  <a href="../../images/ai-engineering/edl-agent-graph/edl-agent-graph.png" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/edl-agent-graph/edl-agent-graph-inline.gif" alt="The ten agents of the Engineer Development Lifecycle, drawn as six stage panels in two columns. Agents are blue, orchestrating-script steps are orange, and every connection between two agents passes through an orange step. Down the left column: Intake runs ticket-classifier (sonnet) into risk-router (haiku, reporting blast radius and hazards as facts only), into computeRiskScore(), which produces a risk score from 0 to 11 that sets every fan-out width below. Discovery runs discoveryAngles(), which picks 2 to 5 angles, into code-investigator (haiku, one parallel call per angle), into report-synthesizer (sonnet), which merges the reports into a repository context. Planning runs planningStrategies(), which picks 2 to 3 strategies, into plan-strategist (sonnet, one parallel plan each), into hardEligibilityCheck(), which rejects plans on acceptance-criteria coverage, test commands and file scope, into plan-judge (opus, called twice: a rubric picks two finalists, then a pairwise comparison picks one winner). The selected plan crosses to the right column. Down the right column: Build runs code-implementer (sonnet, the only agent that can write a file) into evidence-runner (haiku, which runs one exact command and reports its raw exit code) into a script step computing passed = exitCode === 0, with a loop back to code-implementer on failure, capped at 3 attempts. Verify runs verifyLenses(), which picks 2 to 6 lenses, into adversarial-reviewer (sonnet, opus for security, one parallel call per lens), into a finding ledger holding one persistent state per finding across every round, with a loop back to code-implementer turning open findings into fix pieces, capped at 4 rounds. Release runs evidence-runner (haiku) on the required release checks, into a release gate computed from ledger state and exit codes with no agent deciding it, into release-manager (haiku), which executes only what the gate already decided." />
  </a>
  <figcaption>Click to open the static version. The orange steps are plain functions in <code>workflow.v2.js</code>. No agent definition carries a tool that can call another agent, so every arrow here is the script passing a result along. One label needs correcting: code-implementer holds the only Write tool, and problem 8 below watched an agent with only a shell write to disk anyway.</figcaption>
</figure>

### Model tier per agent

- **Haiku**, for bounded work: <span class="agent">code-investigator</span>, <span class="agent">release-manager</span>,
  <span class="agent">risk-router</span>, and <span class="agent">evidence-runner</span>.
- **Sonnet**, for work that needs more reasoning: <span class="agent">ticket-classifier</span>,
  <span class="agent">plan-strategist</span>, <span class="agent">report-synthesizer</span>, <span class="agent">code-implementer</span>,
  <span class="agent">adversarial-reviewer</span>.
- **Opus**, for <span class="agent">plan-judge</span>, which picks the plan to build.

The script overrides those defaults in two places:

- The security review lens always runs on Opus, whatever the ticket looks like.
- At risk score 4 or above, <span class="agent">plan-strategist</span>, both <span class="agent">plan-judge</span> calls and
  the data-integrity review lens escalate to Opus at high effort.

This split is my own judgment. I have not run per-step A/B tests, so treat it as
a starting point.

### The shape of each stage

Three questions tell one stage's structure from another's:

- **Branches?** Does execution split into more than one possible next step?
- **Parallel?** Do those splits run at the same time?
- **Cycles?** Does execution ever return to a stage it already did?

| Stage | Branches? | Parallel? | Cycles? | Shape | Permissions |
|---|---|---|---|---|---|
| 1. JIRA Intake | Yes | No | No | Routing | Read only |
| 2. Codebase Discovery | Yes | Yes | No | Orchestrator-workers | Read, shell |
| 3. Planning | Yes | Yes | No | Orchestrator-workers (generate-and-filter) | Read only |
| 4. Build Each Task Piece | Yes | Yes | Yes | State machine with retry | Read, **write**, shell |
| 5. Verify + Release | Yes | Yes | Yes | State machine with retry | Read, shell |

Stage 4 is the only row with three yeses. Its <span class="agent">code-implementer</span> is also the
only agent with a Write tool. Three stages still have shell access, which can
write to disk without that tool. Problem 8 shows what that permission cost.

<figure>
  <a href="../../images/ai-engineering/lifecycle-stage4.png" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/lifecycle-stage4-inline.gif" alt="A single dot travels from Take next task piece to Write code, splits into three dots that each visit a parallel check (unit tests, lint, regression), then merges back into one dot at Piece checks pass?, continuing to Mark piece complete and on toward Completed change set. Two dashed loop-back paths are also visible: a short one from the checks-pass decision back to Write code, and a longer one from More task pieces? back to Take next task piece." />
  </a>
  <figcaption>Click to open the full-size version.</figcaption>
</figure>

### Two design rules that carried most of the weight

**No agent decides how much scrutiny its own ticket gets.** <span class="agent">risk-router</span>
fills in two fields and nothing else: blast radius, one of three values, and
hazards, any of nine from a fixed list. There is no field for "this one needs a
closer look". Plain functions add those to the ticket's complexity, ambiguity
and work type. The sum is a risk score from 0 to 11, and it sets every fan-out
width:

| Fan-out | Range | Widens on |
| --- | --- | --- |
| Discovery angles | 2 to 5 | Architecture at multi-module blast radius or score 2. Git history at score 3 or a rollback hazard. Dependencies at a dependency or schema hazard |
| Planning strategies | 2 to 3 | Refactor-first at score 4, on refactor work, or at cross-system blast radius |
| Review lenses | 2 to 6 | All six at once at cross-system blast radius or score 6. Otherwise one lens per matching hazard |

Two tickets from the same batch:

- SYN-1013 (risk score 0): two discovery angles, two review lenses.
- SYN-1009 (risk score 8): five discovery angles, three planning strategies,
  six review lenses.

Given the same extracted signals, plain functions choose the same coverage.
The extraction is still a model call, and its fixed list discards hazards
outside the nine I defined. I chose that trade for reproducibility and leave it
as an open question below.

**An agent's claim that its checks passed is not evidence.** A separate
<span class="agent">evidence-runner</span> runs one exact command and returns the raw exit code. The
script computes `passed = exitCode === 0`. The agent has no verdict field, which
closes off reinterpretation. A wrong command or mistyped exit code remains
possible because the result still travels through its report.

### The finding ledger

Verification runs in rounds, so a problem reported in round one has to still be
recognisable in round three. Every finding lives in a ledger under a
fingerprint of four parts: the review lens, the rule, the criterion id, and the
location with any trailing line number stripped, since line numbers move on
every unrelated edit.

Each entry carries a state, and the loop reads those states to decide what
happens next:

| State | Meaning |
| --- | --- |
| `open` | Reported, not yet fixed |
| `fixing` | A fix task is running for it |
| `ready_for_retest` | Fixed, and its own closure check passed by real exit code. Waiting for a reviewer to look again |
| `resolved_pending_check` | A reviewer stopped reporting it, but its closure check has not run yet |
| `resolved` | Closure check passed. Done |
| `waived` | Set aside, with a recorded reason |

Four rules govern the table:

- Only `open` entries generate fix tasks.
- Only a passing closure check moves something to `resolved`.
- No verdict is permanent. A finding reproduced in a later round goes straight
  back to `open`, even from `resolved`, so a regression reopens it instead of
  hiding under the old verdict.
- The release gate refuses to proceed while anything actionable sits in a
  non-terminal state.

`waived` remains in the schema, but no line in the script assigns it. An earlier
auto-waive step hid a gate defect described below. After that defect was fixed,
minor findings stayed `open` and moved to the advisory report.

<figure>
  <a href="../../images/ai-engineering/finding-ledger/finding-ledger.png" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/finding-ledger/finding-ledger-inline.gif" alt="The six states of the finding ledger. Four states run left to right across the top: open ('reported, not yet fixed'), fixing ('a fix piece is running for it', outlined in red), ready_for_retest ('fix landed, closure check passed by exit code'), and resolved_pending_check ('no reviewer reproduced it, closure check not run yet'). Two more sit below: waived ('set aside, with a reason; the gate accepts it as terminal, nothing sets it'), drawn in grey with no arrow reaching it, and resolved ('closure check passed, done') in green. Arrows: open to fixing, 'fix piece created'; fixing to ready_for_retest, 'piece completed'; ready_for_retest to resolved_pending_check, 'not reproduced'; a long edge over the top from open straight to resolved_pending_check, also 'not reproduced'; resolved_pending_check down to resolved, 'exit code 0'; and a long edge along the bottom from resolved back to open, annotated 'regression: a later round reproduces it, even from resolved'. One edge is dashed and amber: fixing back to open, labelled 'piece blocked' and annotated 'the transition that was missing'. A red callout under fixing reads: Dead end. A blocked fix piece left its findings here. New fix pieces are generated only from open. A reappearing finding is not reset out of fixing. And the gate counts fixing as unresolved. One blocked piece in round 1 made the whole run unpassable." />
  </a>
  <figcaption>Click to open the static version. Every edge here is a line in <code>workflow.v2.js</code>. The amber one was added after the failures below; the diagram is otherwise the machine as first written.</figcaption>
</figure>

Problems 4 and 5 strand findings in `fixing` for different reasons. Problem 6
exhausts the round budget with every remaining finding in `ready_for_retest`.

## How the experiment is set up

The experiment runs the real workflow against a small codebase:

- **`dev-lifecycle/validation/fixture-app/`** is a small real Node.js codebase
  standing in for a product: a date picker, an API server with rate limiting,
  three ETL jobs, a note model. Tests run under `node --test`.
- **Sixteen synthetic tickets** in
  `dev-lifecycle/validation/synthetic-data/tickets.json`, spanning work type
  (bug, feature, refactor, risk/ops), complexity, and ambiguity (clear, vague,
  conflicting). Six have fixture code behind them; the other ten deliberately
  do not, which tests how the pipeline handles a request with nothing to build
  against.
- **A committed baseline** so every run starts from the same tree:
  `git checkout <baseline> -- dev-lifecycle/validation/fixture-app/`.
- **Twelve regression tests** that execute the real `workflow.v2.js` source
  with a mocked `agent()`, so orchestration logic can be checked in seconds
  without spending a real run. Every one of them fails against a reverted copy
  of the fix it covers, which is the part that makes them worth having.

Mocked tests catch a broken orchestrator. They cannot expose a real model
failing to follow its interface because `agent()` is mocked. Every crash below
came from a real run, and the mocked layer would have caught none of them.

## What went wrong

The evaluation framework exposed all eight problems. This is evaluation-driven
development, and it is the AI engineering skill I would put first.

- **A committed baseline.** Every run starts from the same tree, so a failure
  that repeats across runs belongs to the pipeline. Both deadlocks below were
  confirmed by reverting the fix, running again, and watching the failure come
  back with the same prompt text.
- **Sixteen end-to-end tickets.** They span work type, complexity and ambiguity.
  SYN-1009's conflicting criteria pushed the pipeline into the state behind
  problem 6.
- **The whole batch, run repeatedly.** Measurement needs a population. The caps
  in problem 1 were provably too tight only once 124 attempts at one field
  across eight runs could be lined up.

Two findings also needed human judgment:

- **Length caps.** I guessed at the cause, made the crashes worse, then corrected
  the guess by measuring the fields.
- **The release gate.** Its metrics looked healthy because they assumed every
  reviewer finding required a fix. Problem 7 measures the cost of that
  assumption.

### 1. The length caps caused the crashes they were added to prevent

| Stage | What happened |
| --- | --- |
| **The setup** | Each subagent returns a `StructuredOutput` tool call validated against a JSON Schema. A failure returns the error for another attempt. The fifth failure ends the run. |
| **The guess** | Early crashes correlated with long free-text fields, so I added `maxLength` to them. |
| **It backfired** | Three consecutive runs died on one 400-character cap. The clearest shrank from 1572 characters on attempt one to 425 on attempt five, then ran out of retries 25 characters short. |
| **Why shrinking did not save it** | Client-side validation rejects the whole value before the orchestrator sees it. The attempts form one linear chain through `parentUuid`, so the fifth was written with all four rejections in view. |
| **The same on other fields** | Repository-context array items were capped at 200, then 400. One run under 200 stayed one to four items slightly over on every attempt. For `diffSummary`, 124 attempts across eight runs measured a maximum of 2758, p99 of 2252 and p90 of 1631, all above its 800 cap. |
| **Measured verdict** | Every cap was too tight, including both guesses for the array items. |
| **The vendor's fix** | Anthropic's [`strict: true` documentation](https://platform.claude.com/docs/en/agents-and-tools/tool-use/strict-tool-use) describes grammar-constrained sampling that prevents schema-invalid output, including incompatible types and missing fields. |
| **Probe 1: no grammar** | A schema with `maxLength` was accepted. Grammar-constrained sampling would return HTTP 400 because `maxLength` is unsupported, so no grammar was being compiled. |
| **Probes 2 and 3: no way in** | `strict: true` in the schema and as an `agent()` option both returned `invalid JSON Schema: strict mode: unknown keyword: "strict"`. That message comes from Ajv's client-side schema validation, unrelated to Anthropic's strict tool use. |
| **It would not have saved the run** | A grammar prevents two of the three bad shapes observed. The third, a literal `</diffSummary><parameter name=...>` inside a string, remains valid JSON. These schemas also use unsupported `minLength`, `maxLength` and numeric bounds. |
| **The fix** | Length now lives as guidance in each schema's `description`, and the orchestrator clips on read. One 4000-character limit sits above every measured value and catches only pathological output. |

**TL;DR.** Crashes correlated with long fields, so I capped their length. The cap
became the crash. A field over the limit comes back rejected whole, and five
retries shrinking toward the limit ran out of budget 25 characters short. I
capped before I measured, and every cap I picked sat below what the field
actually needed.

### 2. The bloat those caps were meant to prevent lived somewhere else

| Stage | What happened |
| --- | --- |
| **What the caps were for** | The caps were meant to stop context bloat. The bloat was real, and it was structural. |
| **The source** | `changeSet` grew by `concat` every verify round and was never pruned. |
| **What each entry carried** | `evidence` and `closureCheckResults`, both embedding the `stdoutHead` and `stderrHead` that <span class="agent">evidence-runner</span> returns, which that identity is instructed to fill with 40 verbatim lines of build or test output. |
| **The multiplier** | The whole array was pretty-printed into every reviewer prompt, up to six lenses across four rounds, then again at release. By the last round, each of six reviewer prompts carried every fix piece from every earlier round with all its raw failure output attached. |
| **Scale** | I did not measure prompt sizes before and after, so this is an estimate: a field cap bounds one string once, while this payload was tens of lines per check, times the checks in every piece, times 24 reviewer calls. |
| **The fix** | The change set keeps the verdict (which check, what exit code, pass or fail) and drops the output text. |

**TL;DR.** The bloat was real, and it sat nowhere near the fields I capped.
`changeSet` grew every verify round and carried 40 lines of raw build output per
check, and the whole array was printed into all 24 reviewer prompts. A cap bounds
one string once. This was the same payload multiplied by every check, every piece
and every reviewer call.

### 3. The bugs that mattered were missing interface information

| Stage | What happened |
| --- | --- |
| **The shape** | Two review passes turned up more than a dozen interface defects. In each one the orchestrator supports something the agent's own prompt never mentions. |
| **Example** | <span class="agent">code-investigator</span> supported a `dependencies` research angle in the orchestrator's code, and the angle was absent from the agent's own frontmatter description and its system prompt. |
| **Example** | The one worked example in <span class="agent">plan-strategist</span> taught the test command as a single string, while the schema requires an argv array. A string fails the eligibility check, so if all three strategy agents wrote one, planning would have nothing eligible and the run would stop there. |
| **Example** | <span class="agent">plan-judge</span> was instructed to produce an ordered `taskPieces` list. The tournament schema deliberately has no field for it, because letting the judge rewrite task pieces would let a rejected plan reacquire a hard-eligibility violation after clearing it. |
| **Example** | <span class="agent">adversarial-reviewer</span> was never told `criteriaStatus` exists, though the orchestrator mints a blocker finding for every acceptance criterion missing from it. An incomplete list manufactures blockers no implementer can act on. |
| **Example** | The mandatory first step given to <span class="agent">release-manager</span> was to confirm the PR's head commit against the snapshot the gate evaluated. The release prompt passes no commit SHA, so the step could not be performed, and the agent was told to stop when it could not confirm. |
| **Why a better model does not help** | None of these are reasoning failures. A stronger model makes the same mistakes, because what it needed to avoid them was not in the prompt. Running every step on the best model available would have caught none of them. |
| **What sets the floor** | Whether each agent's interface is complete and says the same thing as the script calling it. |

**TL;DR.** More than a dozen defects, and every one had the same shape: the
orchestrator supports something the agent's own prompt never mentions. Buying a
stronger model would have caught none of them. Each agent was missing a fact
nobody had put in its prompt, and no amount of reasoning recovers a fact that is
absent.

### 4. A synthetic file path deadlocked the verify loop

| Stage | What happened |
| --- | --- |
| **Where the path comes from** | Requirements findings are minted with a location of the form `acceptance-criteria:AC-2`, since an unmet criterion has no single file. |
| **The seam** | A fix piece derives its file list by stripping a trailing `:<digits>` suffix. The suffix here is not numeric, so nothing was stripped and the fix piece received `files: ['acceptance-criteria:AC-2']`. |
| **The deadlock** | <span class="agent">code-implementer</span> is told to write nothing outside its files list, and to report a failure when a task piece's premise does not match the codebase. Both instructions are correct. Point them at a path that does not exist and the piece blocks every time, the finding sits in `fixing` forever, and the gate can never pass. |
| **Confirmed by** | Reverting the fix and watching the prompt reappear: `Files likely involved: ["acceptance-criteria:AC-2"]`. |
| **The lesson** | Two individually reasonable decisions produced a deadlock at their seam. |

**TL;DR.** Two correct decisions produced a deadlock where they met. Requirements
findings carry an invented location like `acceptance-criteria:AC-2`, and the
fix-piece code expected a real file path. The implementer did exactly what its
prompt told it to do, blocked every time, and the finding sat in `fixing`
forever.

### 5. A blocked fix piece stranded its findings permanently

| Stage | What happened |
| --- | --- |
| **The rule** | When a fix piece blocked, its findings stayed in `fixing`, on the reasoning that a failed fix should not be quietly recycled. |
| **Why it is a dead end** | New fix pieces are generated only from `open`. A reappearing finding is explicitly not reset out of `fixing`. Only `open` and `ready_for_retest` can reach a resolved state. The gate counts `fixing` as non-terminal. |
| **The cost** | One blocked piece in round 1 made the whole run unpassable, and the remaining rounds could not touch the thing blocking them. One ticket lost four findings across two blocked pieces. |
| **Confirmed by** | The reverted-copy test: only round 1 ever generated a fix piece, and rounds two through four ran to no effect. |
| **The fix** | A blocked piece now returns its findings to `open` and records how many pieces have been spent on them. `MAX_FIX_ATTEMPTS` bounds retries inside one piece, and a finding that defeated one piece deserves the rounds the verify loop has left. |

**TL;DR.** I decided that a failed fix should not be quietly recycled, so a
blocked piece left its findings in `fixing`. Nothing reads `fixing`. New fix
pieces come only from `open`, so one blocked piece in round one made the whole
run unpassable, and the three rounds after it had no way to touch the thing
blocking them.

### 6. The verify loop could not confirm its own last round

| Stage | What happened |
| --- | --- |
| **Symptom** | Three runs ended with every non-terminal finding in `ready_for_retest` and none in `open` or `fixing`. That state means the fix landed and its closure check already passed by real exit code, with one review round declining to reproduce it still outstanding. |
| **Why a bigger budget does not help** | Any round may apply fixes. A fix that changes files clears lens coverage. The gate requires every lens to have reported since the last code change. So the last round's fixes can never be confirmed, whatever the budget is, and a bigger budget just moves the same wall further out. |
| **The fix** | One fix-free confirmation round once the budget runs out, used only when retest confirmation is the last thing outstanding. It cannot introduce a fix, so it cannot clear lens coverage again, which is what makes it terminate. It either resolves the findings or reproduces them honestly. |
| **Where it earned its place** | SYN-1009 (risk score 8, conflicting acceptance criteria) went 2, 2, 1, 1, 0 across five rounds, with the zero landing on the confirmation round. |

**TL;DR.** Runs kept ending one step short, with the fix landed, its check passed
by real exit code, and one review round still owed. Raising the round budget
cannot help, because the last round's fixes always need a round after them. The
answer is one final round forbidden from fixing anything, which is what lets it
be last.

### 7. The gate was measuring the wrong thing

| Stage | What happened |
| --- | --- |
| **The assumption** | The release gate required an empty ledger, so the fix loop chased every reviewer finding. |
| **Who found it** | No metric flagged this. I found it by questioning the assumption beneath them. This is the finding I would keep if I had to throw out the rest. |
| **What it produced** | Four of five tickets met every acceptance criterion in round one, then ran three more rounds anyway. Across all five runs the reviewers reported 123 findings, three of which were tied to a criterion. |
| **The clearest case** | SYN-1002 produced 53 findings with no `criterionId`: 24 from data integrity and 15 from security. The requirements lens reported 2 and marked all four criteria met in every round. |
| **The self-feeding part** | Earlier fixes in the same run introduced most of those findings: a legacy-key backfill reopened a collision, deferred persistence swallowed errors, a schema guard missed the write path, and round three added an untested sanitizer. All three blocker findings targeted machinery the loop had built. |
| **The drift** | The ticket asked for per-key rate limiting at 120 per minute, a 429 with `Retry-After`, per-key config and restart survival. Later rounds worked on error latching, orphaned temp files, schema guards, a sixty-window backfill, uid-scoped temp directories and hostile counters in a test fixture. |
| **Where the defect was** | The findings were largely accurate and sometimes valuable. The gate treated every observation as a required code change. |
| **The policy** | **Actionable:** acceptance-criterion findings and blocker-severity findings drive the fix loop. **Advisory:** everything else is reported and never auto-fixed. |
| **Where regressions go** | A failed build piece or release check records a regression with a real exit code. Reviewers do not decide it. |
| **Where advisory findings go** | The run report records their description, location, lens and severity for a person to assess. The pipeline stops once the criteria and evidence pass. |
| **The first cut was too loose** | The first split used `!!f.criterionId`. Reviewer commentary gave two minor findings an id, `criterion-cannot-be-closed-in-loop` and `fix-addresses-adjacent-not-literal-bug`, so they blocked the run. Rule names were also unsafe because reviewers invented names such as `untestable-acceptance-criterion` and `unverifiable-acceptance-criterion-half`. |
| **The same error, relocated** | Treating "a reviewer mentioned an acceptance criterion" as "the criterion is unmet." |
| **The tighter key** | Actionability now uses `acGate`, set only when the orchestrator creates a finding from structured `criteriaStatus`. Free-text findings never carry it. |
| **Re-running the same ticket** | Before: 45 agents, 5 rounds, not converged, blocked. After: 29 agents, 3 rounds, converged, gate passed. |
| **The honest cost** | A major defect outside the ticket can now ship in the report without a fix. I chose that trade over a loop that keeps editing and drifting from the ticket. |

The next table covers five runs under the old gate policy. `AC-linked` counts
findings tied to a ticket criterion.

| Ticket | Acceptance criteria | All met by | Rounds run | Findings | AC-linked |
| --- | --- | --- | --- | --- | --- |
| SYN-1002 | 4 | round 1 | 4 | 53 | 0 |
| SYN-1001 | 2 | round 1 | 4 | 12 | 1 |
| SYN-1013 | 2 | round 1 | 4 | 12 | 0 |
| SYN-1003 | 3 | round 1 | 4 | 27 | 1 |
| SYN-1014 | 3 | never | 4 | 19 | 1 |

SYN-1014's `never` is correct: AC-1 asks for a right-click Duplicate option,
and the Node fixture has no user interface.

**TL;DR.** Runs were taking a long time and I asked why. The loop was fixing
findings the reviewers kept raising, round after round, and some of them were not
problems at all. The root cause is that I never defined what finished means.
Finished means the acceptance criteria are met. The gate was asking for an empty
ledger, so the loop chased every finding any reviewer raised.

### 8. The release agent deleted the eleven files that define the pipeline's agents

| Stage | What happened |
| --- | --- |
| **Why it has the door** | <span class="agent">release-manager</span> needs git write access to commit, push and open a pull request. Two runs showed the reach of that permission. |
| **First run** | After the gate passed, it committed the two ticket files directly to the caller's active branch and pushed. Its identity never told it to create a branch. |
| **Second run** | It tried to clean the tree with `git checkout main && git pull origin main`, `git stash -u`, then `git checkout main && git checkout -b 20260731.syn-1001.edl`. |
| **Failure 1** | `git stash -u` swept 38 untracked files: this site's drafts and 24 images, the workflow README, evaluation schemas, 16 tickets and two earlier orchestrators. They were recoverable from the stash's third parent, though `git show stash@{0}:path` could not find them. |
| **Failure 2** | Branching from `main` produced a branch predating the code under test, since the fixture app was added after `main`'s tip. |
| **Failure 3** | The eleven `.claude/agents/engineer-development-lifecycle/*.md` files exist on the feature branch and are absent from `main`, so checkout deleted them. Claude Code loads the registry at session start and does not rescan after restoration. Probes of <span class="agent">ticket-classifier</span>, <span class="agent">risk-router</span> and <span class="agent">evidence-runner</span> returned `agent type '<name>' not found`. |
| **What you actually see** | The run died in four seconds with an intake-blocked message, several steps away from the destructive git command. |
| **The tool list did not stop it** | <span class="agent">release-manager</span> had `Read, Bash` with no Write or Edit. It still deleted eleven files through git because Bash can write to disk. |
| **The one worth carrying forward** | Tool lists can enforce restrictions on direct tools. Shell restrictions need command-level rules, and their failures can surface far from the command that caused them. |
| **Why a principle was not enough** | "Only touch your own files" was already in the identity and failed, so the fix names forbidden commands. |
| **The prohibitions** | <span class="agent">release-manager</span> may branch from the current commit and stage its own files. It may not run `git stash`, `git clean`, check out or pull another branch, rewrite history, or run `gh auth status --show-token`. The working tree already contains its change set. |
| **The last prohibition** | It tried `gh auth status --show-token` while diagnosing broken authentication. A policy classifier blocked the command, no token reached the transcript, and the keyring token was already invalid. The agent must now report broken auth and stop. |
| **Both fixes held** | The four runs after them each branched correctly from the current commit and chained cleanly, touching nothing outside their own files. |

**TL;DR.** I assumed that withholding Write and Edit meant this agent could not
write a file. It had Bash. A clean-up sequence it came up with on its own stashed
thirty-eight untracked files and then checked out `main`, which deleted the
eleven files that define the pipeline's agents.

## Results

The two gate policies being compared:

- **Old.** The release gate required an empty finding ledger. Every finding any
  reviewer lens raised had to be closed before a ticket could ship, so the fix
  loop worked through all of them.
- **New.** Two kinds of finding drive the fix loop and the gate: those the
  orchestrator ties to an acceptance criterion, carrying the `acGate` flag, and
  anything at blocker severity. Everything else lands in the run report as
  advisory and never blocks a release.

Seven runs under the corrected gate policy. Wall-clock and token figures are
from each run's own usage record.

The `Config` column records the fallout from problem 8. Every identity is a
file, and <span class="agent">adversarial-reviewer</span> shows the shape, trimmed
to the lines that matter:

```yaml
---
name: adversarial-reviewer
tools: Read, Grep, Glob, Bash
model: sonnet
effort: medium
---

You are an adversarial reviewer. Your job is to find problems.
... You cannot edit files and must not try to: if you find something
wrong, report it. Fixing is not your job.
```

- **real identities.** The orchestrator asks for `adversarial-reviewer` by name,
  and Claude Code enforces the tools in its identity file. Write and Edit are
  absent, though Bash can still write to disk.
- **inlined.** After the git incident destroyed the registry, asking for that
  name failed. Its prompt ran inside a `general-purpose` agent with every tool,
  leaving the no-edit rule as an instruction the model had to follow.

The two configurations have different permission guarantees, so they should
not be treated as one dataset. Four other columns need a definition:

- **Agents.** Subagent calls the run made, summed across every identity. SYN-1002's
  27 is 27 calls, and several of them are the same identity called again.
- **Rounds.** Verify rounds. The loop allows four fix rounds, and problem 6's
  fix-free confirmation round can make five.
- **Converged.** The loop ended with an empty ledger and every selected lens
  having reported since the last code change. A `no` means it ran out of rounds
  with findings still unresolved.
- **Gate.** The release verdict, computed from <span class="agent">evidence-runner</span> exit codes and
  ledger state with no agent deciding it.

| Ticket | Config | Agents | Wall | Rounds | Converged | Advisory | Gate |
| --- | --- | --- | --- | --- | --- | --- | --- |
| SYN-1002 | real identities | 27 | 40m | 1 | yes | 7 | **passed** |
| SYN-1001 | real identities | 29 | 29m | 3 | yes | 15 | **passed** |
| SYN-1013 | inlined | 21 | 26m | 1 | yes | 2 | blocked (correct) |
| SYN-1003 | inlined | 27 | 24m | 1 | yes | 7 | **passed** |
| SYN-1014 | inlined | 45 | 35m | 4 | no | 7 | blocked (correct) |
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

In these four corrected-policy runs, token use rose with the risk score:

| Ticket | Risk score | Tokens |
| --- | --- | --- |
| SYN-1013 | 0 | 0.89M |
| SYN-1003 | 4 | 1.29M |
| SYN-1006 | 7 | 1.95M |
| SYN-1009 | 8 | 3.28M |

### The two blocks were correct refusals

**SYN-1013** declared a test command that cannot execute: `node --test <dir>/`
fails on Node v23 before running anything. The eligibility check only confirms
that `testCommandArgv` is a non-empty array.

**SYN-1014** asks that right-clicking a note shows a Duplicate option, but its
fixture has no DOM or event handling. SYN-1001 asks for a render-frame guarantee
in a fixture with no rendering layer.

Both times <span class="agent">plan-judge</span> spotted the mismatch unprompted. From the SYN-1014
tournament:

> The honest state of this codebase is that AC-1 is not verifiable at the model
> layer, and paying invented surface area plus an unaddressed state hazard for a
> self-confirming assertion is a bad trade. Verifiability theater does not
> outweigh a real correctness guard.

It rejected a plan that covered AC-1 by writing a hardcoded metadata array and
then testing that the array contained `Duplicate`.

## Caveats

**Everything here ran on synthetic tickets.** The sixteen tickets cover seven
clear cases, five vague ones and four with conflicting requirements. Every one
already has acceptance criteria, which the pipeline depends on, so tickets with
none remain untested. The fixture is a small Node codebase without the history
and unwritten conventions of a real product repository.

**My own judgment:** this workflow has to run against a real backlog and
codebase before it earns trust. Synthetic tickets made controlled reruns
possible, and every problem above came from those runs.

## Open questions

- Would <span class="agent">risk-router</span> do better without the fixed hazard list, naming whatever
  it finds and letting the functions downstream work from that? The closed list
  buys reproducibility, and I have never run the other version, so I have
  nothing to compare. The general question is where to hand work to an agent
  because it does the job well, and where to add constraint because it does not.
- Would semantic acceptance-criterion coverage work through mutation testing
  (break the AC-relevant code, confirm the piece's test goes red), or is
  assertion-level mapping the better trade?
