---
title: Loop Engineering and Graph Engineering
summary: Agent orchestration topology derived from three structural questions (branching, parallelism, cycles), plus notes on sync semantics, verification, failure isolation, and convergence/cost control, and a naming debate that happened along the way.
status: active
tags:
  - agents
  - orchestration
  - claude-code
  - workflow
updated: 2026-07-28
---

# Loop Engineering and Graph Engineering

## Background: six weeks of shifting vocabulary

It started with a clip of Claude Code lead Boris Cherny, from a talk that circulated on X:

<figure>
  <img src="../../images/ai-engineering/cherny-loops-clip.jpg" alt="Video still of Boris Cherny speaking on stage, mid-gesture, with the on-screen caption reading 'anymore. I have loops' behind him." />
</figure>

> I don't prompt Claude anymore. I have loops prompting Claude and figuring what to do.

Then on June 8, OpenClaw creator Peter Steinberger posted:

<figure>
  <img src="../../images/ai-engineering/steinberger-loops-tweet.jpg" alt="Peter Steinberger (@steipete) tweet from June 8: 'Here's your monthly reminder that you shouldn't be prompting coding agents anymore. You should be designing loops that prompt your agents.' 1.8K replies, 2.8K reposts, 19K likes, 8.4M views." />
</figure>

Cherny's and Steinberger's lines together are the source of the term "Loop Engineering."

A month later, on July 18, Steinberger followed up:

<figure>
  <img src="../../images/ai-engineering/steinberger-graphs-tweet.jpg" alt="Peter Steinberger (@steipete) tweet from July 18: 'Are we still talking loops or did we shift to graphs yet?' 1.2K replies, 1K reposts, 7.7K likes, 3M views." />
</figure>

Early the next morning, Santiago (@svpino) quote-replied:

<figure>
  <img src="../../images/ai-engineering/santiago-graph-engineering-tweet.jpg" alt="Santiago (@svpino) tweet from July 19 quote-replying Peter Steinberger's July 18 tweet: 'Loop Engineering is dead. Long live Graph Engineering!' 56 replies, 20 reposts, 392 likes, 95K views." />
</figure>

That is where "Graph Engineering" came from.

<figure>
  <img src="../../images/ai-engineering/agentic-stack-nested-layers.jpg" alt="The agentic stack drawn as nested boxes, each layer building on the one before it. From the inside out: Model (core intelligence), Prompt (the instructions you send), Context (everything the model sees), Agent (tools, memory, state, error handling), Simple Workflow / Loop (one agent repeats until the task is done), Complex Workflow / Graph (branching, parallel paths, coordination across agents)." />
</figure>

AI terminology keeps turning over because each new term picks up where the last one left off and tackles a slightly harder problem. The older term still works. Each one nests inside the next rather than replacing it.

<figure>
  <img src="../../images/ai-engineering/agentic-stack-what-each-layer-solves.jpg" alt="The same nested agentic stack, annotated with what each layer solves. Model solves task specification. Prompt solves task instructions. Context solves relevant grounding (facts, history, retrieved knowledge). Agent solves action and state (tools, memory, state, recovery). Simple Workflow / Loop solves iteration to completion (reason, act, observe, repeat). Complex Workflow / Graph solves coordination across specialized units (branch, parallelize, verify)." />
</figure>

### The layers keep evolving. The ask stays the same.

Implement these AI workflows in a more automated, more rigorous way, to free up more productivity.

## 1. Loop engineering: what actually starts the loop

Before comparing loops to graphs, it is worth being concrete about what a loop
is in practice. The loop body is the easy part. What wakes it up, what keeps it
honest, and what tells it when to stop is where the work is.

### Something has to pull the trigger

An agent sitting in a terminal waiting for you to type is not a loop. A loop
needs a trigger that fires without you, and there are three shapes it takes.

**Scheduled.** A cron expression fires the same prompt on a clock. Every
thirty minutes, check the repo's open GitHub issues; if a new one arrived,
hand it to an agent and let it attempt a fix. The agent does not need to know
it is running on a schedule. It just receives a prompt, at 9am, or every half
hour, or on weekdays only.

<figure>
  <a href="../../images/ai-engineering/scheduled-trigger/scheduled-trigger.png" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/scheduled-trigger/scheduled-trigger-inline.gif" alt="A scheduled agent loop with two decision points. Cron, labelled with the expression */30 * * * * and 'fires on a clock', connects to Check issues ('read open GitHub issues') along an edge tagged 'every 30 min'. Check issues leads to a diamond labelled 'Eligible?'. Its 'high risk' branch drops to a red card reading 'Hand to a human, high risk, not auto-fixed', ending that path. Its 'low risk' branch continues to Execute ('agent attempts the fix'), then to a second diamond labelled 'Meets AC?'. From that diamond, a 'fail, try again' edge loops back along the top into Execute, and a 'pass' edge drops to Done ('criteria met, open a PR')." />
  </a>
  <figcaption>Click to open the static version. Two things a scheduled loop needs beyond a trigger: a gate that decides whether this item should be touched at all, and a verification step whose failure path routes back into the work rather than forward to done.</figcaption>
</figure>

**Event-driven.** Instead of asking "is there anything to do" on a clock,
something external says "there is something to do" the moment it happens. A
webhook is the usual shape: an outside system posts to an endpoint, and the
arrival of that request is the trigger.

Claude Tag, Anthropic's @Claude in Slack, is a working example of an
event-driven trigger<sup>[1]</sup>. The trigger is a mention. Its documented session flow reads:

1. You @mention Claude with a coding request.
2. Claude analyzes the message and detects coding intent.
3. A Claude Code session is created on the web.
4. Claude posts progress updates back to the Slack thread as work proceeds.
5. On completion it @mentions you with a summary and action buttons.
6. You click through to the full transcript, or open a pull request.

Nothing polls. A message lands in a channel, and that arrival is what starts
the work. The bug report in Slack and the agent fixing it are the same event,
seconds apart.

<figure>
  <a href="../../images/ai-engineering/event-driven-trigger/event-driven-trigger.png" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/event-driven-trigger/event-driven-trigger-inline.gif" alt="An event-driven agent run. A Slack thread, where a teammate reports a bug, leads along an edge tagged 'someone types it' to an @Claude card labelled 'the mention is the trigger'. That reaches a diamond labelled 'Coding task?'. Its 'no' branch drops to Chat reply ('answered in thread, no session opened'). Its 'yes' branch continues to Session ('created on the web, reads thread for context'), then Work ('attempts the change'), then down to '@mentions you' ('summary and a PR button'). A return edge runs along the top of the diagram from Work all the way back to the Slack thread, tagged 'progress updates'." />
  </a>
  <figcaption>Click to open the static version. Compare the entry point with the scheduled diagram above: the run starts outside the boundary and reports back to where it came from, which is something a clock has no equivalent for.</figcaption>
</figure>

**Daemonized.** A daemon is a program that runs continuously in the
background, detached from any terminal session, with no user attached to it. On
Unix systems the name is conventional, the trailing `d` in `sshd`, `crond`,
`dockerd`. The defining properties are that it starts without anyone launching
it by hand, it keeps running after you log out, and something supervises it so
it comes back if it dies.

A daemonized agent is the same idea: a long-lived process that stays resident,
watches something, and acts when what it watches changes. The difference from
cron is continuity. Cron starts a fresh run and exits; a daemon stays up and
holds state between events.

<figure>
  <a href="../../images/ai-engineering/daemon-trigger/daemon-trigger.png" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/daemon-trigger/daemon-trigger-inline.gif" alt="A daemonized agent loop with no exit. A Supervisor card, labelled 'systemd or launchd, brings it back', connects along an edge tagged 'starts at boot' to Daemon ('stays resident, no terminal attached'). Daemon leads to Watch ('a queue, a file tree, a build status'), which leads to a diamond labelled 'Changed?'. From the diamond's top, an edge tagged 'nothing yet' loops back along the top of the diagram into Watch. The diamond's 'yes' branch continues to Act ('agent handles what changed'), which drops to State ('what it already saw, kept between events'), and from State an edge tagged 'next event' runs left along the bottom and back up into Watch. Separately, an edge tagged 'if it dies' drops from Daemon to a red card reading 'Process dies, crash, OOM, reboot', and from there an edge tagged 'restarted' returns to Supervisor. No path in the diagram terminates." />
  </a>
  <figcaption>Click to open the static version. Compare the right-hand edge with the scheduled diagram: that one ends at Done, and this one has no Done at all. Every path returns to Watch, including the one where nothing happened, which is what staying resident looks like drawn out.</figcaption>
</figure>

The three are not exclusive. A daemon can host the scheduler that fires the
cron jobs, and can also be what receives the webhook.

Which of these Claude Code already provides decides what you can build today. The
scheduled shape is the one Claude Code hands you directly: <code class="cmd">/schedule</code> runs a
prompt as a cloud agent on a recurring schedule, without your machine needing to
be awake for it. For a webhook you
supply the receiving end yourself, or use something like Claude Tag that
already has one.

### The trigger fires. Now what stops it going wrong?

A trigger on its own gives you an agent that starts. It gives you nothing that
decides whether it should have started, what it is allowed to touch, or whether
what it produced is any good. That is the orchestrator's job, and in Claude Code
that orchestrator is a workflow<sup>[2]</sup>.

A workflow is a script. The model still does the judgment inside each step, and
the script decides three things that the model does not:

- **Constraints.** Which agent runs, in what order, with which tools, at which
  model tier, with how many retries. A read-only reviewer that tries to patch
  the bug it just found gets a failed tool call, because its tool list has no
  `Write` in it, whatever its prompt says.
- **Whether to execute at all.** A trigger firing does not mean work should
  happen. The script can look at the incoming **state** and decide this run
  has nothing to do, or that a precondition is unmet, and stop before
  spending anything.
- **Verification, which is evaluation under another name.** Something has to
  decide whether the result is actually correct, and it cannot be the agent
  that produced it. That is the difference between a loop you can walk away
  from and one you have to sit and watch.

Verification is the reason a workflow beats a prompt that says "and then check
your work." A prompt asking a model to check itself is still one model, one
pass, marking its own homework. **A workflow can route the checking to a
different agent with different tools, or to something that is not a model at
all.** Run a command, read the exit code, and let the script decide what that
exit code means. No amount of confident prose from an agent changes an exit
code.

### State: how the loop knows where it is

State is what turns a sequence of steps into something that can loop correctly:
a recorded status for each unit of work that decides which stage it goes to
next.

Without it a loop can only repeat. It has no way to tell a unit of work that
finished from one that was never attempted, so it has nothing to route on and
nothing for a stop condition to test. With it, the loop reads each item's
status and routes on that: back for a fix, forward to done, or held at the
gate.

The Engineer Development Lifecycle experiment below carries two things worth
reading before you design a state model of your own.

- **The implementation.** A ledger of review findings that survives across
  rounds, where each entry's state decides what happens next: only `open`
  entries generate fix tasks, and the release gate refuses to proceed while
  anything actionable sits in a non-terminal state.
- **A bug we hit because one state was underspecified.** A finding goes into
  `fixing` when a fix starts on it. We never wrote down how it gets out. So a
  fix that failed in round one left its findings sitting in `fixing`, and there
  they stayed. No new fix task ever picked them up, because fix tasks only come
  from `open`. And the run could never finish, because the gate waits on
  anything still sitting in `fixing`. The last three rounds ran and changed
  nothing.

Both are in [Engineer Development
Lifecycle](../../experiments/engineer-development-lifecycle/).

### <code class="cmd">/goal</code>: a loop with an acceptance criterion

The technique behind this has been circulating since mid-2025 as the Ralph
loop, Geoffrey Huntley's name for the smallest version of it:

```bash
while :; do cat PROMPT.md | claude-code ; done
```

Re-run the same prompt forever and let the work converge. Huntley is explicit
that nothing inside it decides when to stop. You watch it, and at some point it
becomes "a matter of taste" whether to reset and start it
again<sup>[3]</sup>.

Some people go looking for it under <code class="cmd">/loop</code>, so it is worth saying plainly: the
command that carries the Ralph loop into Claude Code is <code class="cmd">/goal</code>. <code class="cmd">/loop</code> is a
scheduler, for polling a deployment or babysitting a PR on a time
interval<sup>[4]</sup>.

Claude Code and Codex both shipped it as <code class="cmd">/goal</code>: the same loop with a
definition of done attached, named after the definition rather than after the
repetition. You state an acceptance criterion in plain language, and the agent
keeps working until it is met.

They differ on who gets to say it is met, and Claude Code's docs state the
design intent outright: completion is **"decided by a fresh model rather than
the one doing the work."**

> <code class="cmd">/goal</code> is a wrapper around a session-scoped prompt-based Stop hook. Each
> time Claude finishes a turn, **Claude Code sends the condition and the
> conversation so far to your configured small fast model**, which defaults to
> Haiku on the Claude API; on a third-party provider, check your provider page
> for the platform's default. The model answers yes or no and gives a short
> reason.
>
> - **No**: Claude keeps working and takes the reason as guidance for the next turn.
> - **Yes**: Claude Code clears the goal and records an achieved entry in the transcript.
>
> Quoted from Claude Code's documentation, [How evaluation
> works](https://code.claude.com/docs/en/goal#how-evaluation-works)<sup>[5]</sup>,
> emphasis mine.

Codex's page, read end to end, never says whether a different model does the
evaluating<sup>[6]</sup>, which is the question the Verification section below
turns on.

That evaluator does not call tools, so an acceptance criterion only works if
the agent's own output can demonstrate it. The same documentation gives the
shape of one that holds up across many turns:

> * **One measurable end state**: a test result, a build exit code, a file count, an empty queue
> * **A stated check**: how Claude should prove it, such as "`npm test` exits 0" or "`git status` is clean"
> * **Constraints that matter**: anything that must not change on the way there, such as "no other test file is modified"
>
> Quoted from Claude Code's documentation, [Write an effective
> condition](https://code.claude.com/docs/en/goal#write-an-effective-condition)<sup>[5]</sup>.

<code class="cmd">/goal</code> is loop engineering in one command. Something starts the work, the
work happens, something checks it against a stated criterion, and something
decides whether to go around again.

## 2. Graph engineering: what it buys you

A year ago, most people packaged workflow and orchestration logic as skills: a fixed prompt template, run by a single model at a single effort level, invoked one call at a time. That has real limits:

- **No multi-agent coordination.** A skill can't split a task across specialists or have one agent check another's output, it's one model, one pass.
- **No model tiering.** One model at one tier means most people default to running everything on the strongest available model, Opus at max effort, whether the step needs it or not.
  > You have probably felt this one. A context window creeps toward its limit while a plain `git commit` and `git push` sit there waiting their turn. That job wanted a small model, handed off, so the expensive one could stay on the part that actually needed it.
- **No guaranteed execution.** A skill is still a model reading instructions and deciding what to do, and that's probabilistic: run it 50 times and it might skip a step once. In plenty of contexts that's fine. In others, an occasional missed step isn't acceptable at all.
  > The concept of a dynamic workflow fixes exactly this, and the fix is simple<sup>[2]</sup>: instead of trusting a model to remember every step, **put the steps in a script**. The script controls which agent runs, in what order, with what retries. The model still does the judgment inside each step; **the script guarantees the step itself doesn't get skipped**.
- **One shared context window.** Everything a skill does, research, drafting, checking, revising, piles into the same context. Junk that piled up early makes the reasoning worse later. An agent given its own context, holding only the input and instructions it needs, holds up better than one carrying everything that came before.
  > The script can send each step to a subagent in the same session, or hand it to an agent in a session of its own. The Engineer Development Lifecycle pipeline below uses the first: one subagent call per stage, so each stage starts on a clean context scoped to its own job instead of the transcript of every stage before it.
- **One permission surface.** Agents in different roles need different permissions, such as a reviewer without write access.
  > The Engineer Development Lifecycle pipeline below gives every agent its own tool list. Of ten agents, exactly one can write a file.

Three of those are the same shape: one model, one context, one tool list, for the whole procedure. What a graph adds is that each piece of work gets its own model, context and tool list, and that several pieces can run at once.

That points at what a graph actually is:

- **A loop** is what most people mean by that word, including the Cherny and Steinberger posts that started this piece: a simple workflow, one agent, one context, repeating a reason-act-observe cycle until the task is done.
- **A graph** is what you get when one loop is not enough, when the task needs more than one of those running together, each with its own model, its own context, and its own permissions.

A graph is not a different kind of thing from a loop. It is several loops orchestrated into one system, and that orchestration takes one of two forms:

- **Codified.** A script holds each agent's spec and the order they run in. The script enforces the coordination, not just describes it, which is where the guaranteed execution from earlier in this section comes from.
- **Specified.** A single markdown file names several agents and how they should hand off to each other, read and interpreted by a model at runtime. This gets you multiple roles without the guarantee: nothing outside the model enforces that a step happens the way the file says it should, so it inherits the same probabilistic weakness as a skill.

### The Engineer Development Lifecycle as a worked codified orchestration instance

This example is here to show that an agentic workflow can be orchestrated this way. It makes no claim to be the best development workflow. I expect much of what this pipeline does to end up built into the models themselves. **The structural thinking is still worth understanding.**

To test whether that holds up on real work rather than in the abstract, I built the **Engineer Development Lifecycle**: a ten-agent pipeline that takes a JIRA ticket through five stages, classification, codebase research, planning, implementation, and adversarial review, then opens a pull request. Each stage uses one of six workflow patterns Anthropic documents for dynamic workflows in Claude Code<sup>[7]</sup>, and each agent gets its own model tier rather than the run using one throughout: Haiku for lookups with a known shape, Sonnet for work needing real reasoning, Opus for the single highest-stakes decision, choosing which plan gets built.

<figure>
  <a href="../../images/ai-engineering/edl-six-patterns-static.jpg" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/edl-six-patterns-static.jpg" alt="The Engineer Development Lifecycle diagram: six workflow patterns embedded in one end-to-end coding workflow. Stage 1, JIRA Intake (classify-and-act), routes an issue by work type into a bug, feature, refactor, or risk/ops path, producing an engineering work brief. Stage 2, Codebase Discovery (fanout-and-synthesize), fans out to four research angles (architecture, relevant code, tests and fixtures, git history and docs) that merge into a repository context. Stage 3, Planning (generate-and-filter, tournament), generates three candidate plans, filters to two finalists, and runs a pairwise comparison to produce a selected plan and ordered task pieces. Stage 4, Build Each Task Piece (loop-until-done), writes code, runs targeted unit tests, lint and type checks, and regression tests in parallel, loops back to fix on failure, and loops to the next piece on success, until a completed change set exists. Stage 5, Verify and Release (adversarial verification), runs a requirements reviewer, a tests and edge cases reviewer, and a security and performance reviewer in parallel, synthesizes findings, and either adds a fix task looping back to Stage 4 or proceeds through full CI, opens a PR, and merges, deploys, and closes the JIRA ticket." />
  </a>
  <figcaption>Click to open the full-size version. The full build, the failures it hit against real code, and the measured results are written up separately: <a href="../../experiments/engineer-development-lifecycle/">Engineer Development Lifecycle</a>.</figcaption>
</figure>

That diagram above names the stages. This one names the agents:

<figure>
  <a href="../../images/ai-engineering/edl-agent-graph/edl-agent-graph.png" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/edl-agent-graph/edl-agent-graph-inline.gif" alt="The ten agents of the Engineer Development Lifecycle, drawn as six stage panels in two columns. Agents are blue, orchestrating-script steps are orange, and every connection between two agents passes through an orange step. Down the left column: Intake runs ticket-classifier (sonnet) into risk-router (haiku, reporting blast radius and hazards as facts only), into computeRiskScore(), which produces a risk score from 0 to 11 that sets every fan-out width below. Discovery runs discoveryAngles(), which picks 2 to 5 angles, into code-investigator (haiku, one parallel call per angle), into report-synthesizer (sonnet), which merges the reports into a repository context. Planning runs planningStrategies(), which picks 2 to 3 strategies, into plan-strategist (sonnet, one parallel plan each), into hardEligibilityCheck(), which rejects plans on acceptance-criteria coverage, test commands and file scope, into plan-judge (opus, called twice: a rubric picks two finalists, then a pairwise comparison picks one winner). The selected plan crosses to the right column. Down the right column: Build runs code-implementer (sonnet, the only agent that can write a file) into evidence-runner (haiku, which runs one exact command and reports its raw exit code) into a script step computing passed = exitCode === 0, with a loop back to code-implementer on failure, capped at 3 attempts. Verify runs verifyLenses(), which picks 2 to 6 lenses, into adversarial-reviewer (sonnet, opus for security, one parallel call per lens), into a finding ledger holding one persistent state per finding across every round, with a loop back to code-implementer turning open findings into fix pieces, capped at 4 rounds. Release runs evidence-runner (haiku) on the required release checks, into a release gate computed from ledger state and exit codes with no agent deciding it, into release-manager (haiku), which executes only what the gate already decided." />
  </a>
  <figcaption>Click to open the static version. The orange steps are plain functions in the orchestrating script. No agent definition carries a tool that can call another agent, so every arrow here is the script passing a result along.</figcaption>
</figure>

Two properties of that pipeline matter for the rest of this piece:

- **No agent decides how hard its own ticket gets looked at.** <span class="agent">risk-router</span> reads the ticket and fills in two fields, and that is all it can do: how many modules this touches, one of three values, and which hazards apply, any of nine from a fixed list. There is no field for "this one needs more review". Plain functions in the script add those up with the ticket's complexity and work type into a risk score, and that score sets how many researchers, how many competing plans, and how many reviewers the ticket gets. Same ticket in, same amount of scrutiny out, on every run.
  > **One caveat.** I predefined the output constraint at this step, nine hazards, and anything outside that list gets discarded. A hazard I didn't think of can't be reported at all. A potentially better version would drop the constraint, let the agent decide what its own output is, and have the downstream agent work from that.
  >
  > Which way to go is a per-step call. **Delegate where the agent does the job well, and add constraint and harness where it doesn't.** I put a hard constraint on this one to keep runs reproducible. Maybe it didn't need one. I never tried it the other way, and that's the part I'd want to test next.
- **An agent's claim that its checks passed is not evidence.** <span class="agent">code-implementer</span> self-reports, and the pipeline treats that as information rather than a verdict. A separate <span class="agent">evidence-runner</span> agent runs one exact command and reports its raw exit code. It is never asked whether the result counts; the script decides that from the number. The Verification section below is about why.

Every stage lands somewhere on the same three questions:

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

I plan to open-source the Engineer Development Lifecycle, along with the synthetic JIRA tickets I tested it against. Running it against real code is where it got interesting:

- It crashed eight times on the same ticket, for four different reasons.
- Once it stopped crashing, the release gate turned out to be measuring the wrong thing entirely.
- Four of five tickets satisfied every acceptance criterion in round one, then spent three more rounds fixing code the fix loop had itself introduced.
- Correcting that cut token spend on one ticket by 80 percent and took it from blocked to passing.

The full account is in [Engineer Development Lifecycle](../../experiments/engineer-development-lifecycle/).

A graph forces four decisions that a loop does not, and the rest of this section is those four:

- **Sync.** Whether to wait for every branch before moving on.
- **Verification.** Who decides a result is correct.
- **Failure isolation.** What happens when one node dies.
- **Convergence.** What stops a cycle from running forever.

### Sync semantics: barrier or pipeline

Once you've decided to fan out, the next question is whether the next stage needs to wait for every branch to finish.

Claude Code's Workflow tool turns these two sync modes into two distinct primitives<sup>[2]</sup>:

- **`parallel()` is a barrier.** It waits for every branch to finish before returning, so the next stage sees the complete result set.
- **`pipeline()` has no barrier.** Each item flows through every stage independently.

The choice has a measurable cost. With a barrier, total time is bounded by the slowest branch. With a pipeline, item A might already be in stage three while item B is still stuck in stage one, so total time is the slowest single item's whole journey, not the slowest item at each stage added up.

Reach for a barrier only when a stage genuinely needs every prior result at once. Deduping across sources is one case. Exiting early because the whole set came back empty is another. If all you're doing is flattening results into a list, that's a pipeline's job, and there's no reason to wait.

### Verification: who decides a result is actually correct

Independent verification is the one part of the graph engineering argument I think carries real technical substance. What matters is whether the agent reviewing a piece of work is the one that produced it. If it is, that's self-review, and it's weaker evidence. A separate read-only verifier is what actually counts as an outside check.

Verification is evaluation, and evaluation is the actual mechanism for keeping a model's output aligned with what you asked for. No other part of a pipeline substitutes for it: a model running with no independent check on its work is unsupervised, regardless of what other safeguards surround it. Adversarial review, the last stage of the Engineer Development Lifecycle pipeline above, is that check given a name and a fixed place in the run.

Claude Code's built-in <code class="cmd">/deep-research</code> workflow is a concrete implementation of this: several independent agents cross-check each other's findings, verifier agents vote on each claim, and any claim that doesn't survive cross-checking gets filtered out of the final report<sup>[2]</sup>.

Common practice tends to fall into three patterns:

- **Adversarial verification.** Spawn several independent skeptic agents per finding, each trying to refute it, and keep the finding only if it survives most of them.
- **Multi-lens verification.** Give each verifier a different angle to check, correctness, security, reproducibility, since different lenses catch failure modes the same check would otherwise miss.
- **Tournament-style judging.** Generate several independent attempts from different angles, then score them against a **rubric** to cut the field to a couple of finalists. Have a judge compare those two head to head rather than rate each one on a scale, because "is A better than B" holds up better than asking an agent for a score. Build the final result from the winner, grafting in the best parts of the runner-up.

Read-only is not the same as trustworthy. An agent with no write access can still put "checks passed" in its report, which is why <span class="agent">evidence-runner</span> is given no field to put a verdict in: it runs one exact command, reports the raw exit code, and the script turns that number into pass or fail itself. What the pipeline was taking on trust before that change is written up in [Engineer Development Lifecycle](../../experiments/engineer-development-lifecycle/).

### Failure isolation: one node going down shouldn't take down the whole graph

In a chain, one failure stops everything after it: C fails, so D never runs. In a graph, a broken node should cost you that node's result and nothing else.

Fan out to nine agents with `parallel()` and have one of them die, and you still get the other eight. The call that threw comes back as `null`, the rest come back normally<sup>[2]</sup>, and the caller drops the dead one with `.filter(Boolean)`.

So write the code that collects a fan-out's results as if some will be missing. Sooner or later some of them will be.

That is harder than it sounds, because an empty result has two very different causes that look identical at the join:

- **The reviewer ran and found nothing.** The code is clean on that lens.
- **The reviewer's call died.** Nobody looked on that lens at all.

The Engineer Development Lifecycle pipeline separates the two by tracking which review lenses actually came back. A lens counts as covered only once its reviewer hands back a result. A lens whose call died does not count, and the release gate refuses to pass while any lens the risk score asked for is still uncounted. The whole record is cleared whenever a fix changes a file, because coverage of the old code is not coverage of the new.

### Convergence and cost control

A cycle is a useful tool, but a cycle without a convergence condition is an infinite loop: it keeps spawning agents until it runs out of budget.

**"Keep searching until nothing new turns up" is a bad prompt**, because it sounds like a stop condition without being one. It never says how many empty rounds end the loop, or what "new" gets compared against. Claude Code's own docs fill in the first half when they phrase the same task: "stop once two rounds in a row find nothing new"<sup>[2]</sup>.

Writing that condition is your job. Claude Code's dynamic workflows add three guardrails around it, at three different levels<sup>[2]</sup>:

- **Two hard caps, enforced by the workflow runtime.** Up to 16 agents running at once, fewer on machines with limited CPU cores, which bounds local resource use. And 1,000 agents total per run, which is the runaway-loop backstop.
- **An advisory warning, shown in the interface.** Past 25 agents, or a projected token total over 1.5 million, the task panel below the input box shows a `Large workflow` warning pointing at <code class="cmd">/workflows</code>, where you can stop the run. It does not pause or limit anything itself.
- **A size guideline, sent to the model as part of its instructions.** This one acts before the script exists: while Claude is writing the workflow, Claude Code tells it how many agents to aim for. `small` is under 5, `medium` under 15 and the default, `large` under 50. It is advice rather than a cap, so a prompt calling for a different scale overrides it.

Model tiering across nodes follows the same logic, and the Engineer Development Lifecycle pipeline above is a small version of it: not every node needs the strongest model. Its ten agents split three ways.

- **Bounded, repetitive work runs on Haiku.** Extracting risk signals from a ticket, reading one angle of the codebase, running one exact command. Four of the ten agents.
- **Work that needs real reasoning runs on Sonnet.** Classifying the ticket, writing the code, reviewing it. Five of the ten, the bulk of the pipeline.
- **One decision earns Opus.** Weighing tradeoffs across competing plans, which is why <span class="agent">plan-judge</span> is the only agent assigned Opus by default. The script escalates others to it only on high-risk tickets.

A Workflow script can route a given stage to a specific model<sup>[2]</sup>, lining up cost with where judgment actually happens instead of running every node at the same tier.

## 3. A decision path

Pulling the sections above together, here's a sequence of questions worth asking when designing a new agent system.

**Is the task decomposition known and fixed up front, with no branching?** If so, a straight sequence is enough.

**Does it stay sequential, with a shape you can't know in advance?** You cannot script steps you cannot enumerate, so the model has to pick each one as it goes. That means running it inside a single agent's context, because the context is what carries step three's findings into step four. An outer loop hands control back for as long as there is work left. Then cap the turns or the tokens and write an explicit stop condition, because a loop with nothing to stop it is the most common way this pattern fails.

**Are the steps independent of each other?** No fixed order, no step depending on another step's output. If so, branch and run them in parallel. Then ask: does the next step need every branch's result before it can proceed? If so, that's a barrier. If each item can flow through independently with no such gate, that's a streaming pipeline. Don't force a barrier onto a case that doesn't need one. That's wasted time for no reason.

**Does the workflow ever need to go backward, a check fails and work has to return to an earlier stage?** That's a cycle, and it moves the design from a graph that only branches to one that also loops back. Never add a cycle without an explicit, bounded convergence condition: a max iteration count, a token budget, a termination check.

**Does every possible execution path need to be enumerable and auditable?** Compliance or regulated contexts usually require this. If so, favor explicit, declared transitions over letting the model decide the loop implicitly, even if that means more upfront design work.

**Is the "verifier" the same agent reviewing its own work?** If so, that's self-review, and it's weaker evidence. A separate, independent verifier node is the one piece of the graph engineering discourse I think is genuinely worth the extra design work.

**On the loop-versus-graph framing itself**: I would not spend much effort deciding which side a given system falls on, because a graph is not really a rival category to a loop, it is loops composed. A single loop, one agent, one context, is already the simplest possible graph: one node with an edge back to itself. The question worth asking is whether the task needs parallelism or multiple roles. If not, a single well-designed loop is enough, and simpler. If so, you need more than one loop working together, which is what a graph is, whether that coordination is codified in a script or just specified in a markdown file the model reads at runtime. "Dynamic workflow," the term Claude Code's own docs use for scripts built on `agent()`/`pipeline()`/`parallel()`<sup>[2]</sup>, is the codified form: the topology expressed as code that branches, forks, and joins at runtime instead of as a diagram, with the guarantees that only codified coordination gives you.

## Summary

A graph is loops composed: a single loop is the simplest graph there is, one node with an edge back to itself, and a large system is several of those loops working together. Underneath the term are four mechanics: branching, parallel fan-out, cycles, and independent verification. Claude Code's dynamic workflows already run all four. Graph engineering reads as a tidier description of that composition rather than a new technology, but the composition itself is what unlocks multi-agent coordination and model tiering that a single loop cannot give you on its own. Guaranteed execution is not automatic: it comes from codifying the graph as a script, not from adding more agents. A graph specified in a markdown file for a model to interpret gets the multiple roles without that guarantee.

From Cherny's and Steinberger's original posts in early June to the "is dead" framing on July 18 to 19, the whole arc spans about six weeks. It's a live, unsettled discussion. As of writing, July 2026, the argument is still going.

Building the Engineer Development Lifecycle changed what I thought the hard part was. Getting working code out of a model took almost no effort. Deciding which steps to hand to the model, and which ones still needed me, was the whole job.

**I think software is becoming a commodity. The real product is the workflow.**

Being able to write working code will stop being what makes one engineer better than another, because almost everyone directs a model to write it now. The output still differs: an experienced engineer gets better code out of the same model, because the person is the one accountable for what ships. That experience can go into the workflow itself.

- Taste about code.
- A view on how the system should fit together.
- An understanding of what the business actually needs.
- Guardrails around the mistakes models keep making.

I believe that is where an engineer's value will sit. Checking whether the workflow actually works, and improving it, will become a core part of the job, at least until AGI arrives and models can improve themselves.

## One caveat

**None of the verification machinery above removes the need for a human at the gates that matter.** When people ask for an agentic workflow, what they usually want is full automation: the whole process running end to end with nobody in it. For most processes a business depends on, I don't think today's models are steady enough to run them that way. **So hand an agent autonomy at the low-risk execution layer, and decide every other step by asking three things below:**

- **Quality.** Would you accept this result if a person handed it to you?
- **Time.** Is it faster than a person, counting the time you spend reading the output and asking for another pass?
- **Cost.** Does the token bill beat the few minutes a person would have spent?

The Engineer Development Lifecycle above is machine-checked at every gate and still stops at opening a pull request, because <span class="agent">release-manager</span> merges nothing without explicit authorization and a human reading the diff is the last line of defense. **All the workflow does is cut down how many times you have to tell the agent, in words, to go back and fix it.**

---

### References

1. Claude Code Docs, [Claude Code in Slack](https://code.claude.com/docs/en/slack)
2. Claude Code Docs, [Orchestrate subagents at scale with dynamic workflows](https://code.claude.com/docs/en/workflows)
3. Geoffrey Huntley, [Ralph Wiggum as a "software engineer"](https://ghuntley.com/ralph/), 14 July 2025
4. Claude Code Docs, [Run prompts on a schedule](https://code.claude.com/docs/en/scheduled-tasks)
5. Claude Code Docs, [`/goal`](https://code.claude.com/docs/en/goal)
6. OpenAI Cookbook, [Using Goals in Codex](https://developers.openai.com/cookbook/examples/codex/using_goals_in_codex)
7. Anthropic, [A Harness for Every Task: Dynamic Workflows in Claude Code](https://claude.com/blog/a-harness-for-every-task-dynamic-workflows-in-claude-code)
