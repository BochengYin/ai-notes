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

In June, "loop engineering" meant designing the loops that prompt coding agents. I cover that idea in [Loop Engineering](../loop-engineering/).

On July 18, Peter Steinberger joked, "Are we still talking loops or did we shift to graphs yet?"

<figure>
  <img src="../../images/ai-engineering/steinberger-graphs-tweet.jpg" alt="Peter Steinberger (@steipete) tweet from July 18: 'Are we still talking loops or did we shift to graphs yet?' 1.2K replies, 1K reposts, 7.7K likes, 3M views." />
</figure>

Hamel Husain followed with "Loop Engineering Is Dead. Enter Graph Engineering"<sup>[1]</sup>. Santiago (@svpino) echoed the line the next morning:

<figure>
  <img src="../../images/ai-engineering/santiago-graph-engineering-tweet.jpg" alt="Santiago (@svpino) tweet from July 19 quote-replying Peter Steinberger's July 18 tweet: 'Loop Engineering is dead. Long live Graph Engineering!' 56 replies, 20 reposts, 392 likes, 95K views." />
</figure>

The name came from two jokes and a quote-reply.

Three days later, LangChain published "3 Years of Graph Engineering with LangGraph." Its argument matches this article: "Loop engineering isn't an alternative to graphs, so much as a simple version of them"<sup>[2]</sup>.

The diagram below places this idea in a broader context, tracing the evolution of AI engineering from simple prompts and chains to stateful loops and graphs.

<figure>
  <a href="../../images/ai-engineering/evolution-of-ai-engineering.jpg" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/evolution-of-ai-engineering.jpg" alt="The evolution of AI engineering in five stages: prompt engineering designs instructions and output formats; context engineering curates the information available to each model call; harness engineering provides tools, state, permissions, and recovery; loop engineering adds feedback, verification, retries, and stopping rules; graph engineering makes routing, branches, joins, and parallel execution explicit." />
  </a>
  <figcaption>Each stage expands the part of the system being designed. Click to open the full-size version.</figcaption>
</figure>

I see this as a widening unit of design:

- **Prompt engineering** shapes instructions, constraints, and output formats.
- **Context engineering** curates what each model call can see.
- **Harness engineering** supplies tools, state, permissions, and recovery.
- **Loop engineering** adds feedback, verification, retries, and stopping rules.
- **Graph engineering** connects units of work through explicit control flow and shared state. Nodes do the work, edges decide what runs next, and state records the information that later nodes need.

Each layer keeps the earlier work and adds a larger system boundary. So what comes next? **What will the next chapter of AI engineering be called?**

## 1. What a graph is

This article uses "graph" in two senses:

- **Retrieval.** Nodes are entities derived from documents, and edges record their relationships, as in GraphRAG<sup>[3]</sup>.
- **Orchestration.** Nodes are pieces of work, and edges decide what runs next<sup>[2]</sup>.

**This article uses the orchestration meaning.** It has three parts:

- **Nodes** perform the work, from plain code to a complete agent<sup>[2]</sup>.
- **Edges** decide what runs next, including branches and parallel fan-outs.
- **State** is the information the workflow keeps as it runs. Each node reads what it needs and can update it for the nodes that follow.

A loop is one possible graph shape: an edge sends execution back to an earlier node. Other graphs branch or run nodes in parallel. Some have no cycles. [Loop Engineering](../loop-engineering/) covers what a single-agent loop needs to run unattended.

<figure>
  <a href="../../images/ai-engineering/topology-loop.png" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/topology-loop-inline.gif" alt="A diagram headed 'Single-Agent Loop': a single blue card labelled Agent, with one edge leaving its right side, running right, down, back along the bottom, and up into an arrowhead that enters the card from below. The edge is tagged 'loop'. Nothing else is on the canvas." />
  </a>
  <figcaption>A single-agent loop is one graph shape. Click to open the static version.</figcaption>
</figure>

This article distinguishes two ways to implement control flow:

- **Codified.** A script controls the agents, their order, and the conditions between them.
- **Specified.** A model reads a description of the roles and decides how to follow it at runtime.

Anthropic documented this distinction in 2024<sup>[4]</sup>.

## 2. What a codified graph buys you

Claude Code's docs compare several ways to run multi-step tasks and summarize the difference as "who holds the plan"<sup>[5]</sup>.

**When should we use a graph rather than a loop?** A single-agent loop is enough when the control rule is simply "run the same worker again until a stop condition is met." Use a graph when different outcomes need structurally different next steps:

- Send a failed check back to implementation.
- Route a validation error to a reviewer.
- Fan out edge cases to specialists.
- Gate release on several results.

Those branches, joins, and changes of role are graph structure, even when some edges form loops.

**Why codify the graph?** A specified graph can describe those routes, but every transition still depends on the agent following the instructions. The agent must reliably:

- Take the required branch.
- Run every check.
- Retry, stop, or escalate when a condition requires it.

In workflows where one missed step can bypass a required check or gate, following the instructions in 49 out of 50 runs is not enough. A codified graph moves the routes into explicit edges enforced by the script, so the model no longer controls whether those steps happen. Because the script holds the plan, it can also bind each step to:

- **Control flow.** The script enforces the execution path, including retries and gates.
- **Multiple models.** Each agent can get the model suited to its job.
- **Shared or isolated contexts.** Each agent receives only the information needed for its job.
- **Various tool sets.** Reviewers can have narrower permissions.

Shell access still permits writes through commands such as `git` or `sed`. In the Engineer Development Lifecycle, a shell-only release agent without write access once deleted eleven agent-definition files. Command-level restrictions are still required. The incident is documented in the [experiment writeup](../../experiments/engineer-development-lifecycle/).

## 3. The Engineer Development Lifecycle: a worked codified orchestration

I built the **Engineer Development Lifecycle** to test this structure on real work. Ten agents take a JIRA ticket through five stages and open a pull request. The workflow uses six Claude Code patterns<sup>[6]</sup>. Each agent gets a model suited to its task.

<figure>
  <a href="../../images/ai-engineering/edl-six-patterns-static.jpg" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/edl-six-patterns-static.jpg" alt="The Engineer Development Lifecycle diagram: six workflow patterns embedded in one end-to-end coding workflow. Stage 1, JIRA Intake (classify-and-act), routes an issue by work type into a bug, feature, refactor, or risk/ops path, producing an engineering work brief. Stage 2, Codebase Discovery (fanout-and-synthesize), fans out to four research angles (architecture, relevant code, tests and fixtures, git history and docs) that merge into a repository context. Stage 3, Planning (generate-and-filter, tournament), generates three candidate plans, filters to two finalists, and runs a pairwise comparison to produce a selected plan and ordered task pieces. Stage 4, Build Each Task Piece (loop-until-done), writes code, runs targeted unit tests, lint and type checks, and regression tests in parallel, loops back to fix on failure, and loops to the next piece on success, until a completed change set exists. Stage 5, Verify and Release (adversarial verification), runs a requirements reviewer, a tests and edge cases reviewer, and a security and performance reviewer in parallel, synthesizes findings, and either adds a fix task looping back to Stage 4 or proceeds through full CI, opens a PR, and merges, deploys, and closes the JIRA ticket." />
  </a>
  <figcaption>Runs stop at the open pull request. Merge, deploy, and close require human approval. Click to open the full-size version.</figcaption>
</figure>

The second diagram shows the agents and the script steps between them:

<figure>
  <a href="../../images/ai-engineering/edl-agent-graph/edl-agent-graph.png" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/edl-agent-graph/edl-agent-graph-inline.gif" alt="The ten agents of the Engineer Development Lifecycle, drawn as six stage panels in two columns. Agents are blue, orchestrating-script steps are orange, and every connection between two agents passes through an orange step. Down the left column: Intake runs ticket-classifier (sonnet) into risk-router (haiku, reporting blast radius and hazards as facts only), into computeRiskScore(), which produces a risk score from 0 to 11 that sets every fan-out width below. Discovery runs discoveryAngles(), which picks 2 to 5 angles, into code-investigator (haiku, one parallel call per angle), into report-synthesizer (sonnet), which merges the reports into a repository context. Planning runs planningStrategies(), which picks 2 to 3 strategies, into plan-strategist (sonnet, one parallel plan each), into hardEligibilityCheck(), which rejects plans on acceptance-criteria coverage, test commands and file scope, into plan-judge (opus, called twice: a rubric picks two finalists, then a pairwise comparison picks one winner). The selected plan crosses to the right column. Down the right column: Build runs code-implementer (sonnet, the only agent that can write a file) into evidence-runner (haiku, which runs one exact command and reports its raw exit code) into a script step computing passed = exitCode === 0, with a loop back to code-implementer on failure, capped at 3 attempts. Verify runs verifyLenses(), which picks 2 to 6 lenses, into adversarial-reviewer (sonnet, opus for security, one parallel call per lens), into a finding ledger holding one persistent state per finding across every round, with a loop back to code-implementer turning open findings into fix pieces, capped at 4 rounds. Release runs evidence-runner (haiku) on the required release checks, into a release gate computed from ledger state and exit codes with no agent deciding it, into release-manager (haiku), which executes only what the gate already decided." />
  </a>
  <figcaption>Agents are blue and script steps are orange. Every hand-off passes through the script. Click to open the static version.</figcaption>
</figure>

The workflow's state stays in the script: fan-out results land in separate variables, and the script alone merges them before the next hand-off.

Two design choices matter later in this article:

- **Risk sets the amount of scrutiny.** <span class="agent">risk-router</span> returns the ticket's blast radius and hazards. Plain functions turn those signals into a score that sets every downstream fan-out width. The mapping is fixed, although the model-derived inputs can vary. The nine-hazard list discards anything outside it. I have not tested an open-ended version. For me, the design question is whether repeatability is worth the blind spots introduced by a fixed schema.
- **Exit codes determine verification.** <span class="agent">evidence-runner</span> runs an exact command and returns its raw exit code. The script derives pass or fail from that number.

I describe each stage with three structural questions:

- **Branches?** Can execution choose between different next steps?
- **Parallel?** Can more than one branch run at the same time?
- **Cycles?** Can execution return to an earlier stage?

The stages take these shapes:

| Stage | Branches? | Parallel? | Cycles? | Shape | Permissions |
|---|---|---|---|---|---|
| 1. JIRA Intake | Yes | No | No | Routing | Read only |
| 2. Codebase Discovery | Yes | Yes | No | Orchestrator-workers | Read, shell |
| 3. Planning | Yes | Yes | No | Orchestrator-workers (generate-and-filter) | Read only |
| 4. Build Each Task Piece | Yes | Yes | Yes | State machine with retry | Read, **write**, shell |
| 5. Verify + Release | Yes | Yes | Yes | State machine with retry | Read, shell |

Tests against real code exposed several problems:

- One ticket crashed eight times for four different reasons, and its first stable release gate measured the wrong thing.
- Four of five tickets met every acceptance criterion in round one, then spent three rounds repairing code introduced by the fix loop.
- Correcting the loop cut one ticket's token use by 80 percent and moved it from blocked to passing.

The full account is in [Engineer Development Lifecycle](../../experiments/engineer-development-lifecycle/).

## 4. Four things that make agentic workflows better

- **Sync.** Whether to wait for every branch before moving on.
- **Verification.** Who decides a result is correct.
- **Failure isolation.** What happens when one node dies.
- **Convergence.** What stops a cycle from running forever.

Sync and failure isolation only matter once there is more than one node.

### Sync semantics: barrier or pipeline

Once you've decided to fan out, the next question is whether the next stage needs to wait for every branch to finish.

Claude Code's Workflow tool turns these two sync modes into two distinct primitives<sup>[5]</sup>:

- **`parallel()` is a barrier.** It waits for every branch to finish before returning, so every stage waits on its slowest branch. Codebase discovery above needs one: <span class="agent">report-synthesizer</span> merges the investigators' reports into a single repository context, and it cannot merge a report that has not come back yet.
- **`pipeline()` has no barrier.** Each item flows through every stage independently, so the run ends when the slowest single item finishes its own chain. Auditing a directory needs no barrier: each file can move to its verifier the moment its own auditor returns, while the other files are still being read. The sample script in Claude Code's workflow docs is exactly this, a `pipeline()` over the file list.

### Verification: who decides a result is actually correct

A verifier should not be the agent that produced the work. A separate read-only agent provides independent evidence. The workflow makes the final pass-or-fail decision.

Common patterns include:

- **Adversarial verification.** Independent skeptics try to refute a finding; keep it only if it survives most of them.
- **Multi-lens verification.** Separate agents check correctness, security, and reproducibility, since each lens catches different failure modes.
- **Tournament-style judging.** Generate several attempts, score them against a rubric, then compare the finalists head to head and combine their strongest parts.

Claude Code's <code class="cmd">/deep-research</code> applies cross-checking and voting in this way<sup>[5]</sup>. The Engineer Development Lifecycle goes one step further: its <span class="agent">evidence-runner</span> returns a raw exit code and lets the script decide pass or fail, although the script must still trust that the agent ran and reported the requested command correctly<sup>[5]</sup>.

### Failure isolation: preserve completed branch results

A failed branch should not erase the results of branches that completed. An `agent()` call resolves to `null` if it is stopped mid-run or hits an unrecoverable API error<sup>[5]</sup>. A parallel collector should keep completed results and remove missing entries with `.filter(Boolean)`.

The join must distinguish two outcomes:

- **Clean review.** The reviewer finished and found no issue.
- **Failed review.** The reviewer returned no result.

The Engineer Development Lifecycle counts a lens only after its result arrives. When a fix changes the code, the pipeline clears that coverage, so every required lens must review the latest version before release.

An orchestrator failure reruns a wider slice of the workflow. Claude Code can resume only within the same session, and every agent after the first unfinished one runs again<sup>[5]</sup>. Writing steps must be safe to repeat. This happened eight times on one Engineer Development Lifecycle ticket; each retry started from the committed baseline.

### Convergence and cost control

Every cycle needs a measurable stop condition. "Keep searching until nothing new turns up" leaves "new" and the stopping threshold undefined; Claude Code's docs use "stop once two rounds in a row find nothing new"<sup>[5]</sup>.

Claude Code handles workflow size in three ways<sup>[5]</sup>:

- **Runtime.** Up to 16 agents can run at once, with fewer on machines with limited CPU cores, and each run can spawn at most 1,000 agents.
- **Warning.** More than 25 agents or a projected 1.5 million tokens triggers `Large workflow` in the task panel below the input box. It points to <code class="cmd">/workflows</code>; the warning does not stop the run.
- **Planning.** `small` aims for fewer than 5 agents, `medium` for fewer than 15, and `large` for fewer than 50. `medium` is the default, and prompts can override these targets.

The Engineer Development Lifecycle assigns each model according to the judgment the node requires:

- **Haiku, four agents.** Handles bounded work: risk extraction, codebase discovery, command execution, and release actions.
- **Sonnet, five agents.** Handles reasoning-heavy work: ticket classification, report synthesis, planning, implementation, and review.
- **Opus, one agent.** Compares competing plans and weighs their tradeoffs. High-risk tickets can escalate other agents to Opus.

A Workflow can route each stage to a different model<sup>[5]</sup>.

## 5. A decision path

I choose the structure from the task's shape:

- **Fixed sequence.** Use a straight sequence when the steps are known and nothing branches.
- **Dynamic reasoning.** Keep the work in one agent when later steps need the reasoning history from earlier ones.
- **Dynamic routing.** Let a script hold the outer loop while the model chooses each next action. Set a turn or token cap and an explicit stop condition.
- **Independent work.** Run steps in parallel. Use a barrier when the next stage needs every result; use a pipeline when each item can advance on its own.
- **Rework.** Use a bounded cycle when a failed check sends work back to an earlier stage.
- **Auditability.** Use explicit transitions when every possible execution path must be reviewable.
- **Verification.** Give the final check to a separate read-only agent.

A fan-out can stay codified even when its width is chosen at runtime; LangGraph's `Send` is one example<sup>[2]</sup>. Claude Code calls this code-based composition a "dynamic workflow"<sup>[5]</sup>.

## Summary

Graph engineering is the design of an agent system's execution structure. Loops are one of the shapes inside it. LangChain's retrospective says the idea already existed: "Graph engineering isn't a new idea"<sup>[2]</sup>.

Claude Code's dynamic workflows show that this control flow can live in ordinary code. The script enforces it while the orchestrator runs. A markdown specification can describe the same roles, but the model remains responsible for following them.

Building the Engineer Development Lifecycle changed my view of the work. Most of my time went into workflow design and review; the model handled the code.

**I think software is becoming a commodity. The real product is the workflow.**

For me, an engineer's value moves into:

- Taste about code.
- A view on how the system should fit together.
- An understanding of what the business needs.
- Guardrails for the mistakes models keep making.

The job is to encode that judgment into the workflow, verify it, and improve it.

## One caveat

**None of the verification machinery above removes the need for a human at the gates that matter.** When people ask for an agentic workflow, what they usually want is full automation: the whole process running end to end with nobody in it. For most processes a business depends on, I don't think today's models are steady enough to run them that way. **So hand an agent autonomy at the low-risk execution layer, and decide every other step by asking three things below:**

- **Quality.** Would you accept this result if a person handed it to you?
- **Time.** Is it faster than a person, counting the time you spend reading the output and asking for another pass?
- **Cost.** Does the token bill beat the few minutes a person would have spent?

The Engineer Development Lifecycle above is machine-checked at every gate and still stops at opening a pull request, because <span class="agent">release-manager</span> merges nothing without explicit authorization and a human reading the diff is the last line of defense.

**Wherever the human ends up, all the workflow does is cut down how many times you have to tell the agent, in words, to go back and fix it.**

---

### References

1. Hamel Husain, [Loop Engineering Is Dead. Enter Graph Engineering](https://x.com/HamelHusain/status/2078346425621237935), X article, 18 July 2026
2. Sydney Runkle and Harrison Chase, [3 Years of Graph Engineering with LangGraph](https://www.langchain.com/blog/3-years-of-graph-engineering-with-langgraph), LangChain Blog, 22 July 2026
3. Darren Edge et al., [From Local to Global: A Graph RAG Approach to Query-Focused Summarization](https://arxiv.org/abs/2404.16130), arXiv, 24 April 2024
4. Anthropic, [Building Effective Agents](https://www.anthropic.com/engineering/building-effective-agents), 19 December 2024
5. Claude Code Docs, [Orchestrate subagents at scale with dynamic workflows](https://code.claude.com/docs/en/workflows)
6. Anthropic, [A Harness for Every Task: Dynamic Workflows in Claude Code](https://claude.com/blog/a-harness-for-every-task-dynamic-workflows-in-claude-code)
