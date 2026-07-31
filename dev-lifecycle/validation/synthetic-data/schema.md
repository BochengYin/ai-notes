# Synthetic ticket schema

All tickets in `tickets.json` are fabricated test fixtures for a fictional
product ("Northwind Notes"). No real company, person, or incident is
represented. They exist to exercise the Engineer Development Lifecycle
workflow across the four dimensions the workflow needs to branch on.

## Dimensions

| Dimension    | Values                                              | Where it's used in the workflow |
| ------------ | ---------------------------------------------------- | -------------------------------- |
| `issue_type` | `bug`, `feature`, `refactor`, `risk_ops`             | Intake's "Work type?" branch: drives which work-type-specific analysis `ticket-classifier` does |
| `complexity` | `small`, `medium`, `large`                           | Stresses Planning's tournament and the Build loop's task-piece count |
| `ambiguity`  | `clear`, `vague`, `conflicting`                      | Stresses Intake's classify-and-act step and the requirements-reviewer lens in Verify+Release |
| `domain`     | `web_frontend`, `backend_service`, `data_pipeline`   | Stresses Codebase Discovery's fan-out differently per domain |

`tickets.json` is a curated 16-ticket set, not the full 4×3×3×3 = 108-combination
factorial. That many hand-authored tickets would be low quality. Each
dimension value appears at least four times, and a handful of tickets
deliberately stack the hardest values together (e.g. `risk_ops` + `large` +
`conflicting`) to stress-test the pipeline's worst case.

## Fields

```
id                  string   "SYN-XXXX"
title               string
description         string
acceptance_criteria string[]
constraints          string[]
issue_type          enum     bug | feature | refactor | risk_ops
complexity           enum     small | medium | large
ambiguity            enum     clear | vague | conflicting
domain                enum     web_frontend | backend_service | data_pipeline
priority              enum     P0 | P1 | P2 | P3
reporter              string   fabricated name
labels                 string[]
comments               {author: string, body: string}[]
linked_issues          string[]   other synthetic ticket ids, may be empty
```

For `ambiguity: conflicting` tickets, the contradiction is deliberately
encoded inside `acceptance_criteria` and/or `comments`. The workflow is
expected to have `ticket-classifier` surface the conflict rather than
silently resolve it.

## Generating more

To extend coverage, add tickets following the same field shape and pick
dimension values directly rather than inventing new ones. The workflow's
prompts assume exactly these enum values. There is no generator script; this
fixture set is hand-curated so the fabricated content stays plausible.
