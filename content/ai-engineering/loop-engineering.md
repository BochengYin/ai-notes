---
title: Loop Engineering
summary: What has to sit around a model for a loop to run unattended. The three trigger shapes, state that outlives the run, verification whose evidence comes from outside the producer, and a stop rule that covers getting stuck as well as getting done.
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

It started with a clip of Claude Code lead Boris Cherny, from a talk that circulated on X<sup>[1]</sup>:

<figure>
  <img src="../../images/ai-engineering/cherny-loops-clip.jpg" alt="Video still of Boris Cherny speaking on stage, mid-gesture, with the on-screen caption reading 'anymore. I have loops' behind him." />
</figure>

> I don't prompt Claude anymore. I have loops prompting Claude and figuring what to do.

The wording is secondhand, transcribed from the clip's on-screen captions; I have not found a primary dated source for the talk itself.

Then on June 8, OpenClaw creator Peter Steinberger posted:

<figure>
  <img src="../../images/ai-engineering/steinberger-loops-tweet.jpg" alt="Peter Steinberger (@steipete) tweet from June 8: 'Here's your monthly reminder that you shouldn't be prompting coding agents anymore. You should be designing loops that prompt your agents.' 1.8K replies, 2.8K reposts, 19K likes, 8.4M views." />
</figure>

Cherny's and Steinberger's lines together are the source of the term "Loop Engineering."

<figure>
  <img src="../../images/ai-engineering/evolution-of-ai-engineering.jpg" alt="The evolution of AI engineering, drawn as five stacked layers under the subtitle 'From instructing models to orchestrating complex systems'. 01 Prompt Engineering: design instructions, constraints, and output format; solves task specification. 02 Context Engineering: curate the information available at each model call; solves relevant grounding. 03 Harness Engineering: build the runtime for tools, state, permissions, and recovery; solves safe action and state. 04 Loop Engineering: design feedback, verification, retries, and stopping rules; solves reliable completion. 05 Graph Engineering: make routing, branches, joins, and parallel execution explicit; solves coordination and control. Below the stack, an arrow points down to a question mark, where a sixth layer would go." />
</figure>

AI terminology keeps turning over because each new term picks up where the last one left off and tackles a slightly harder problem. The older term still works. Each layer extends the one below it.

Loop engineering is layer 04. Layer 05, and the naming fight that produced it a month later, is a separate note: [Graph Engineering](../graph-engineering/).

### The layers keep evolving. The ask stays the same.

Implement these AI workflows in a more automated, more rigorous way, to free up more productivity.

## 1. What a loop is made of

A loop that runs unattended has six parts:

```text
trigger → context → act → observe → state → check
             ▲                                 │
             └─────────────────────────────────┘
                      still work to do
```

Context, act and observe are what a model already does on its own inside a
single run. The other three have to be built around it, and they are the rest of
this note: what fires the trigger, what state survives between runs, and what
the check tests before it calls the loop done or stuck.

## 2. Moving the trigger outside the human

A single agent run already loops. It reasons, acts, reads what came back, and
goes again until it decides the task is done. What the posts above are asking is
who starts that run. While a person is the one typing, the loop moves at the
speed of that person's attention and stops when they walk away. Handing that job
to something else takes three shapes.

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
event-driven trigger<sup>[2]</sup>. The trigger is a mention. Its documented session flow reads:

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

## 3. The trigger fires. Now what stops it going wrong?

A trigger on its own gives you an agent that starts. It gives you nothing that
decides whether it should have started, what it is allowed to touch, or whether
what it produced is any good. That is the orchestrator's job, and it can live in
several places: the agent harness, a Stop hook that fires after every turn, the
scheduler that started the run, or, once the work spans many subagents, a
workflow script<sup>[3]</sup>. That last one is the most explicit, so it is the
one worth spelling out.

A workflow is a script. The model still does the judgment inside each step, and
the script decides three things that the model does not:

- **Constraints.** Which agent runs, in what order, with which tools, at which
  model tier, with how many retries. A read-only reviewer that tries to patch
  the bug it just found gets a failed tool call, because its tool list has no
  `Write` in it, whatever its prompt says. That holds exactly as far as the
  tool list reaches: give the same reviewer a shell for running tests and it
  can write through `git` or `sed`, which is how the [Engineer Development
  Lifecycle](../../experiments/engineer-development-lifecycle/) watched an
  agent holding only Read and Bash delete eleven files.
- **Whether to execute at all.** A trigger firing does not mean work should
  happen. The script can look at the incoming **state** and decide this run
  has nothing to do, or that a precondition is unmet, and stop before
  spending anything.
- **Verification, which is evaluation under another name.** Something has to
  decide whether the result is correct. A producer reviewing its own work is
  the weakest form of that, and a loop you can walk away from is one where the
  deciding evidence comes from somewhere else: another agent, or a command's
  exit code.

Verification is the reason a workflow beats a prompt that says "and then check
your work." A prompt asking a model to check itself is still one model, one
pass, marking its own homework. **A workflow can route the checking to a
different agent with different tools, or to something that is not a model at
all.** Run a command, read the exit code, and let the script decide what that
exit code means. No amount of confident prose from an agent changes an exit
code.

Splitting the work across several such agents, each with its own model, context
and tool list, is where a loop turns into a graph, and that is the subject of
the [Graph Engineering](../graph-engineering/) note.

## 4. State: how the loop knows where it is

State is what turns a sequence of steps into something that can loop correctly:
a recorded status for each unit of work that decides which stage it goes to
next.

Every loop already has state of some kind, held in the conversation history or
in a variable that lives as long as the process. Both die with the run. Without
a status written down somewhere that outlives it, a loop can repeat but cannot
tell a unit of work that finished from one that was never attempted, so it has
nothing to route on and nothing for a stop condition to test. With it, the loop
reads each item's status and routes on that: back for a fix, forward to done, or
held at the gate.

The Engineer Development Lifecycle experiment carries two things worth reading
before you design a state model of your own.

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

## 5. <code class="cmd">/goal</code>: a loop with an acceptance criterion

The technique behind this has been circulating since mid-2025 as the Ralph
loop, Geoffrey Huntley's name for the smallest version of it:

```bash
while :; do cat PROMPT.md | claude-code ; done
```

Re-run the same prompt forever and let the work converge. Huntley is explicit
that nothing inside it decides when to stop. You watch it, and at some point it
becomes "a matter of taste" whether to reset and start it
again<sup>[4]</sup>.

Some people go looking for it under <code class="cmd">/loop</code>, so it is worth saying plainly: the
command that carries the Ralph loop into Claude Code is <code class="cmd">/goal</code>. <code class="cmd">/loop</code> is a
scheduler, for polling a deployment or babysitting a PR on a time
interval<sup>[5]</sup>.

Claude Code and Codex both shipped a version of it as <code class="cmd">/goal</code>: the same idea
of working on without another human prompt, with a definition of done attached,
named after the definition rather than after the repetition. You state an
acceptance criterion in plain language, and the agent keeps working until it is
met.

The execution models differ.

- **Ralph runs at the process level.** The shell starts a fresh `claude-code`
  on every iteration, so the only thing crossing from one to the next is what
  the last one left on disk. The `PROMPT.md` in the one-liner above is exactly
  that: the file is what the loop has in place of a memory.
- **<code class="cmd">/goal</code> runs at the turn level, inside one session.** When the condition
  is not met it starts another turn instead of returning control to you, and
  the conversation so far is what both the next turn and the evaluator read.
  Resume a session with a goal still active and the condition carries over,
  while the turn count, timer, and token baseline all reset<sup>[6]</sup>.

Claude Code and Codex differ on who gets to say the condition is met, and Claude
Code's docs state the design intent outright: completion is **"decided by a
fresh model rather than the one doing the work."**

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

Codex's page, read end to end, never says whether a different model does the
evaluating<sup>[7]</sup>, which is the question independent verification turns
on, and the [Graph Engineering](../graph-engineering/) note takes that up.

That evaluator does not call tools, so an acceptance criterion only works if
the agent's own output can demonstrate it. The same documentation gives the
shape of one that holds up across many turns:

> * **One measurable end state**: a test result, a build exit code, a file count, an empty queue
> * **A stated check**: how Claude should prove it, such as "`npm test` exits 0" or "`git status` is clean"
> * **Constraints that matter**: anything that must not change on the way there, such as "no other test file is modified"
>
> Quoted from Claude Code's documentation, [Write an effective
> condition](https://code.claude.com/docs/en/goal#write-an-effective-condition)<sup>[6]</sup>.

<code class="cmd">/goal</code> is loop engineering in one command. Something starts the work, the
work happens, something checks it against a stated criterion, and something
decides whether to go around again.

## 6. The condition that never gets met

Every stop rule above answers "when is it done." A loop running unattended also
needs an answer to "when do we admit it is stuck," because the interesting
failure here is a quiet one: the loop keeps taking turns, keeps spending, and
gets no closer.

<code class="cmd">/goal</code> handles this by folding the bound into the condition itself:

> To bound how long a goal runs, include a turn or time clause in the condition,
> such as `or stop after 20 turns`. Claude reports progress against that clause
> each turn and the evaluator judges it from the conversation.
>
> Quoted from Claude Code's documentation, [Write an effective
> condition](https://code.claude.com/docs/en/goal#write-an-effective-condition)<sup>[6]</sup>.

That is one bound, on turns. A loop that touches anything outside itself wants
two more, and both are cheap to write down:

- **A no-progress rule.** Two rounds that change nothing count as stuck, even
  when neither of them failed.
- **An escalation path.** When a bound trips, something other than silence has
  to happen: a message, a halted run, the item handed back to a person.

The `fixing` bug above is what a missing no-progress rule costs on real work.
The last three rounds ran, changed nothing, and no rule in the pipeline could
notice. Caps on cost and agent count are the other half of this, and they sit
in the [Graph Engineering](../graph-engineering/) note under convergence.

---

### References

1. Rahul ([@sairahul1](https://x.com/sairahul1/status/2064279904989147577)), the X post that circulated the Cherny clip
2. Claude Code Docs, [Claude Code in Slack](https://code.claude.com/docs/en/slack)
3. Claude Code Docs, [Orchestrate subagents at scale with dynamic workflows](https://code.claude.com/docs/en/workflows)
4. Geoffrey Huntley, [Ralph Wiggum as a "software engineer"](https://ghuntley.com/ralph/), 14 July 2025
5. Claude Code Docs, [Run prompts on a schedule](https://code.claude.com/docs/en/scheduled-tasks)
6. Claude Code Docs, [`/goal`](https://code.claude.com/docs/en/goal)
7. OpenAI Cookbook, [Using Goals in Codex](https://developers.openai.com/cookbook/examples/codex/using_goals_in_codex)
