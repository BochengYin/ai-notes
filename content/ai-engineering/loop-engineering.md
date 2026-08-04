---
title: Loop Engineering
summary: "What an unattended model loop needs: external triggers, durable state, independent verification, and stop rules for both completion and stagnation."
status: active
tags:
  - agents
  - orchestration
  - claude-code
  - loops
updated: 2026-08-03
---

# Loop Engineering

## Background: where the term came from

A clip of Claude Code lead Boris Cherny circulated on X<sup>[1]</sup>:

<figure>
  <img src="../../images/ai-engineering/cherny-loops-clip.jpg" alt="Video still of Boris Cherny speaking on stage, mid-gesture, with the on-screen caption reading 'anymore. I have loops' behind him." />
</figure>

> I don't prompt Claude anymore. I have loops prompting Claude and figuring what to do.

The wording is secondhand, transcribed from the clip's captions. I have not found a primary dated source for the talk.

Then on June 8, OpenClaw creator Peter Steinberger posted:

<figure>
  <img src="../../images/ai-engineering/steinberger-loops-tweet.jpg" alt="Peter Steinberger (@steipete) tweet from June 8: 'Here's your monthly reminder that you shouldn't be prompting coding agents anymore. You should be designing loops that prompt your agents.' 1.8K replies, 2.8K reposts, 19K likes, 8.4M views." />
</figure>

Together, the two lines produced the term "Loop Engineering."

<figure>
  <img src="../../images/ai-engineering/evolution-of-ai-engineering.jpg" alt="The evolution of AI engineering, drawn as five stacked layers under the subtitle 'From instructing models to orchestrating complex systems'. 01 Prompt Engineering: design instructions, constraints, and output format; solves task specification. 02 Context Engineering: curate the information available at each model call; solves relevant grounding. 03 Harness Engineering: build the runtime for tools, state, permissions, and recovery; solves safe action and state. 04 Loop Engineering: design feedback, verification, retries, and stopping rules; solves reliable completion. 05 Graph Engineering: make routing, branches, joins, and parallel execution explicit; solves coordination and control. Below the stack, an arrow points down to a question mark, where a sixth layer would go." />
</figure>

I treat each new term as another layer around the model, one that takes on a
harder runtime problem without replacing the layers below.

This note covers layer 04; [Graph Engineering](../graph-engineering/) covers
layer 05 and the naming fight that followed a month later.

**What comes after Graph Engineering?** Whatever the name, the practical goal stays the same: automate AI workflows rigorously enough to hand off more work.

## 1. What a loop is made of

I model an unattended loop in six parts:

```text
trigger → context → act → observe → state → check
             ▲                                 │
             └─────────────────────────────────┘
                      still work to do
```

Within one run, a model already handles context, action, and observation. The
surrounding system supplies the trigger, preserves state between runs, and
checks whether the work is done or stuck.

## 2. Moving the trigger outside the human

A single agent run already reasons, acts, observes, and repeats. The posts above
shift the question to who starts it. When a person is the trigger, the loop
moves at the speed of their attention and stops when they leave. Loop
engineering moves that trigger outside the person typing. External triggers
take three shapes.

**Scheduled.** A cron expression fires a prompt on a clock: at 9am, every
thirty minutes, or on weekdays. It might check for new GitHub issues and hand
an eligible one to an agent. The agent only sees the prompt.

<figure>
  <a href="../../images/ai-engineering/scheduled-trigger/scheduled-trigger.png" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/scheduled-trigger/scheduled-trigger-inline.gif" alt="A scheduled agent loop with two decision points. Cron, labelled with the expression */30 * * * * and 'fires on a clock', connects to Check issues ('read open GitHub issues') along an edge tagged 'every 30 min'. Check issues leads to a diamond labelled 'Eligible?'. Its 'high risk' branch drops to a red card reading 'Hand to a human, high risk, not auto-fixed', ending that path. Its 'low risk' branch continues to Execute ('agent attempts the fix'), then to a second diamond labelled 'Meets AC?'. From that diamond, a 'fail, try again' edge loops back along the top into Execute, and a 'pass' edge drops to Done ('criteria met, open a PR')." />
  </a>
  <figcaption>Click to open the static version. Two things a scheduled loop needs beyond a trigger: a gate that decides whether this item should be touched at all, and a verification step whose failure path routes back into the work rather than forward to done.</figcaption>
</figure>

**Event-driven.** An external event starts the work as it happens. A webhook is
the usual shape: an outside system posts to an endpoint, and that request is the
trigger.

Claude Tag, Anthropic's @Claude in Slack, is a working example of an
event-driven trigger<sup>[2]</sup>. The trigger is a mention. Its documented session flow reads:

1. You @mention Claude with a coding request.
2. Claude analyzes the message and detects coding intent.
3. A Claude Code session is created on the web.
4. Claude posts progress updates back to the Slack thread as work proceeds.
5. On completion it @mentions you with a summary and action buttons.
6. You click through to the full transcript, or open a pull request.

Nothing polls. The Slack message starts the coding session and receives its
progress reports.

<figure>
  <a href="../../images/ai-engineering/event-driven-trigger/event-driven-trigger.png" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/event-driven-trigger/event-driven-trigger-inline.gif" alt="An event-driven agent run. A Slack thread, where a teammate reports a bug, leads along an edge tagged 'someone types it' to an @Claude card labelled 'the mention is the trigger'. That reaches a diamond labelled 'Coding task?'. Its 'no' branch drops to Chat reply ('answered in thread, no session opened'). Its 'yes' branch continues to Session ('created on the web, reads thread for context'), then Work ('attempts the change'), then down to '@mentions you' ('summary and a PR button'). A return edge runs along the top of the diagram from Work all the way back to the Slack thread, tagged 'progress updates'." />
  </a>
  <figcaption>Click to open the static version. Compare the entry point with the scheduled diagram above: the run starts outside the boundary and reports back to where it came from, which is something a clock has no equivalent for.</figcaption>
</figure>

**Daemonized.** A daemon runs continuously in the background, detached from a
terminal. The trailing `d` in Unix programs such as `sshd`, `crond`, and
`dockerd` marks the convention. It starts without a user, survives logout, and
a supervisor restarts it after a crash. A daemonized agent stays resident,
watches for changes, and preserves state between events. Cron starts a fresh
run and exits.

<figure>
  <a href="../../images/ai-engineering/daemon-trigger/daemon-trigger.png" target="_blank" rel="noopener">
    <img src="../../images/ai-engineering/daemon-trigger/daemon-trigger-inline.gif" alt="A daemonized agent loop with no exit. A Supervisor card, labelled 'systemd or launchd, brings it back', connects along an edge tagged 'starts at boot' to Daemon ('stays resident, no terminal attached'). Daemon leads to Watch ('a queue, a file tree, a build status'), which leads to a diamond labelled 'Changed?'. From the diamond's top, an edge tagged 'nothing yet' loops back along the top of the diagram into Watch. The diamond's 'yes' branch continues to Act ('agent handles what changed'), which drops to State ('what it already saw, kept between events'), and from State an edge tagged 'next event' runs left along the bottom and back up into Watch. Separately, an edge tagged 'if it dies' drops from Daemon to a red card reading 'Process dies, crash, OOM, reboot', and from there an edge tagged 'restarted' returns to Supervisor. No path in the diagram terminates." />
  </a>
  <figcaption>Click to open the static version. Compare the right-hand edge with the scheduled diagram: that one ends at Done, and this one has no Done at all. Every path returns to Watch, including the one where nothing happened, which is what staying resident looks like drawn out.</figcaption>
</figure>

The three can overlap. A daemon can host a scheduler and receive webhooks.
Claude Code provides the scheduled shape directly: <code class="cmd">/schedule</code> runs a prompt
as a recurring cloud agent while your machine is asleep. A webhook still needs
a receiver, either one you supply or an integration such as Claude Tag.

## 3. The trigger fires. Now what stops it going wrong?

A trigger starts the agent. An orchestrator decides whether it should run, what
it may touch, and whether its output passes. That control can live in the
harness, a Stop hook, the scheduler, or a workflow script when work spans many
subagents<sup>[3]</sup>. A workflow makes three decisions explicit:

- **Constraints.** Which agent runs, in what order, with which tools, at which
  model tier, and with how many retries. A reviewer without `Write` cannot call
  it, regardless of what its prompt says. Bash still lets it change files
  through `git` or `sed`. In the
  [Engineer Development Lifecycle](../../experiments/engineer-development-lifecycle/),
  an agent with only Read and Bash deleted eleven files.
- **Whether to execute at all.** The script reads the incoming **state**, checks
  preconditions, and can stop before spending anything.
- **Verification.** Telling the producer to check its work still leaves the same
  model judging its own output. Another agent or a command supplies evidence
  from outside that pass. A workflow can route the check to different tools,
  and the script can read an exit code directly.

Splitting the work across several such agents, each with its own model, context
and tool list, is where a loop turns into a graph, and that is the subject of
the [Graph Engineering](../graph-engineering/) note.

## 4. State: how the loop knows where it is

State records each unit of work and its status, which determines the next
stage. Conversation history and process variables die with the run. Durable
state lets a later run distinguish completed work from work never attempted,
then route it back for a fix, forward to done, or hold it at a gate.
It also gives a stop condition something stable to test across runs.

The [Engineer Development Lifecycle](../../experiments/engineer-development-lifecycle/)
shows both the design and a failure:

- **The implementation.** A ledger of review findings that survives across
  rounds. Only `open` entries generate fix tasks, and the release gate blocks
  while any actionable entry remains in a non-terminal state.
- **The bug.** A finding entered `fixing` when work began, but no transition
  moved it out after a failed fix. It could not generate another task because
  only `open` findings did that, and it blocked release because `fixing` was
  non-terminal. The last three rounds ran without changing anything.

## 5. <code class="cmd">/goal</code>: a loop with an acceptance criterion

Geoffrey Huntley's Ralph loop has circulated since mid-2025 in this minimal
form:

```bash
while :; do cat PROMPT.md | claude-code ; done
```

The shell reruns one prompt forever. Nothing inside decides when to stop;
Huntley calls resetting it "a matter of taste"<sup>[4]</sup>.

Claude Code and Codex both provide <code class="cmd">/goal</code>: you state an acceptance criterion,
and the agent keeps working until it holds. Claude Code's <code class="cmd">/loop</code> re-runs a prompt
on a time interval, for jobs such as polling a deployment or watching a
PR<sup>[5]</sup>.

The execution models differ.

- **Ralph runs at the process level.** The shell starts a fresh `claude-code`
  each time. Only files cross between iterations, so `PROMPT.md` serves as the
  loop's memory.
- **<code class="cmd">/goal</code> runs at the turn level, inside one session.** When the condition
  remains unmet, it starts another turn. The next turn and evaluator read the
  conversation. An active goal survives session resume, while the turn count,
  timer, and token baseline reset<sup>[6]</sup>.

Claude Code explicitly uses a separate evaluator; the Codex guide requires
evidence-based completion but does not describe one<sup>[7]</sup>. Claude Code
says completion is **"decided by a fresh model rather than the one doing the
work."**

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
> works](https://code.claude.com/docs/en/goal#how-evaluation-works)<sup>[6]</sup>,
> emphasis mine.

Independent verification depends on who evaluates completion. The [Graph
Engineering](../graph-engineering/) note examines that distinction further.

The Claude Code evaluator cannot call tools, so the agent's output must show
the evidence. Its documentation recommends three parts:

> * **One measurable end state**: a test result, a build exit code, a file count, an empty queue
> * **A stated check**: how Claude should prove it, such as "`npm test` exits 0" or "`git status` is clean"
> * **Constraints that matter**: anything that must not change on the way there, such as "no other test file is modified"
>
> Quoted from Claude Code's documentation, [Write an effective
> condition](https://code.claude.com/docs/en/goal#write-an-effective-condition)<sup>[6]</sup>.

<code class="cmd">/goal</code> packages a trigger, repeated work, an acceptance check, and the
decision to continue into one command.

## 6. The condition that never gets met

An unattended loop also needs a stuck condition. Otherwise it can keep taking
turns and spending without getting closer.

<code class="cmd">/goal</code> handles this by folding the bound into the condition itself:

> To bound how long a goal runs, include a turn or time clause in the condition,
> such as `or stop after 20 turns`. Claude reports progress against that clause
> each turn and the evaluator judges it from the conversation.
>
> Quoted from Claude Code's documentation, [Write an effective
> condition](https://code.claude.com/docs/en/goal#write-an-effective-condition)<sup>[6]</sup>.

That bounds turns. For a loop acting on external systems, I also add:

- **A no-progress rule.** Two rounds that change nothing count as stuck, even
  if neither fails.
- **An escalation path.** When a bound trips, something other than silence has
  to happen: send a message, halt the run, or hand the item to a person.

The `fixing` bug spent three rounds without changing anything because the
pipeline lacked a no-progress rule. The [Graph Engineering](../graph-engineering/)
note adds cost and agent-count caps under convergence.

---

### References

1. Rahul ([@sairahul1](https://x.com/sairahul1/status/2064279904989147577)), the X post that circulated the Cherny clip
2. Claude Code Docs, [Claude Code in Slack](https://code.claude.com/docs/en/slack)
3. Claude Code Docs, [Orchestrate subagents at scale with dynamic workflows](https://code.claude.com/docs/en/workflows)
4. Geoffrey Huntley, [Ralph Wiggum as a "software engineer"](https://ghuntley.com/ralph/), 14 July 2025
5. Claude Code Docs, [Run prompts on a schedule](https://code.claude.com/docs/en/scheduled-tasks)
6. Claude Code Docs, [`/goal`](https://code.claude.com/docs/en/goal)
7. OpenAI Cookbook, [Using Goals in Codex](https://developers.openai.com/cookbook/examples/codex/using_goals_in_codex)
