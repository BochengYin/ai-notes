---
title: Skill Creator
summary: A meta-skill for creating, evaluating, and iterating on agent skills instead of treating SKILL.md as a one-shot prompt file.
component_type: skill
status: verified
tags:
  - agents
  - skills
  - evals
  - workflow
updated: 2026-06-27
source_url: https://github.com/anthropics/skills/blob/main/skills/skill-creator/SKILL.md
---

# Skill Creator

## What It Is

`skill-creator` is a meta-skill: a skill for making better skills.

That sounds recursive, but the practical use is simple. A good skill creator should not only draft a `SKILL.md` file. It should help discover the workflow, write the triggering description, decide whether scripts or references are needed, test the skill on realistic tasks, collect human feedback, and iterate.

I started paying attention to this because Codex and Claude both support Agent Skills, but their skill-creation skills are not equally complete. The difference matters because the creator becomes the default factory for every future skill.

## The Discovery

The open Agent Skills quickstart shows the smallest useful skill: a folder with a `SKILL.md`, a `name`, a `description`, and instructions the agent can follow when the skill activates. That format works across compatible agents, including Claude Code and OpenAI Codex.

The deeper creation guides add the real engineering loop:

- write descriptions that trigger on the right prompts and avoid near-misses
- evaluate whether the skill improves output quality
- compare with-skill runs against a baseline
- use human review for outputs that cannot be reduced to assertions
- move repeated deterministic work into scripts
- iterate from traces, failures, and feedback

Claude's public `skill-creator` covers most of that loop. The public Codex `skill-creator` is useful, but it is narrower. It creates and validates a skill scaffold, thinks about scripts/references/assets, and reminds the agent to iterate. What I did not see in the Codex version is the full description-optimization workflow or the evaluation-driven iteration framework.

That gap changes the behavior. Claude's creator treats a skill like a small product with evals, baselines, metrics, and review. Codex's creator feels closer to a scaffold generator with basic validation.

## What Claude Covers Better

The Claude skill creator includes a complete testing loop:

- create realistic test prompts
- run with-skill and baseline variants
- capture timing and token data
- draft quantitative assertions
- grade outputs with evidence
- aggregate benchmark results
- open a human review surface
- revise the skill based on feedback
- repeat across iterations

It also includes a separate description optimization loop. That matters because the `description` field is the routing layer for progressive disclosure. If the description is too narrow, the skill never activates. If it is too broad, it pollutes the context on unrelated tasks.

The useful idea is not "Claude is better." The useful idea is that skill creation needs both creation and verification. Without verification, a skill creator can generate plausible instructions that are never tested against the real failure modes.

## The Codex Gap

The public Codex creator covers the basics:

- understand the skill through examples
- plan reusable content
- initialize a skill directory
- write `SKILL.md`
- validate frontmatter and naming
- iterate from use

Those are necessary. They are not sufficient for a strong skill factory.

The missing pieces I care about are:

- **Description optimization**: no first-class trigger eval loop with should-trigger and should-not-trigger prompts.
- **Evaluation-driven iteration**: no built-in with-skill versus baseline benchmark framework.
- **HITL review**: no equivalent human-in-the-loop review surface for looking at actual outputs before revising.
- **Benchmark artifacts**: no standard workspace structure for timing, assertions, grading, and comparison.

For a one-file skill, this may be fine. For a skill that changes how an agent edits code, touches documents, runs migrations, or performs multi-step workflows, it is not enough.

## My Standard For A Skill Creator

A skill creator should behave like a small SDLC for agent behavior.

1. Start from real work, not generic advice.
2. Draft the smallest useful `SKILL.md`.
3. Make the `description` measurable with trigger evals.
4. Add scripts only where repeatability or determinism matters.
5. Run realistic eval tasks with and without the skill.
6. Capture outputs, timing, tokens, and failure traces.
7. Put the outputs in front of a human before revising.
8. Iterate until the skill is observably better than the baseline.

The HITL step is important. An assertion can check whether a JSON file exists, but it cannot reliably judge whether a planning interview surfaced the right tradeoffs or whether a document rewrite feels useful. Skill output quality often needs both formal checks and human review.

## How I Use It

When I want to create a new skill, I now treat Claude's `skill-creator` as the richer reference behavior.

My local adaptation is named `claude-skill-creator` so it does not collide with Codex's built-in `skill-creator`. The point is not to replace Codex's creator entirely. The point is to bring the missing loops into my own workflow:

- trigger evals for the description
- baseline comparisons for output quality
- human review before revision
- scripts for repeatable mechanical checks

For small skills, I can skip the heavy machinery. For high-leverage skills, I want the full loop.

## Notes

This component is verified because it changes how I create every other skill. A weak skill creator compounds weak habits. A stronger skill creator compounds better defaults: real examples, progressive disclosure, evals, scripts, and human feedback.

The practical takeaway is straightforward:

> Do not stop at "the skill is valid." Ask whether the skill triggers when it should, avoids triggering when it should not, and improves real task outcomes compared with a baseline.

## Provenance

Sources:

- Agent Skills Quickstart: [Create your first Agent Skill](https://agentskills.io/skill-creation/quickstart)
- Agent Skills guide: [Optimizing skill descriptions](https://agentskills.io/skill-creation/optimizing-descriptions)
- Agent Skills guide: [Evaluating skill output quality](https://agentskills.io/skill-creation/evaluating-skills)
- Agent Skills guide: [Using scripts in skills](https://agentskills.io/skill-creation/using-scripts)
- Anthropic: [`skill-creator` skill](https://github.com/anthropics/skills/blob/main/skills/skill-creator/SKILL.md)
- OpenAI: [Codex `skill-creator` skill](https://github.com/openai/skills/blob/main/skills/.system/skill-creator/SKILL.md)
