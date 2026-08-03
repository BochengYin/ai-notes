---
title: Graph Engineering
summary: Agent orchestration topology derived from three structural questions (branching, parallelism, cycles), plus notes on sync semantics, verification, failure isolation, and convergence/cost control, and a naming debate that happened along the way.
status: active
tags:
  - agents
  - orchestration
  - claude-code
  - workflow
updated: 2026-08-03
---

# Graph Engineering

## Background: two jokes and a quote-reply

Through June the term everyone was using was loop engineering, seeded by a Boris Cherny clip and a Peter Steinberger post: stop prompting coding agents, design the loops that prompt them. That half of the story, and what a loop needs around it to run unattended, is a separate note: [Loop Engineering](../loop-engineering/). Start there if the word is new to you.

A month later, on July 18, Steinberger followed up, poking fun at how fast the vocabulary was turning over:

<figure>
  <img src="../../images/ai-engineering/steinberger-graphs-tweet.jpg" alt="Peter Steinberger (@steipete) tweet from July 18: 'Are we still talking loops or did we shift to graphs yet?' 1.2K replies, 1K reposts, 7.7K likes, 3M views." />
</figure>

About four and a half hours later, Hamel Husain published an X article titled "Loop Engineering Is Dead. Enter Graph Engineering", a joke as well; his own follow-up read "I promise its not what you think it is"<sup>[1]</sup>.

<figure>
  <img src="../../images/ai-engineering/husain-graph-engineering-article.jpg" alt="Hamel Husain (@HamelHusain) X article from July 18, headlined 'Loop Engineering Is Dead. Enter Graph Engineering' under a cover drawing of a looping arrow beside a node graph. Below the headline, the article opens on a reaction GIF of Michael Jordan captioned 'Stop it.'" />
</figure>

Early the next morning, Santiago (@svpino) quote-replied Steinberger, echoing the headline Husain had already published:

<figure>
  <img src="../../images/ai-engineering/santiago-graph-engineering-tweet.jpg" alt="Santiago (@svpino) tweet from July 19 quote-replying Peter Steinberger's July 18 tweet: 'Loop Engineering is dead. Long live Graph Engineering!' 56 replies, 20 reposts, 392 likes, 95K views." />
</figure>

That overnight sequence, Steinberger's quip, Husain's headline, and Santiago's echo of it, is where "Graph Engineering" came from: two jokes and a quote-reply, and the name stuck anyway.

Three days later, LangChain answered with "3 Years of Graph Engineering with LangGraph": the biggest vendor of graph-based orchestration claiming the term for a practice it says predates the name<sup>[2]</sup>. The title rounds up, since LangGraph launched in January 2024. The argument, though, agrees with where this piece ends up: "Loop engineering isn't an alternative to graphs, so much as a simple version of them."

## 1. Graph engineering: what it buys you

A year ago, most people packaged workflow and orchestration logic as skills: a fixed prompt template, run by a single model at a single effort level, invoked one call at a time. Claude Code's docs now put skills, subagents, agent teams and workflows in one comparison table, introduced with the sentence that matters here: they "can all run a multi-step task. The difference is who holds the plan"<sup>[3]</sup>. A skill leaves the plan in the model's hands, and that has real limits:

- **No enforced coordination.** A skill can describe a fan-out across specialists, even one agent checking another's work, and the model reading it may well do all of it. May is the problem: the model decides turn by turn what happens next, so run the same skill 50 times and it might skip the checking step once. In plenty of contexts that's fine. In others, an occasional missed step isn't acceptable at all.
  > The concept of a dynamic workflow fixes exactly this, and the fix is simple<sup>[3]</sup>: instead of trusting a model to remember every step, **put the steps in a script**. The script controls which agent runs, in what order, with what retries. The model still does the judgment inside each step; **the script guarantees the step itself doesn't get skipped**. That guarantee has a boundary: it holds only while the orchestrating process is alive, and the Failure isolation section below covers what happens when it isn't.
- **No model tiering.** The steps the model runs itself all run at the session's tier, and a hand-off to a cheaper model happens only if the model decides to make one. In practice most people default to running everything on the strongest available model, Opus at max effort, whether the step needs it or not.
  > You have probably felt this one. A context window creeps toward its limit while a plain `git commit` and `git push` sit there waiting their turn. That job wanted a small model, handed off, so the expensive one could stay on the part that actually needed it.
- **One shared context window.** Everything the model does itself, research, drafting, checking, revising, piles into the same context, and whatever it delegates reports back into that context too. Junk that piled up early makes the reasoning worse later. An agent given its own context, holding only the input and instructions it needs, holds up better than one carrying everything that came before.
  > The script can send each step to a subagent in the same session, or hand it to an agent in a session of its own. The Engineer Development Lifecycle pipeline below uses the first: one subagent call per stage, so each stage starts on a clean context scoped to its own job instead of the transcript of every stage before it.
- **One permission surface.** Agents in different roles need different permissions, such as a reviewer without write access, and a skill has no way to bind a step to a narrower tool list; that binding exists only if the model chooses to spawn an agent that carries it.
  > The Engineer Development Lifecycle pipeline below gives every agent its own tool list. Of ten agents, exactly one carries the Write and Edit tools. That guarantee is narrower than it sounds: an agent whose list includes a shell can still write to disk through `git` or `sed`, and the pipeline's own release agent, holding Read and Bash, once deleted eleven agent-definition files exactly that way. The [experiment writeup](../../experiments/engineer-development-lifecycle/) has the incident, and the rule it left behind: a tool list restricts tools, and a shell has to be restricted command by command, in the prompt.

Three of those are the same shape: nothing in a skill pins a step to a model, a context, or a tool list. What a graph adds is that the pinning holds: each piece of work is bound to its own model, context and tool list, and several pieces can run at once.

That points at what a graph actually is, and the parts are the three that LangChain's retrospective builds its whole argument on: state, nodes, and edges<sup>[2]</sup>.

- **Nodes do the work, and they are not all one kind of thing.** The retrospective's list runs from "deterministic code, a single LLM call, a tool call" up to a full agent with a loop of its own<sup>[2]</sup>. The pipeline below spans that whole range: blue agent nodes where the judgment lives, and orange script functions between them that compute a risk score or a release verdict with no model involved.
- **Edges decide what runs next.** The pipeline's arrows come in three kinds: always taken, taken on a condition such as an exit code, and fan-outs whose width a function computes at runtime.
- **State is what moves along the edges.** Each node sees the slice handed to it, and something has to say whose write wins when two branches touch the same field; the sync section below comes back to that.

A loop, in that vocabulary, is a cycle: a path of edges that leads back to a node already run. The smallest one, and the one most people mean by the word, is a single agent with an edge back to itself, reasoning, acting, observing until the task is done. What it takes to run that shape unattended, a trigger that fires without you, state that outlives the run, and a stop rule that covers getting stuck, is the subject of [Loop Engineering](../loop-engineering/).

A graph is what you get when one loop is not enough: several of them, each with its own model, context and permissions, joined by nodes that are plain code, the routing, gating, and merging that runs between the loops. Those code nodes matter as much as the loop count, because they are where every decision you refuse to leave to a model ends up living; both design rules in the next section are orange steps on the diagram, plain functions. The wiring takes one of two forms:

- **Codified.** A script holds each agent's spec and the order they run in. The script enforces the coordination, not just describes it, which is where the guaranteed execution from earlier in this section comes from.
- **Specified.** A single markdown file names several agents and how they should hand off to each other, read and interpreted by a model at runtime. This gets you multiple roles without the guarantee: nothing outside the model enforces that a step happens the way the file says it should, so it inherits the same probabilistic weakness as a skill.

The split is older than the graph vocabulary. Anthropic drew the same line in December 2024, a year and a half before any of the posts above: workflows as "systems where LLMs and tools are orchestrated through predefined code paths", agents as systems where "LLMs dynamically direct their own processes"<sup>[4]</sup>. Routing and orchestrator-workers, two shape names in the stage table below, are that essay's vocabulary.

## 2. The Engineer Development Lifecycle: a worked codified orchestration

This example is here to show that an agentic workflow can be orchestrated this way. It makes no claim to be the best development workflow. I expect much of what this pipeline does to end up built into the models themselves. **The structural thinking is still worth understanding.**

To test whether that holds up on real work rather than in the abstract, I built the **Engineer Development Lifecycle**: a ten-agent pipeline that takes a JIRA ticket through five stages, classification, codebase research, planning, implementation, and adversarial review, then opens a pull request. Each stage uses one of six workflow patterns Anthropic documents for dynamic workflows in Claude Code<sup>[5]</sup>, and each agent gets its own model tier rather than the run using one throughout: Haiku for lookups with a known shape, Sonnet for work needing real reasoning, Opus for the single highest-stakes decision, choosing which plan gets built.

<figure>
  <a href="../../images/ai-engineering/edl-six-patterns-static.jpg" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/edl-six-patterns-static.jpg" alt="The Engineer Development Lifecycle diagram: six workflow patterns embedded in one end-to-end coding workflow. Stage 1, JIRA Intake (classify-and-act), routes an issue by work type into a bug, feature, refactor, or risk/ops path, producing an engineering work brief. Stage 2, Codebase Discovery (fanout-and-synthesize), fans out to four research angles (architecture, relevant code, tests and fixtures, git history and docs) that merge into a repository context. Stage 3, Planning (generate-and-filter, tournament), generates three candidate plans, filters to two finalists, and runs a pairwise comparison to produce a selected plan and ordered task pieces. Stage 4, Build Each Task Piece (loop-until-done), writes code, runs targeted unit tests, lint and type checks, and regression tests in parallel, loops back to fix on failure, and loops to the next piece on success, until a completed change set exists. Stage 5, Verify and Release (adversarial verification), runs a requirements reviewer, a tests and edge cases reviewer, and a security and performance reviewer in parallel, synthesizes findings, and either adds a fix task looping back to Stage 4 or proceeds through full CI, opens a PR, and merges, deploys, and closes the JIRA ticket." />
  </a>
  <figcaption>Click to open the full-size version. One box promises more than the pipeline delivers: runs stop at the open PR, and the merge, deploy, and close steps drawn after it run only when a human authorizes them, the caveat this page ends on. The full build, the failures it hit against real code, and the measured results are written up separately: <a href="../../experiments/engineer-development-lifecycle/">Engineer Development Lifecycle</a>.</figcaption>
</figure>

That diagram above names the stages. This one names the agents:

<figure>
  <a href="../../images/ai-engineering/edl-agent-graph/edl-agent-graph.png" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/edl-agent-graph/edl-agent-graph-inline.gif" alt="The ten agents of the Engineer Development Lifecycle, drawn as six stage panels in two columns. Agents are blue, orchestrating-script steps are orange, and every connection between two agents passes through an orange step. Down the left column: Intake runs ticket-classifier (sonnet) into risk-router (haiku, reporting blast radius and hazards as facts only), into computeRiskScore(), which produces a risk score from 0 to 11 that sets every fan-out width below. Discovery runs discoveryAngles(), which picks 2 to 5 angles, into code-investigator (haiku, one parallel call per angle), into report-synthesizer (sonnet), which merges the reports into a repository context. Planning runs planningStrategies(), which picks 2 to 3 strategies, into plan-strategist (sonnet, one parallel plan each), into hardEligibilityCheck(), which rejects plans on acceptance-criteria coverage, test commands and file scope, into plan-judge (opus, called twice: a rubric picks two finalists, then a pairwise comparison picks one winner). The selected plan crosses to the right column. Down the right column: Build runs code-implementer (sonnet, the only agent that can write a file) into evidence-runner (haiku, which runs one exact command and reports its raw exit code) into a script step computing passed = exitCode === 0, with a loop back to code-implementer on failure, capped at 3 attempts. Verify runs verifyLenses(), which picks 2 to 6 lenses, into adversarial-reviewer (sonnet, opus for security, one parallel call per lens), into a finding ledger holding one persistent state per finding across every round, with a loop back to code-implementer turning open findings into fix pieces, capped at 4 rounds. Release runs evidence-runner (haiku) on the required release checks, into a release gate computed from ledger state and exit codes with no agent deciding it, into release-manager (haiku), which executes only what the gate already decided." />
  </a>
  <figcaption>Click to open the static version. The orange steps are plain functions in the orchestrating script. No agent definition carries a tool that can call another agent, so every arrow here is the script passing a result along. The arrows come in three kinds: always taken, taken on a condition such as an exit code or a ledger state, and fan-outs whose width the risk score computes at runtime. One label needs correcting: code-implementer holds the only Write tool, and the experiment saw an agent with only a shell write to disk anyway.</figcaption>
</figure>

Two properties of that pipeline matter for the rest of this piece:

- **No agent decides how hard its own ticket gets looked at.** <span class="agent">risk-router</span> reads the ticket and fills in two fields, and that is all it can do: how many modules this touches, one of three values, and which hazards apply, any of nine from a fixed list. There is no field for "this one needs more review". Plain functions in the script add those up with the ticket's complexity and work type into a risk score, and that score sets how many researchers, how many competing plans, and how many reviewers the ticket gets. Same signals in, same amount of scrutiny out, on every run. The signals themselves still come from a model reading the ticket, so a borderline ticket can land on different values across runs; what never varies is the mapping from signals to scrutiny, and no agent has a way to reach into it.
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

## 3. The four decisions a graph forces

A graph forces four decisions, and this section is those four:

- **Sync.** Whether to wait for every branch before moving on.
- **Verification.** Who decides a result is correct.
- **Failure isolation.** What happens when one node dies.
- **Convergence.** What stops a cycle from running forever.

Two of them have no meaning until there is more than one node: nothing syncs, and nothing needs isolating, in a loop that runs alone. The other two are questions a single loop already faces, and [Loop Engineering](../loop-engineering/) covers that form, where the verdict can already come from a fresh evaluator or a command's exit code. What a graph changes is the reach and the stakes: the verifier can be a full agent with tools of its own, or several in parallel on different lenses, and a cycle that spawns agents burns budget faster than one that takes turns, so a convergence rule here bounds agents and tokens, where a loop's rule bounds turns.

### Sync semantics: barrier or pipeline

Once you've decided to fan out, the next question is whether the next stage needs to wait for every branch to finish.

Claude Code's Workflow tool turns these two sync modes into two distinct primitives<sup>[3]</sup>:

- **`parallel()` is a barrier.** It waits for every branch to finish before returning, so the next stage sees the complete result set.
- **`pipeline()` has no barrier.** Each item flows through every stage independently.

The choice has a measurable cost. With a barrier, total time is bounded by the slowest branch. With a pipeline, item A might already be in stage three while item B is still stuck in stage one, so total time is the slowest single item's whole journey, not the slowest item at each stage added up.

Reach for a barrier only when a stage genuinely needs every prior result at once. Deduping across sources is one case. Exiting early because the whole set came back empty is another. If all you're doing is flattening results into a list, that's a pipeline's job, and there's no reason to wait.

Two primitives also leave the space between them empty. Waiting for the first k branches out of n, putting a timeout on a barrier, racing two approaches and cancelling the loser: none of it exists as a primitive, so whichever of these a design needs gets built by hand in the script.

A barrier settles one question, when the next stage may start. A harder one is left open: when two branches both write the same state, something has to say whose write wins. The Engineer Development Lifecycle never faces it, by construction. Fan-out results land in separate script variables, and the script alone merges them, into a synthesizer agent's input, a judge's shortlist, or the finding ledger; and as noted above, exactly one agent carries a write tool. Frameworks that share one state object across parallel branches need an explicit merge rule per field; LangGraph calls these reducers, and treats a concurrent write without one as an error<sup>[6]</sup>.

### Verification: who decides a result is actually correct

Independent verification is the one part of the graph engineering argument I think carries real technical substance. What matters is whether the agent reviewing a piece of work is the one that produced it. If it is, that's self-review, and it's weaker evidence. A separate read-only verifier is what actually counts as an outside check.

Verification is evaluation, and evaluation is the actual mechanism for keeping a model's output aligned with what you asked for. No other part of a pipeline substitutes for it: a model running with no independent check on its work is unsupervised, regardless of what other safeguards surround it. Adversarial review, the last stage of the Engineer Development Lifecycle pipeline above, is that check given a name and a fixed place in the run.

Claude Code's built-in <code class="cmd">/deep-research</code> workflow is a concrete implementation of this: several independent agents cross-check each other's findings, verifier agents vote on each claim, and any claim that doesn't survive cross-checking gets filtered out of the final report<sup>[3]</sup>.

Common practice tends to fall into three patterns:

- **Adversarial verification.** Spawn several independent skeptic agents per finding, each trying to refute it, and keep the finding only if it survives most of them.
- **Multi-lens verification.** Give each verifier a different angle to check, correctness, security, reproducibility, since different lenses catch failure modes the same check would otherwise miss.
- **Tournament-style judging.** Generate several independent attempts from different angles, then score them against a **rubric** to cut the field to a couple of finalists. Have a judge compare those two head to head rather than rate each one on a scale, because "is A better than B" holds up better than asking an agent for a score. Build the final result from the winner, grafting in the best parts of the runner-up.

An agent with no write access can still put "checks passed" in its report, which is why <span class="agent">evidence-runner</span> is given no field to put a verdict in: it runs one exact command, reports the raw exit code, and the script turns that number into pass or fail itself. One hand-off is still taken on trust: the number reaches the script inside the agent's report, because a workflow script cannot run a command itself<sup>[3]</sup>. An agent that ran the wrong command, or mistyped the code it saw, still gets believed; what the design closes is reinterpretation, a failure coming back described as a pass. Closing the reporting too would take a runtime that hands the script the tool call's own captured result. What the pipeline was taking on trust before any of this is written up in [Engineer Development Lifecycle](../../experiments/engineer-development-lifecycle/).

### Failure isolation: one node going down shouldn't take down the whole graph

In a chain, one failure stops everything after it: C fails, so D never runs. In a graph, a broken node should cost you that node's result and nothing else.

Fan out to nine agents with `parallel()` and have one of them die, and you still get the other eight. The call that threw comes back as `null`, the rest come back normally<sup>[3]</sup>, and the caller drops the dead one with `.filter(Boolean)`.

So write the code that collects a fan-out's results as if some will be missing. Sooner or later some of them will be.

That is harder than it sounds, because an empty result has two very different causes that look identical at the join:

- **The reviewer ran and found nothing.** The code is clean on that lens.
- **The reviewer's call died.** Nobody looked on that lens at all.

The Engineer Development Lifecycle pipeline separates the two by tracking which review lenses actually came back. A lens counts as covered only once its reviewer hands back a result. A lens whose call died does not count, and the release gate refuses to pass while any lens the risk score asked for is still uncounted. The whole record is cleared whenever a fix changes a file, because coverage of the old code is not coverage of the new.

All of that covers a node dying. The orchestrator dying is a different failure, and the execution guarantee from earlier dies with it. Claude Code can resume an interrupted workflow, but only inside the same session, and on resume cached results stop at the first agent that didn't finish; everything started after that point runs again even if it had completed<sup>[3]</sup>, so a step that writes anything had better be safe to run twice. The Engineer Development Lifecycle's eight crashes on one ticket were all this kind of failure: each ended the run, and the next run started the ticket over from the committed baseline.

### Convergence and cost control

A cycle is a useful tool, but a cycle without a convergence condition is an infinite loop: it keeps spawning agents until it runs out of budget.

**"Keep searching until nothing new turns up" is a bad prompt**, because it sounds like a stop condition without being one. It never says how many empty rounds end the loop, or what "new" gets compared against. Claude Code's own docs fill in the first half when they phrase the same task: "stop once two rounds in a row find nothing new"<sup>[3]</sup>.

Writing that condition is your job. Claude Code's dynamic workflows add three guardrails around it, at three different levels<sup>[3]</sup>:

- **Two hard caps, enforced by the workflow runtime.** Up to 16 agents running at once, fewer on machines with limited CPU cores, which bounds local resource use. And 1,000 agents total per run, which is the runaway-loop backstop.
- **An advisory warning, shown in the interface.** Past 25 agents, or a projected token total over 1.5 million, the task panel below the input box shows a `Large workflow` warning pointing at <code class="cmd">/workflows</code>, where you can stop the run. It does not pause or limit anything itself.
- **A size guideline, sent to the model as part of its instructions.** This one acts before the script exists: while Claude is writing the workflow, Claude Code tells it how many agents to aim for. `small` is under 5, `medium` under 15 and the default, `large` under 50. It is advice rather than a cap, so a prompt calling for a different scale overrides it.

Model tiering across nodes follows the same logic, and the Engineer Development Lifecycle pipeline above is a small version of it: not every node needs the strongest model. Its ten agents split three ways.

- **Bounded, repetitive work runs on Haiku.** Extracting risk signals from a ticket, reading one angle of the codebase, running one exact command. Four of the ten agents.
- **Work that needs real reasoning runs on Sonnet.** Classifying the ticket, writing the code, reviewing it. Five of the ten, the bulk of the pipeline.
- **One decision earns Opus.** Weighing tradeoffs across competing plans, which is why <span class="agent">plan-judge</span> is the only agent assigned Opus by default. The script escalates others to it only on high-risk tickets.

A Workflow script can route a given stage to a specific model<sup>[3]</sup>, lining up cost with where judgment actually happens instead of running every node at the same tier.

## 4. A decision path

Pulling the sections above together, here's a sequence of questions worth asking when designing a new agent system.

**Is the task decomposition known and fixed up front, with no branching?** If so, a straight sequence is enough.

**Does it stay sequential, with a shape you can't know in advance?** An unknown shape rules out less than it seems. A script can hold the stable outer structure and let a model inside it pick each next step, and a fan-out whose width is unknown until runtime is exactly what the pipeline above computes from the risk score; LangGraph ships the same move as `Send`<sup>[2]</sup>. What genuinely calls for a single agent is when step four needs the reasoning that produced step three, and a summary handed between agents would lose most of it. Run that inside one context, because the context is what carries step three's findings into step four. An outer loop hands control back for as long as there is work left. Then cap the turns or the tokens and write an explicit stop condition, because a loop with nothing to stop it is the most common way this pattern fails.

**Are the steps independent of each other?** No fixed order, no step depending on another step's output. If so, branch and run them in parallel. Then ask: does the next step need every branch's result before it can proceed? If so, that's a barrier. If each item can flow through independently with no such gate, that's a streaming pipeline. Don't force a barrier onto a case that doesn't need one. That's wasted time for no reason.

**Does the workflow ever need to go backward, a check fails and work has to return to an earlier stage?** That's a cycle, and it moves the design from a graph that only branches to one that also loops back. Never add a cycle without an explicit, bounded convergence condition: a max iteration count, a token budget, a termination check.

**Does every possible execution path need to be enumerable and auditable?** Compliance or regulated contexts usually require this. If so, favor explicit, declared transitions over letting the model decide the loop implicitly, even if that means more upfront design work.

**Is the "verifier" the same agent reviewing its own work?** If so, that's self-review, and it's weaker evidence. A separate, independent verifier node is the one piece of the graph engineering discourse I think is genuinely worth the extra design work.

**On the loop-versus-graph framing itself**: I would not spend much effort deciding which side a given system falls on, because a graph is not really a rival category to a loop, it is loops composed. A single loop, one agent, one context, is already the simplest possible graph: one node with an edge back to itself. The question worth asking is whether the task needs parallelism or multiple roles. If not, a single well-designed loop is enough, and simpler. If so, you need more than one loop working together, which is what a graph is, whether that coordination is codified in a script or just specified in a markdown file the model reads at runtime. "Dynamic workflow," the term Claude Code's own docs use for scripts built on `agent()`/`pipeline()`/`parallel()`<sup>[3]</sup>, is the codified form: the topology expressed as code that branches, forks, and joins at runtime instead of as a diagram, with the guarantees that only codified coordination gives you. The industry splits on how that codified form is written: LangGraph, Microsoft's Agent Framework, and Google's ADK 2.0 have you declare the graph as nodes and edges, while the OpenAI Agents SDK, Temporal, and Claude Code keep orchestration as ordinary code, and the word graph appears nowhere in Claude Code's workflow docs<sup>[3]</sup>.

## Summary

A graph is loops composed: a single loop is the simplest graph there is, one node with an edge back to itself, and a large system is several of those loops joined by plain-code nodes that route, gate, and merge between them. Underneath the term sit the three structural questions every stage answers, does it branch, does it run in parallel, does it cycle, and the four decisions those answers force: sync, verification, failure isolation, and convergence. Claude Code's dynamic workflows already run all of it. Graph engineering reads as a tidier description of that composition rather than a new technology; LangChain's own retrospective concedes as much: "Graph engineering isn't a new idea"<sup>[2]</sup>. The composition itself is still what unlocks multi-agent coordination and model tiering that a single loop cannot give you on its own. Guaranteed execution is not automatic: it comes from codifying the graph as a script, not from adding more agents, and it ends where the orchestrating process does. A graph specified in a markdown file for a model to interpret gets the multiple roles without that guarantee.

From the clip and Steinberger's post that seeded the vocabulary in early June, through the "is dead" framing on July 18 and 19, to LangChain's counter-claim on July 22, the whole arc spans about seven weeks, and the posts that christened the term were jokes. The argument is still going as of early August 2026.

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

The Engineer Development Lifecycle above is machine-checked at every gate and still stops at opening a pull request, because <span class="agent">release-manager</span> merges nothing without explicit authorization and a human reading the diff is the last line of defense.

Where that human sits is only half a judgment call; the other half is what the runtime allows. Claude Code's workflow docs list "no mid-run user input" among the hard limits, so a person fits before a run starts or after it ends, and the documented workaround for sign-off between stages is to run each stage as its own workflow<sup>[3]</sup>. Checkpoint-based frameworks can put the person inside the graph instead: LangGraph's `interrupt()` saves the run's state mid-node, waits indefinitely for an answer, and on resume re-runs the interrupted node from its start with the answer filled in<sup>[7]</sup>.

**Wherever the human ends up, all the workflow does is cut down how many times you have to tell the agent, in words, to go back and fix it.**

---

### References

1. Hamel Husain, [Loop Engineering Is Dead. Enter Graph Engineering](https://x.com/HamelHusain/status/2078346425621237935), X article, 18 July 2026
2. Sydney Runkle and Harrison Chase, [3 Years of Graph Engineering with LangGraph](https://www.langchain.com/blog/3-years-of-graph-engineering-with-langgraph), LangChain Blog, 22 July 2026
3. Claude Code Docs, [Orchestrate subagents at scale with dynamic workflows](https://code.claude.com/docs/en/workflows)
4. Anthropic, [Building Effective Agents](https://www.anthropic.com/engineering/building-effective-agents), 19 December 2024
5. Anthropic, [A Harness for Every Task: Dynamic Workflows in Claude Code](https://claude.com/blog/a-harness-for-every-task-dynamic-workflows-in-claude-code)
6. LangGraph Docs, [Use the Graph API](https://docs.langchain.com/oss/python/langgraph/use-graph-api)
7. LangGraph Docs, [Interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts)
