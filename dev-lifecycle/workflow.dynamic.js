export const meta = {
  name: 'dev-lifecycle-commander-dynamic',
  description: 'Engineer Development Lifecycle (dynamic-discovery variant): JIRA intake -> routed codebase discovery -> planning tournament -> build loop -> adversarial verify -> release',
  phases: [
    { title: 'Intake', detail: 'classify ticket, produce engineering work brief' },
    { title: 'Discovery', detail: 'discovery-router picks 2-5 angles for this ticket, fan out over only those, synthesize repo context' },
    { title: 'Planning', detail: 'generate 3 candidate plans, filter to finalists, tournament to pick one, break into task pieces' },
    { title: 'Build', detail: 'loop-until-done over task pieces, each with a bounded fix-retry loop' },
    { title: 'Verify', detail: 'adversarial review from 3 lenses, synthesize findings, feed fixes back into Build' },
    { title: 'Release', detail: 'full CI, open PR, and only merge/deploy/close when explicitly authorized' },
  ],
}

// ---------------------------------------------------------------------------
// DYNAMIC-DISCOVERY VARIANT of dev-lifecycle/workflow.js. Everything is
// identical except Discovery's fan-out: instead of a hard-coded 4-angle
// ANGLES array, a `discovery-router` call reads the engineering work brief
// first and selects 2-5 angles from a fixed menu of 5 (the original 4 plus
// `dependencies`). Fan-out width is therefore genuinely unknown until that
// router call returns, unlike every other fan-out in this pipeline (Planning's
// 3 strategists, Verify's 3 lenses), which stay fixed-width by design — see
// "What stays static, and why" in dev-lifecycle/README.md.
//
// This is the pattern described in Anthropic's dynamic-workflows post
// (https://claude.com/blog/a-harness-for-every-task-dynamic-workflows-in-claude-code):
// a classifier/router decides structure at runtime rather than a human
// hard-coding it upfront. Compare directly against workflow.js, which keeps
// Discovery's fan-out at a fixed 4 — same ticket, same downstream phases,
// the only difference is whether Discovery's width is static or routed.
// ---------------------------------------------------------------------------

// The Workflow tool's `args` input is documented to arrive verbatim, but in
// practice a JSON object passed as the tool call's `args` parameter can still
// reach the script serialized as a JSON string rather than already parsed.
// Handle both so a caller passing a real object isn't penalized for a
// transport quirk.
const parsedArgs = typeof args === 'string' ? JSON.parse(args) : args

const ticket = parsedArgs && parsedArgs.ticket
if (!ticket) {
  throw new Error('args.ticket is required — pass one ticket object from validation/synthetic-data/tickets.json')
}
const MAX_FIX_ATTEMPTS = (parsedArgs && parsedArgs.maxFixAttempts) || 3
const MAX_VERIFY_ROUNDS = (parsedArgs && parsedArgs.maxVerifyRounds) || 3
const DRY_RUN = parsedArgs && parsedArgs.dryRun === false ? false : true // default true: never releases for real unless explicitly opted out

const callCounts = {}
function record(identity) {
  callCounts[identity] = (callCounts[identity] || 0) + 1
}
function tally(findings) {
  const out = { blocker: 0, major: 0, minor: 0 }
  for (const f of findings) {
    if (out[f.severity] !== undefined) out[f.severity]++
  }
  return out
}

// --- schemas ----------------------------------------------------------------

const INTAKE_SCHEMA = {
  type: 'object',
  required: ['workType', 'brief', 'acceptanceCriteria', 'constraints', 'ambiguityFlagged', 'workTypeAnalysis'],
  properties: {
    workType: { enum: ['bug', 'feature', 'refactor', 'risk_ops'] },
    brief: { type: 'string' },
    acceptanceCriteria: { type: 'array', items: { type: 'string' } },
    constraints: { type: 'array', items: { type: 'string' } },
    ambiguityFlagged: { type: 'boolean' },
    ambiguityNotes: { type: 'string' },
    workTypeAnalysis: { type: 'string' },
  },
}

const DISCOVERY_SCHEMA = {
  type: 'object',
  required: ['angle', 'findings', 'conventions', 'risks'],
  properties: {
    angle: { type: 'string' },
    findings: { type: 'array', items: { type: 'string' } },
    conventions: { type: 'array', items: { type: 'string' } },
    risks: { type: 'array', items: { type: 'string' } },
  },
}

const DISCOVERY_ROUTING_SCHEMA = {
  type: 'object',
  required: ['selectedAngles', 'excludedAngles'],
  properties: {
    selectedAngles: {
      type: 'array',
      minItems: 2,
      maxItems: 5,
      items: {
        type: 'object',
        required: ['angle', 'reason'],
        properties: {
          angle: { enum: ['architecture', 'relevant_code', 'tests_fixtures', 'git_history_docs', 'dependencies'] },
          reason: { type: 'string' },
        },
      },
    },
    excludedAngles: {
      type: 'array',
      items: {
        type: 'object',
        required: ['angle', 'reason'],
        properties: {
          angle: { type: 'string' },
          reason: { type: 'string' },
        },
      },
    },
  },
}

const REPO_CONTEXT_SCHEMA = {
  type: 'object',
  required: ['components', 'conventions', 'risks'],
  properties: {
    components: { type: 'array', items: { type: 'string' } },
    conventions: { type: 'array', items: { type: 'string' } },
    risks: { type: 'array', items: { type: 'string' } },
  },
}

const PLAN_SCHEMA = {
  type: 'object',
  required: ['strategy', 'summary', 'taskPieces', 'tradeoffs'],
  properties: {
    strategy: { enum: ['minimal_patch', 'reuse_abstraction', 'refactor_first'] },
    summary: { type: 'string' },
    taskPieces: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'description', 'files'],
        properties: {
          id: { type: 'string' },
          description: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    tradeoffs: { type: 'string' },
  },
}

const FILTER_SCHEMA = {
  type: 'object',
  required: ['finalists', 'discarded'],
  properties: {
    finalists: {
      type: 'array',
      items: {
        type: 'object',
        required: ['strategy', 'summary', 'reasoning'],
        properties: {
          strategy: { type: 'string' },
          summary: { type: 'string' },
          reasoning: { type: 'string' },
        },
      },
    },
    discarded: {
      type: 'array',
      items: {
        type: 'object',
        required: ['strategy', 'reason'],
        properties: { strategy: { type: 'string' }, reason: { type: 'string' } },
      },
    },
  },
}

const TOURNAMENT_SCHEMA = {
  type: 'object',
  required: ['selectedStrategy', 'reasoning', 'taskPieces'],
  properties: {
    selectedStrategy: { type: 'string' },
    reasoning: { type: 'string' },
    taskPieces: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'description', 'files'],
        properties: {
          id: { type: 'string' },
          description: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
}

const IMPLEMENT_SCHEMA = {
  type: 'object',
  required: ['checksPassed', 'diffSummary', 'checks'],
  properties: {
    checksPassed: { type: 'boolean' },
    diffSummary: { type: 'string' },
    checks: {
      type: 'object',
      required: ['unitTests', 'lintType', 'regression'],
      properties: {
        unitTests: { enum: ['pass', 'fail'] },
        lintType: { enum: ['pass', 'fail'] },
        regression: { enum: ['pass', 'fail'] },
      },
    },
    failureSummary: { type: 'string' },
  },
}

const REVIEW_SCHEMA = {
  type: 'object',
  required: ['lens', 'findings', 'criteriaStatus'],
  properties: {
    lens: { enum: ['requirements', 'tests_edge_cases', 'security_performance'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['description', 'severity', 'location'],
        properties: {
          description: { type: 'string' },
          severity: { enum: ['blocker', 'major', 'minor'] },
          location: { type: 'string' },
        },
      },
    },
    criteriaStatus: {
      type: 'array',
      description: 'Only populated by the requirements lens; empty array from the other two lenses',
      items: {
        type: 'object',
        required: ['criterion', 'status'],
        properties: {
          criterion: { type: 'string' },
          status: { enum: ['met', 'partially_met', 'unmet'] },
        },
      },
    },
  },
}

const FINDINGS_SCHEMA = {
  type: 'object',
  required: ['confirmedFindings'],
  properties: {
    confirmedFindings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['description', 'severity', 'lens', 'files'],
        properties: {
          description: { type: 'string' },
          severity: { enum: ['blocker', 'major', 'minor'] },
          lens: { enum: ['requirements', 'tests_edge_cases', 'security_performance'] },
          files: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
}

const RELEASE_SCHEMA = {
  type: 'object',
  required: ['ciPassed', 'prOpened', 'merged', 'deployed', 'ticketClosed', 'notes'],
  properties: {
    ciPassed: { type: 'boolean' },
    prOpened: { type: 'boolean' },
    merged: { type: 'boolean' },
    deployed: { type: 'boolean' },
    ticketClosed: { type: 'boolean' },
    notes: { type: 'string' },
  },
}

// --- prompt builders ---------------------------------------------------------

function intakePrompt(t) {
  return [
    `Ticket ${JSON.stringify(t.id)}: ${JSON.stringify(t.title)}`,
    `Description: ${JSON.stringify(t.description)}`,
    `Acceptance criteria: ${JSON.stringify(t.acceptanceCriteria || t.acceptance_criteria)}`,
    `Constraints: ${JSON.stringify(t.constraints)}`,
    `Priority: ${t.priority}. Labels: ${JSON.stringify(t.labels)}.`,
    `Comments: ${JSON.stringify(t.comments)}`,
    'Classify this ticket and produce the engineering work brief as instructed in your role.',
  ].join('\n')
}

function discoveryRoutingPrompt(t, intake) {
  return [
    'Decide which codebase-discovery angles this ticket actually needs (2-5 of: architecture, relevant_code, tests_fixtures, git_history_docs, dependencies).',
    `Engineering work brief: ${intake.brief}`,
    `Work type: ${intake.workType}. Complexity: ${t.complexity}. Domain: ${t.domain}.`,
    'Select only what this specific ticket calls for, and justify each inclusion and exclusion as instructed in your role.',
  ].join('\n')
}

function discoveryPrompt(angle, t, intake) {
  const angleBriefs = {
    architecture: 'Investigate ARCHITECTURE: components, modules, and boundaries relevant to this change.',
    relevant_code: 'Investigate RELEVANT CODE: the specific files, functions, and call sites this change would touch.',
    tests_fixtures: 'Investigate TESTS AND FIXTURES: existing coverage in this area and its gaps.',
    git_history_docs: 'Investigate GIT HISTORY AND DOCS: recent related commits/PRs and any docs explaining current design.',
    dependencies: 'Investigate DEPENDENCIES: third-party packages, versions, and API surfaces this change would depend on or upgrade.',
  }
  return [
    angleBriefs[angle],
    `Engineering work brief: ${intake.brief}`,
    `Work type: ${intake.workType}. Domain: ${t.domain}.`,
    'Report angle, findings, conventions observed, and risks per your role.',
  ].join('\n')
}

function synthesizeDiscoveryPrompt(reports) {
  return [
    'Synthesize these codebase-discovery reports into repository context (components, conventions, risks).',
    JSON.stringify(reports, null, 2),
  ].join('\n')
}

function planPrompt(strategy, t, intake, repoContext) {
  return [
    `Propose a candidate plan using ONLY the "${strategy}" strategy.`,
    `Engineering work brief: ${intake.brief}`,
    `Acceptance criteria: ${JSON.stringify(intake.acceptanceCriteria)}`,
    `Constraints: ${JSON.stringify(intake.constraints)}`,
    `Repository context: ${JSON.stringify(repoContext)}`,
    'Return your strategy, a summary (2-4 sentences — this is a summary field, not a design doc), an ordered taskPieces list (id, description, files), and honest tradeoffs (1-2 sentences). Every required field must actually appear in your output; a long summary that crowds out taskPieces or tradeoffs makes the whole response invalid.',
  ].join('\n')
}

function filterPrompt(candidates, intake) {
  return [
    'FILTER step: score each candidate plan against JIRA fit, scope, risk, and testability. Keep the strongest as finalists, discard the rest with reasons.',
    `Engineering work brief: ${intake.brief}`,
    `Candidates: ${JSON.stringify(candidates, null, 2)}`,
  ].join('\n')
}

function tournamentPrompt(finalists, intake) {
  return [
    'TOURNAMENT step: pairwise-compare these finalist plans and select one winner.',
    `Engineering work brief: ${intake.brief}`,
    `Finalists: ${JSON.stringify(finalists, null, 2)}`,
    'Return the winning strategy, your reasoning, and the ordered taskPieces list the build phase will execute.',
  ].join('\n')
}

function implementPrompt(piece, t, repoContext, feedback) {
  const lines = [
    `Implement task piece ${piece.id}: ${piece.description}`,
    `Files likely involved: ${JSON.stringify(piece.files)}`,
    `Repository context: ${JSON.stringify(repoContext)}`,
  ]
  if (feedback) lines.push(`Previous attempt failed with: ${feedback}. Fix this specific failure.`)
  lines.push(
    'Write the code, run targeted unit tests, lint/type checks, and regression tests, and report each individually. Keep diffSummary to 2-4 sentences — this is a summary field, not documentation. Every required field, including checks, must actually appear in your output; a long diffSummary that crowds out checks makes the whole response invalid.'
  )
  return lines.join('\n')
}

function reviewPrompt(lens, t, intake, changeSet) {
  const lensBriefs = {
    requirements: 'Review lens: REQUIREMENTS. Compare the change set against every acceptance criterion, line by line.',
    tests_edge_cases: 'Review lens: TESTS AND EDGE CASES. Check whether tests actually exercise claimed behavior and hunt for missed edge cases.',
    security_performance: 'Review lens: SECURITY AND PERFORMANCE. Check for injection, auth gaps, secrets handling, and performance regressions.',
  }
  return [
    lensBriefs[lens],
    `Acceptance criteria: ${JSON.stringify(intake.acceptanceCriteria)}`,
    `Change set: ${JSON.stringify(changeSet, null, 2)}`,
    lens === 'requirements'
      ? 'Populate criteriaStatus with every acceptance criterion and its status. Leave findings for anything unmet or ambiguous.'
      : 'Leave criteriaStatus as an empty array — that field belongs to the requirements lens only.',
  ].join('\n')
}

function synthesizeFindingsPrompt(reviews, round) {
  return [
    `Synthesize verification round ${round}'s review findings into one deduplicated confirmedFindings list.`,
    JSON.stringify(reviews, null, 2),
  ].join('\n')
}

function releasePrompt(t, changeSet, dryRun) {
  const authLine = dryRun
    ? 'This run is NOT authorized for release. Run full CI and open the PR only. Do NOT merge, deploy, or close the ticket, even if CI passes.'
    : 'This run IS explicitly authorized to merge, deploy, and close the ticket, but only after CI passes and the PR is open.'
  return [
    `Ticket ${t.id}: ${t.title}`,
    `Change set: ${JSON.stringify(changeSet, null, 2)}`,
    authLine,
    'Report ciPassed, prOpened, merged, deployed, ticketClosed, and notes explaining what you did and, if you stopped early, why.',
  ].join('\n')
}

// --- phase 1: intake ----------------------------------------------------------

phase('Intake')
const intake = await agent(intakePrompt(ticket), {
  agentType: 'ticket-classifier',
  phase: 'Intake',
  label: 'intake-analyst',
  schema: INTAKE_SCHEMA,
})
record('ticket-classifier')
log(`Intake: classified as ${intake.workType}${intake.ambiguityFlagged ? ' (ambiguity flagged)' : ''}`)

// --- phase 2: discovery ---------------------------------------------------------

phase('Discovery')
const routing = await agent(discoveryRoutingPrompt(ticket, intake), {
  agentType: 'discovery-router',
  phase: 'Discovery',
  label: 'discovery-router',
  schema: DISCOVERY_ROUTING_SCHEMA,
})
record('discovery-router')
const ANGLES = routing.selectedAngles.map((a) => a.angle)
log(`Discovery: router selected ${ANGLES.length} angle(s): ${ANGLES.join(', ')}${routing.excludedAngles.length ? ` (excluded: ${routing.excludedAngles.map((a) => a.angle).join(', ')})` : ''}`)

const discoveryReportsRaw = await parallel(
  ANGLES.map((angle) => () =>
    agent(discoveryPrompt(angle, ticket, intake), {
      agentType: 'code-investigator',
      phase: 'Discovery',
      label: `discovery:${angle}`,
      schema: DISCOVERY_SCHEMA,
    }).then((r) => {
      record('code-investigator')
      return r
    })
  )
)
const discoveryReports = discoveryReportsRaw.filter(Boolean)

const repoContext = await agent(synthesizeDiscoveryPrompt(discoveryReports), {
  agentType: 'report-synthesizer',
  phase: 'Discovery',
  label: 'synthesize-repo-context',
  schema: REPO_CONTEXT_SCHEMA,
})
record('report-synthesizer')
log(`Discovery: ${discoveryReports.length}/${ANGLES.length} angle reports synthesized into repo context`)

// --- phase 3: planning ---------------------------------------------------------

phase('Planning')
const STRATEGIES = ['minimal_patch', 'reuse_abstraction', 'refactor_first']
const candidatesRaw = await parallel(
  STRATEGIES.map((strategy) => () =>
    agent(planPrompt(strategy, ticket, intake, repoContext), {
      agentType: 'plan-strategist',
      phase: 'Planning',
      label: `plan:${strategy}`,
      schema: PLAN_SCHEMA,
    }).then((r) => {
      record('plan-strategist')
      return r
    })
  )
)
const candidates = candidatesRaw.filter(Boolean)

const filtered = await agent(filterPrompt(candidates, intake), {
  agentType: 'plan-judge',
  phase: 'Planning',
  label: 'plan-filter',
  schema: FILTER_SCHEMA,
})
record('plan-judge')

const tournament = await agent(tournamentPrompt(filtered.finalists, intake), {
  agentType: 'plan-judge',
  phase: 'Planning',
  label: 'plan-tournament',
  schema: TOURNAMENT_SCHEMA,
})
record('plan-judge')

const taskPieces = tournament.taskPieces
log(`Planning: selected "${tournament.selectedStrategy}" from ${candidates.length} candidates, ${taskPieces.length} task pieces`)

// --- phase 4: build (loop-until-done) -------------------------------------------
// Sequential by design: task pieces can depend on code landed by earlier pieces in
// the same change set, so they are not safe to parallelize like the fan-out phases.

phase('Build')
const allBuildResults = []

async function buildPieces(pieces) {
  const results = []
  for (const piece of pieces) {
    let attempt = 0
    let feedback = null
    let outcome = null
    while (attempt < MAX_FIX_ATTEMPTS) {
      attempt++
      outcome = await agent(implementPrompt(piece, ticket, repoContext, feedback), {
        agentType: 'code-implementer',
        phase: 'Build',
        label: `build:${piece.id}:attempt${attempt}`,
        schema: IMPLEMENT_SCHEMA,
      })
      record('code-implementer')
      // agent() returns null if the subagent was blocked (e.g. a safety
      // classifier refusing the spawn) or died on a terminal error — treat
      // that as a failed attempt for this piece rather than crashing the
      // whole run on outcome.checksPassed.
      if (!outcome) {
        feedback = 'the previous attempt was blocked before it could run (see run diagnostics) and produced no output'
        continue
      }
      if (outcome.checksPassed) break
      feedback = outcome.failureSummary
    }
    const passed = !!(outcome && outcome.checksPassed)
    results.push({
      id: piece.id,
      description: piece.description,
      status: passed ? 'complete' : 'blocked',
      fixAttempts: attempt,
      diffSummary: outcome ? outcome.diffSummary : null,
      maxRetriesHitForPiece: !passed && attempt >= MAX_FIX_ATTEMPTS,
    })
  }
  allBuildResults.push(...results)
  return results
}

let changeSet = await buildPieces(taskPieces)
log(`Build: ${changeSet.filter((p) => p.status === 'complete').length}/${changeSet.length} task pieces complete`)

// --- phase 5: verify + release (adversarial verification, loop-until-dry) ----------

phase('Verify')
const LENSES = ['requirements', 'tests_edge_cases', 'security_performance']
let verifyRound = 0
const newFindingsByRound = []
let requirementsFindings = []
let clean = false

while (verifyRound < MAX_VERIFY_ROUNDS) {
  verifyRound++
  const reviewsRaw = await parallel(
    LENSES.map((lens) => () => {
      const opts = {
        agentType: 'adversarial-reviewer',
        phase: 'Verify',
        label: `review:${lens}:round${verifyRound}`,
        schema: REVIEW_SCHEMA,
      }
      // Security/performance is the highest-stakes review lens, so it escalates
      // past the identity's default model/effort for this call only.
      if (lens === 'security_performance') {
        opts.model = 'opus'
        opts.effort = 'high'
      }
      return agent(reviewPrompt(lens, ticket, intake, changeSet), opts).then((r) => {
        record('adversarial-reviewer')
        return r
      })
    })
  )
  const reviews = reviewsRaw.filter(Boolean)

  const reqReview = reviews.find((r) => r.lens === 'requirements')
  if (reqReview) requirementsFindings = reqReview.criteriaStatus

  const synthesis = await agent(synthesizeFindingsPrompt(reviews, verifyRound), {
    agentType: 'report-synthesizer',
    phase: 'Verify',
    label: `synthesize-findings:round${verifyRound}`,
    schema: FINDINGS_SCHEMA,
  })
  record('report-synthesizer')

  newFindingsByRound.push({
    round: verifyRound,
    count: synthesis.confirmedFindings.length,
    bySeverity: tally(synthesis.confirmedFindings),
  })
  log(`Verify round ${verifyRound}: ${synthesis.confirmedFindings.length} confirmed finding(s)`)

  if (synthesis.confirmedFindings.length === 0) {
    clean = true
    break
  }

  const fixPieces = synthesis.confirmedFindings.map((f, i) => ({
    id: `fix-r${verifyRound}-${i + 1}`,
    description: f.description,
    files: f.files,
  }))
  const fixResults = await buildPieces(fixPieces)
  changeSet = changeSet.concat(fixResults)
}

const maxVerifyRoundsHit = !clean && verifyRound >= MAX_VERIFY_ROUNDS

// --- phase 6: release ------------------------------------------------------------

phase('Release')
let release = {
  ciPassed: false,
  prOpened: false,
  merged: false,
  deployed: false,
  ticketClosed: false,
  notes: 'Release skipped: verification did not reach a clean round within the round budget.',
}
if (clean) {
  release = await agent(releasePrompt(ticket, changeSet, DRY_RUN), {
    agentType: 'release-manager',
    phase: 'Release',
    label: 'release',
    schema: RELEASE_SCHEMA,
  })
  record('release-manager')
  log(`Release: ci=${release.ciPassed} pr=${release.prOpened} merged=${release.merged} deployed=${release.deployed} (dryRun=${DRY_RUN})`)
} else {
  log('Release skipped — verification loop exhausted without a clean round.')
}
release.dryRun = DRY_RUN

// --- run report --------------------------------------------------------------

const anyBlockedPiece = allBuildResults.some((p) => p.status === 'blocked')
const status = anyBlockedPiece || maxVerifyRoundsHit ? 'blocked' : clean ? 'success' : 'blocked'

return {
  ticket: {
    id: ticket.id,
    issue_type: ticket.issue_type,
    complexity: ticket.complexity,
    ambiguity: ticket.ambiguity,
    domain: ticket.domain,
  },
  intake: { workType: intake.workType, ambiguityFlagged: intake.ambiguityFlagged },
  planning: {
    candidateCount: candidates.length,
    finalistCount: filtered.finalists.length,
    selectedStrategy: tournament.selectedStrategy,
    taskPieceCount: taskPieces.length,
    judgeReasoning: tournament.reasoning,
  },
  buildLoop: {
    pieces: allBuildResults.map((p) => ({ id: p.id, status: p.status, fixAttempts: p.fixAttempts })),
    totalFixAttempts: allBuildResults.reduce((sum, p) => sum + p.fixAttempts, 0),
    maxRetriesHit: allBuildResults.some((p) => p.maxRetriesHitForPiece),
  },
  verifyLoop: {
    rounds: verifyRound,
    newFindingsByRound,
    maxRoundsHit: maxVerifyRoundsHit,
  },
  requirementsFindings,
  release,
  meta: {
    agentCallCount: Object.values(callCounts).reduce((a, b) => a + b, 0),
    status,
    callsByIdentity: callCounts,
  },
}
