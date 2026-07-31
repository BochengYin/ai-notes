export const meta = {
  name: 'dev-lifecycle-commander-v2',
  description: 'Engineer Development Lifecycle v2: risk-routed discovery/planning/verify, a persistent finding ledger that survives across rounds, and a Release gate computed from evidence-runner exit codes instead of agent self-report',
  phases: [
    { title: 'Intake', detail: 'classify ticket with stable AC-# ids, extract risk signals, compute risk score deterministically' },
    { title: 'Discovery', detail: 'risk-sized fan-out (2-5 angles), synthesize repo context' },
    { title: 'Planning', detail: 'generate candidates, reject any failing hard eligibility (AC coverage, test commands, file scope) before judging soft tradeoffs, tournament to pick one' },
    { title: 'Build', detail: 'loop-until-done over task pieces, each verified by evidence-runner exit codes, not self-report' },
    { title: 'Verify', detail: 'risk-sized adversarial review merges into a persistent finding ledger; only retest changed coverage each round' },
    { title: 'Release', detail: 'deterministic gate evaluates ledger + evidence before any release action; release-manager only executes what the gate already decided' },
  ],
}

// ---------------------------------------------------------------------------
// v2 REWRITE of workflow.js / workflow.dynamic.js. Built in response to real
// validation data (see dev-lifecycle/README.md "Status and next steps"): 0/5
// runs against workflow.js reached Release, and verification findings grew
// round-over-round in 4/5 runs instead of converging. An external Codex
// review (via /codex) diagnosed two root causes and this file fixes both:
//
//   1. Verification had no persistent finding identity — every round
//      synthesized a brand-new findings list from scratch, so "0 findings
//      this round" was the only release criterion, and fixing one thing
//      could create new surface area for the next round's fresh reviewers
//      to flag, with no way to tell "still open" from "newly introduced"
//      from "reworded duplicate."
//   2. Release was gated on agent self-report (ciPassed: true is a model's
//      assertion, not evidence a command ran), and workflow.js additionally
//      had a real ordering bug: anyBlockedPiece was computed AFTER the
//      release decision, so a blocked build piece didn't actually block
//      release if verification happened to come back clean.
//
// This file keeps deterministic multi-agent orchestration as the backbone
// (call order, model tiering, and required-step execution are still fixed
// JS control flow, not agent judgment) — it does not abandon workflow+
// subagents, it fixes what was actually broken in this implementation of it.
//
// Constraint discovered while designing this: the Workflow tool's script
// body has no filesystem or subprocess access of its own (confirmed against
// the tool's own documented capabilities — "No filesystem or Node.js API
// access", only agent()/parallel()/pipeline()/phase()/log()/workflow()/args/
// budget are available). So "machine-checked evidence" cannot be a literal
// subprocess call from this file. Instead, `evidence-runner` is a narrowly
// scoped subagent whose ONLY job is running one exact pre-specified command
// and reporting its raw exit code + output digests — it never asserts
// passed/failed itself. This script computes `passed` from `exitCode === 0`
// with its own code, so evidence-runner cannot fabricate a pass by "helpfully"
// reinterpreting a failure, the same way code-implementer cannot expand its
// own task scope. See dev-lifecycle/README.md for the full design writeup
// and the Codex consult transcripts this was built from.
// ---------------------------------------------------------------------------

const parsedArgs = typeof args === 'string' ? JSON.parse(args) : args

const ticket = parsedArgs && parsedArgs.ticket
if (!ticket) {
  throw new Error('args.ticket is required — pass one ticket object from validation/synthetic-data/tickets.json')
}
const MAX_FIX_ATTEMPTS = (parsedArgs && parsedArgs.maxFixAttempts) || 3
const MAX_VERIFY_ROUNDS = (parsedArgs && parsedArgs.maxVerifyRounds) || 4
const DRY_RUN = parsedArgs && parsedArgs.dryRun === false ? false : true
// Repository-specific gate commands. Overridable via args for adopters
// pointing this file at a different repo — see README "Adapting this to
// your own repo" for workflow.js; the same applies here. Deliberately does
// NOT use `parsedArgs.requiredChecks || [defaults]` — an empty array is
// truthy in JS, so that pattern would silently accept `requiredChecks: []`
// and let Release run zero checks, passing vacuously. An explicit
// `Array.isArray(...) && .length > 0` check is required to opt out of the
// defaults; a caller wanting zero checks must not be able to reach that
// state by accident.
const requiredChecksArg = parsedArgs && parsedArgs.requiredChecks
const REQUIRED_CHECKS = Array.isArray(requiredChecksArg) && requiredChecksArg.length > 0
  ? requiredChecksArg
  : [
      { id: 'build', argv: ['npm', 'run', 'build'] },
      { id: 'test:fixture-app', argv: ['node', '--test', 'dev-lifecycle/validation/fixture-app/**/*.test.js'] },
    ]
for (const c of REQUIRED_CHECKS) {
  if (!c.id || !Array.isArray(c.argv) || c.argv.length === 0) {
    throw new Error(`Invalid requiredChecks entry: every check needs a non-empty id and a non-empty argv array. Got: ${JSON.stringify(c)}`)
  }
}
const requiredCheckIds = REQUIRED_CHECKS.map((c) => c.id)
if (new Set(requiredCheckIds).size !== requiredCheckIds.length) {
  throw new Error(`Duplicate requiredChecks id(s): ${requiredCheckIds.join(', ')} — check ids must be unique so results aren't misattributed.`)
}

const callCounts = {}
function record(identity) {
  callCounts[identity] = (callCounts[identity] || 0) + 1
}

// Every sequential agent() call site in this file already guards for a null
// result, because agent() returns null when a subagent dies on a terminal API
// error. But that is not the failure that actually kills runs here.
//
// The observed killer is the harness's StructuredOutput retry cap: when a
// subagent's tool call fails ajv validation 5 times, agent() THROWS
// (TelemetrySafeError) rather than returning null. A throw from a sequential
// call propagates straight out of the script and ends a multi-hour run, so
// every existing `if (!x)` guard is dead code for the one failure mode that
// occurs in practice. Only the parallel() fan-outs survive it, because their
// per-thunk .catch() already converts a rejection into null.
//
// Measured, not assumed: 8 real validation runs in one session, of which 5+
// died this way, three of them consecutively on a single over-length string
// field. Two properties of the harness make exhaustion likelier than a naive
// "5 independent tries" reading suggests — confirmed by reading the agent
// transcripts, where each retry's parentUuid chains onto the previous
// failure's error message:
//   1. Retries share one conversation. Every failed attempt and every
//      validation error stays in context, so attempt N sees N-1 examples of
//      its own malformed output and tends to imitate them.
//   2. Retries are not free tries at the same target. A model steadily
//      converging toward a length cap (one run's first attempt measured 1572
//      chars and its fifth 425, against a 400 cap, each attempt shorter than
//      the last) can exhaust the budget while still moving in the right
//      direction, and lose the whole run 25 characters short.
//
// safeAgent converts that throw into the null path the call sites already
// handle, so a single subagent giving up degrades one step instead of
// discarding every phase completed before it.
async function safeAgent(prompt, opts) {
  try {
    return await agent(prompt, opts)
  } catch (err) {
    const label = (opts && (opts.label || opts.agentType)) || 'agent'
    log(`WARNING: ${label} failed to return a schema-valid result (${(err && err.message) || err}) — treating as no result and continuing.`)
    return null
  }
}

// --- length control: truncate on read, don't reject on write ----------------
//
// Free-text fields in this file used to carry `maxLength` in their schemas.
// That was the wrong mechanism, for a reason worth recording so it isn't
// reintroduced:
//
// `maxLength` is enforced by the harness's ajv validation, which runs BEFORE
// the orchestrator ever sees the value. An over-length field is not clipped,
// it is REJECTED, and the subagent is asked to try again — spending one of its
// 5 StructuredOutput attempts, and leaving the rejected text plus the
// validation error in its context for the next attempt (see safeAgent's note).
// Three consecutive runs in one session died exactly this way, all on one
// field, one of them while the model was steadily converging: its first
// attempt measured 1572 chars and its fifth 425, against a 400 cap, each
// attempt shorter than the last. It ran out of budget 25 characters short of
// passing.
//
// The thing those caps were meant to prevent is downstream prompt bloat, and a
// cap on an individual field is a poor tool for it: the real growth in this
// pipeline is structural (changeSet accumulating across verify rounds, whole
// reports re-embedded in every lens of every round — see changeSetForPrompt),
// not any single string being long. Meanwhile the original justification for
// the caps — that long fields cause malformed tool calls — was never
// established; a dedicated research pass found no verified evidence for it,
// and the caps themselves went on to become the leading observed cause of
// run-ending failures.
//
// So: schemas state the length expectation in `description` (the model sees it
// and generally complies, at zero cost when it doesn't), and the orchestrator
// clips on the way into prompts and reports. Over-length input then costs a
// few dropped sentences instead of a retry, and no value of the limit can end
// a run. Limits below are set from measured maxima across 8 real runs, sized
// so they effectively never bite; they are blast-radius fuses, not budgets.
function clip(s, limit) {
  if (typeof s !== 'string' || s.length <= limit) return s
  return s.slice(0, limit) + `…[+${s.length - limit} chars truncated]`
}

// JSON.stringify with per-string clipping, for the many prompt sites that
// embed a whole structured object (acceptance criteria, repo context, plan
// candidates, change sets). One replacer covers every nested string, so
// adding a field to a schema can't silently reintroduce an unbounded path.
function clipJSON(value, limit, space) {
  return JSON.stringify(
    value,
    (_k, v) => (typeof v === 'string' && v.length > limit ? v.slice(0, limit) + `…[+${v.length - limit} chars truncated]` : v),
    space
  )
}

// One blanket limit, set above every length measured across the 8-run
// validation batch (the largest single observation was a 2758-char
// diffSummary). It is deliberately NOT a budget: at this size it should never
// bite well-formed output, and its job is only to stop one pathological value
// from swamping a prompt. Prompt size is controlled structurally instead —
// see changeSetForPrompt, which drops raw command output from the payload
// that gets re-sent on every lens of every verify round. Per-field length
// expectations live in each schema's `description`.
const PROMPT_CLIP = 4000

// --- risk scoring (deterministic — no agent decides fan-out width directly) -

const COMPLEXITY_SCORE = { small: 0, medium: 1, large: 2 }
const AMBIGUITY_SCORE = { clear: 0, vague: 1, conflicting: 2 }
const WORK_TYPE_SCORE = { bug: 0, feature: 1, refactor: 1, risk_ops: 2 }
const BLAST_RADIUS_SCORE = { one_module: 0, multi_module: 1, cross_system: 2 }
const KNOWN_HAZARDS = [
  'auth_or_secrets', 'untrusted_input', 'external_dependency', 'public_api',
  'schema_or_migration', 'data_loss', 'concurrency', 'performance_or_slo',
  'deployment_or_rollback',
]

function computeRiskScore(t, intake, riskSignals) {
  const blastRadiusScore = BLAST_RADIUS_SCORE[riskSignals.blastRadius]
  // Missing/invalid routing signals default to the high end, not the low
  // end — an unrecognized blastRadius or a router that returned nothing
  // usable should widen coverage, not narrow it by accident.
  const blastScore = blastRadiusScore === undefined ? 2 : blastRadiusScore
  const hazards = Array.isArray(riskSignals.hazards)
    ? riskSignals.hazards.filter((h) => KNOWN_HAZARDS.includes(h))
    : []
  return {
    score:
      (COMPLEXITY_SCORE[t.complexity] ?? 2) +
      (AMBIGUITY_SCORE[t.ambiguity] ?? 2) +
      (WORK_TYPE_SCORE[intake.workType] ?? 2) +
      blastScore +
      Math.min(3, hazards.length),
    hazards,
    // Always a real enum value in the run report, never undefined — a
    // missing/invalid signal already widens the SCORE above (blastScore
    // defaults to 2, the max), but the reported blastRadius string still
    // needs to be schema-valid on its own. 'cross_system' (the highest-risk
    // label) is reported here specifically because it's consistent with
    // the same "unknown = treat as highest risk" policy the score already
    // applies, not an arbitrary placeholder.
    blastRadius: blastRadiusScore === undefined ? 'cross_system' : riskSignals.blastRadius,
  }
}

function discoveryAngles(risk) {
  const angles = new Set(['relevant_code', 'tests_fixtures'])
  if (risk.blastRadius === 'multi_module' || risk.blastRadius === 'cross_system' || risk.score >= 2) {
    angles.add('architecture')
  }
  if (risk.hazards.includes('deployment_or_rollback') || risk.score >= 3) {
    angles.add('git_history_docs')
  }
  if (risk.hazards.includes('external_dependency') || risk.hazards.includes('schema_or_migration')) {
    angles.add('dependencies')
  }
  return Array.from(angles)
}

function planningStrategies(risk, workType) {
  const strategies = ['minimal_patch', 'reuse_abstraction']
  if (risk.score >= 4 || workType === 'refactor' || risk.blastRadius === 'cross_system') {
    strategies.push('refactor_first')
  }
  return strategies
}

function verifyLenses(risk) {
  const lenses = new Set(['requirements', 'tests_edge_cases'])
  // A live adversarial test (real code executed through this workflow with
  // a mocked null risk-router) proved this function used to schedule the
  // SAME 2 minimal lenses regardless of risk score, because every
  // additional lens here was gated purely on specific hazard tags —
  // widening discoveryAngles()/planningStrategies() but silently narrowing
  // Verify back down whenever hazards came back empty (including the
  // exact missing/invalid-signal case blastRadius: 'cross_system' is meant
  // to signal). An unknown/maximal risk score must widen every fan-out
  // consistently, not just two of the three.
  if (risk.blastRadius === 'cross_system' || risk.score >= 6) {
    return ['requirements', 'tests_edge_cases', 'security', 'performance', 'data_integrity', 'compatibility_rollback']
  }
  if (risk.hazards.includes('auth_or_secrets') || risk.hazards.includes('untrusted_input') || risk.hazards.includes('public_api')) {
    lenses.add('security')
  }
  if (risk.hazards.includes('performance_or_slo')) {
    lenses.add('performance')
  }
  if (risk.hazards.includes('schema_or_migration') || risk.hazards.includes('data_loss')) {
    lenses.add('data_integrity')
  }
  if (risk.hazards.includes('public_api') || risk.hazards.includes('deployment_or_rollback')) {
    lenses.add('compatibility_rollback')
  }
  return Array.from(lenses)
}

function modelTierFor(risk) {
  // High-risk tournament/security work escalates; everything else stays at
  // the identity's own frontmatter default. Returned as an override object
  // to spread into agent() opts only when it actually escalates.
  return risk.score >= 4 ? { model: 'opus', effort: 'high' } : {}
}

// --- finding ledger (persists across the whole run — this is the fix for
// non-convergent verification: findings are tracked by stable identity
// across rounds instead of being resynthesized from scratch every time) ---

function createLedger() {
  return { findingsById: {}, nextSeq: 1 }
}

// Strips a trailing :123 or :123-145 line/range suffix from a location
// string before it becomes part of a finding's identity. Line numbers move
// on every unrelated edit; the file path and symbol name are what actually
// identify "the same underlying issue," so a location of the form
// "api/server.js:84" and "api/server.js:91" (same file, code shifted by an
// intervening edit) must fingerprint identically. This directly closes the
// gap between what the README claims ("line number is evidence, not
// identity") and what the code previously did (used the full location
// string, line number included, as part of the fingerprint).
function stripLineSuffix(location) {
  return (location || '').trim().toLowerCase().replace(/:\d+(-\d+)?$/, '')
}

function fingerprintOf(f) {
  return [f.lens, f.rule || 'unspecified', f.criterionId || '', stripLineSuffix(f.location)].join('|')
}

// Only this function may create/transition ledger entries. Agents PROPOSE
// findings (via the adversarial-reviewer calls this feeds from); they never
// get to set ledger state directly, which is what makes "resolved" mean
// something. A lens that did NOT actually run this round (blocked/null
// agent() call, or genuinely out of this round's risk-sized scope) reports
// no findings for that lens either way — those two cases are indistinguishable
// from rawFindings alone, so `lensesRunThisRound` must reflect lenses that
// ACTUALLY RETURNED a result, not lenses that were merely scheduled.
function applyReviewRound(ledger, rawFindings, round, lensesRunThisRound) {
  const seenFingerprints = new Set()
  for (const f of rawFindings) {
    const fp = fingerprintOf(f)
    seenFingerprints.add(fp)
    const existing = Object.values(ledger.findingsById).find((e) => e.fingerprint === fp)
    if (existing) {
      existing.lastObserved = { round, result: 'still_present' }
      // A reproduced finding's severity/description are refreshed from the
      // LATEST reviewer observation, not frozen at first-seen. Fingerprint
      // identity (lens/rule/criterionId/location) doesn't include severity
      // on purpose — a defect can genuinely get worse or better between
      // rounds, and the gate reads severity live off the ledger entry, so a
      // stale severity would silently misclassify a since-escalated
      // blocker as still-minor (or vice versa) for gating purposes.
      existing.severity = f.severity
      existing.description = f.description
      // Reproduced on ANY later round = not actually fixed, regardless of
      // what the fix's own self-report or evidence check claimed, and
      // regardless of whether it had already reached a terminal 'resolved'
      // state — a regression must reopen a resolved finding, not be
      // silently absorbed by it. This deliberately does NOT special-case
      // 'waived'/'rejected': a human-waived finding reappearing is still
      // worth surfacing as a fresh open finding rather than staying hidden
      // under the old waiver.
      if (existing.state !== 'open' && existing.state !== 'fixing') {
        existing.reopenedFromState = existing.state
        existing.state = 'open'
      }
    } else {
      const id = `F-${String(ledger.nextSeq++).padStart(4, '0')}`
      ledger.findingsById[id] = {
        id,
        fingerprint: fp,
        lens: f.lens,
        rule: f.rule || 'unspecified',
        criterionId: f.criterionId || null,
        // Set ONLY by this script, on findings it mints itself from the
        // requirements reviewer's criteriaStatus. It is what makes a finding
        // gate-blocking, so it must never be settable by a reviewer: a
        // reviewer's own finding array is a separate input that never carries
        // this field. See isActionableFinding.
        acGate: f.acGate === true,
        description: f.description,
        severity: f.severity,
        location: f.location,
        state: 'open',
        firstSeen: { round },
        lastObserved: { round, result: 'still_present' },
        fixTaskPieceId: null,
        closureCheck: null,
      }
    }
  }
  // Silence is not resolution on its own — it only becomes
  // resolved_pending_check (which itself still requires a passing closure
  // check before final resolution, see resolveIfClosureCheckPassed) when the
  // finding's lens was actually covered this round and it didn't reappear.
  // This applies to BOTH still-'open' findings (a lens simply stopped
  // flagging something it used to) AND 'ready_for_retest' findings (a fix
  // piece's own closure check already passed; this is the confirming
  // signal from the independent adversarial reviewer not reproducing it
  // either). A lens that was scheduled but returned no result (blocked
  // call) must NOT count as coverage, or a transient agent failure would
  // silently "resolve" real open findings.
  for (const entry of Object.values(ledger.findingsById)) {
    if (entry.state !== 'open' && entry.state !== 'ready_for_retest') continue
    const fp = entry.fingerprint
    if (lensesRunThisRound.includes(entry.lens) && !seenFingerprints.has(fp)) {
      entry.state = 'resolved_pending_check'
    }
  }
  return ledger
}

// The only path from resolved_pending_check to a terminal resolved state:
// the finding's declared closure check must have actually been run by
// evidence-runner and passed by real exit code this round. If a finding has
// no closure check on file (e.g. it was never routed through a fix piece,
// so no command was ever associated with it), it stays resolved_pending_check
// indefinitely rather than being silently waved through — an open question
// flagged in the run report, not a silent pass.
async function resolveIfClosureCheckPassed(ledger, evidenceRunnerFn) {
  const pending = Object.values(ledger.findingsById).filter((f) => f.state === 'resolved_pending_check' && f.closureCheck)
  // Run independently across findings in parallel, consistent with every
  // other batch evidence call in this file (Build's checksToRun, Release's
  // requiredChecks) — a round with many pending findings shouldn't pay for
  // their closure checks sequentially when they have no dependency on
  // each other.
  await parallel(
    pending.map((entry) => async () => {
      const result = await evidenceRunnerFn(entry.closureCheck, 'Verify')
      entry.lastClosureCheckResult = result
      if (result.passed) entry.state = 'resolved'
      // else: stays resolved_pending_check, surfaced by unresolvedAnything()
    })
  )
}

// Which findings the pipeline is allowed to act on by itself.
//
// This is the single most consequential policy line in the file, and it was
// wrong for the first five validation runs. The gate used to require an empty
// finding ledger, so the fix loop chased every finding any reviewer raised.
// Measured across those runs: 4 of 5 tickets had every acceptance criterion
// reported `met` in ROUND 1, then ran three more rounds and produced 123
// findings between them, of which 3 were tied to an acceptance criterion.
//
// Worse than wasted work, it fed on itself. Reading SYN-1002's findings, the
// majority describe code that EARLIER FIXES IN THE SAME RUN introduced: a
// legacy-key backfill reopening a collision an earlier piece had closed, a
// deferred-persist change swallowing errors it used to propagate, a
// schema-version guard covering the read path but not the write path. All three
// of that run's blocker findings were about machinery the loop itself built.
// Each fix adds real surface area, the next round's reviewers correctly flag it,
// and the loop never runs out of work.
//
// The ticket is the contract. A reviewer noticing something worth improving is
// useful information for a person, and it is not a reason for the pipeline to
// keep editing code nobody asked it to touch. So:
//
//   actionable  -> acceptance-criterion findings, and blocker severity
//   advisory    -> everything else, reported to the human, never auto-fixed
//
// Regressions are deliberately NOT judged from reviewer severity. A change that
// breaks a previously-passing test shows up as a failed build piece or a failed
// required check at Release, both from real exit codes.
// `acGate`, not `criterionId`. The first version of this predicate used
// `!!f.criterionId`, and a real run showed why that is too loose: a requirements
// reviewer attaches a criterion id to its own commentary, so findings like
// `criterion-cannot-be-closed-in-loop` and `fix-addresses-adjacent-not-literal-bug`
// — both minor severity, both the reviewer editorializing about the process
// rather than reporting an unmet requirement — were promoted to gate-blocking
// purely for mentioning an AC. Reviewers also invent rule names that merely
// contain the string "acceptance-criterion", so matching on the rule name is no
// better.
//
// `acGate` is set only where this script mints a finding from the requirements
// reviewer's structured `criteriaStatus` (an AC reported unmet/partially_met, or
// one the reviewer failed to assess at all). That is the authoritative
// acceptance-criterion signal. A reviewer's free-text findings never carry it.
function isActionableFinding(f) {
  return f.severity === 'blocker' || f.acGate === true
}

function openActionable(ledger) {
  return Object.values(ledger.findingsById).filter(
    (f) => (f.state === 'open' || f.state === 'fixing') && isActionableFinding(f)
  )
}

function advisoryFindings(ledger) {
  return Object.values(ledger.findingsById).filter((f) => !isActionableFinding(f))
}

// Non-terminal ACTIONABLE findings. Advisory findings are excluded on purpose:
// they are reported, not chased, so leaving them non-terminal must not hold the
// gate or keep the verify loop spinning.
//
// ready_for_retest must be included here: it is what makes a fixed
// finding's lens get scheduled again next round (see openFindings ->
// lensesThisRound in the verify loop). Omitting it would strand every
// fixed finding at ready_for_retest forever, since nothing would ever
// re-review it to advance it to resolved_pending_check.
function unresolvedAnything(ledger) {
  return Object.values(ledger.findingsById).filter((f) =>
    isActionableFinding(f) && ['open', 'fixing', 'ready_for_retest', 'resolved_pending_check'].includes(f.state)
  )
}

// --- schemas ----------------------------------------------------------------

const INTAKE_SCHEMA = {
  type: 'object',
  required: ['workType', 'brief', 'acceptanceCriteria', 'constraints', 'ambiguityFlagged', 'workTypeAnalysis'],
  properties: {
    workType: { enum: ['bug', 'feature', 'refactor', 'risk_ops'] },
    // brief is explicitly a synthesis of the problem statement, in/out-of-
    // scope boundaries, ACs, constraints, and work-type analysis (see
    // ticket-classifier.md), and it is re-embedded verbatim into FIVE
    // downstream prompts (risk signals, discovery, planning, filter,
    // tournament). Length guidance lives in `description` and is enforced by
    // clipping at the prompt boundary, not by schema rejection — see the
    // clip()/clipJSON() note above for why.
    brief: {
      type: 'string',
      description: 'Aim for under ~2000 characters. Longer text is truncated when embedded downstream, not rejected.',
    },
    acceptanceCriteria: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'text'],
        properties: {
          id: { type: 'string' },
          text: {
            type: 'string',
            description: 'One acceptance criterion, restated concisely — aim for under ~300 characters.',
          },
        },
      },
      maxItems: 20,
    },
    constraints: {
      type: 'array',
      items: {
        type: 'string',
        description: 'One constraint, stated concisely — aim for under ~300 characters.',
      },
      maxItems: 20,
    },
    ambiguityFlagged: { type: 'boolean' },
    ambiguityNotes: {
      type: 'string',
      description: 'Aim for under ~1800 characters.',
    },
    workTypeAnalysis: {
      type: 'string',
      description: 'Aim for under ~1000 characters.',
    },
  },
}

const RISK_SIGNALS_SCHEMA = {
  type: 'object',
  required: ['blastRadius', 'hazards'],
  properties: {
    blastRadius: { enum: ['one_module', 'multi_module', 'cross_system'] },
    hazards: { type: 'array', items: { enum: KNOWN_HAZARDS } },
    // Observed max across the validation batch: 771 chars.
    notes: { type: 'string', description: 'Aim for under ~1200 characters.' },
  },
}

const DISCOVERY_SCHEMA = {
  type: 'object',
  required: ['angle', 'findings', 'conventions', 'risks'],
  properties: {
    angle: { type: 'string' },
    // Up to 5 code-investigator calls run in parallel per ticket, and every
    // report is embedded whole into synthesizeDiscoveryPrompt; the synthesis
    // (REPO_CONTEXT_SCHEMA below) is then re-embedded into every planning and
    // every Verify-round reviewPrompt call. That fan-in is why these items get
    // clipped downstream.
    //
    // Calibration history, kept because it is the clearest evidence for why
    // these are guidance rather than hard caps: this field was tried at 200,
    // then 400, both guessed. 200 was far too tight — findings citing a file
    // path + line range + symbol list routinely land at 200-260 chars, forcing
    // 4+ retries on well-formed content. A later run then measured 622 chars
    // of perfectly good content, and survived only because it happened to stay
    // under the by-then-raised cap. Two successive guesses, both wrong in the
    // same direction, on content that was never actually malformed.
    findings: { type: 'array', items: { type: 'string', description: 'One concrete finding — aim for under ~900 characters.' }, maxItems: 30 },
    conventions: { type: 'array', items: { type: 'string', description: 'One observed convention — aim for under ~900 characters.' }, maxItems: 30 },
    risks: { type: 'array', items: { type: 'string', description: 'One risk — aim for under ~900 characters.' }, maxItems: 30 },
  },
}

const REPO_CONTEXT_SCHEMA = {
  type: 'object',
  required: ['components', 'conventions', 'risks'],
  properties: {
    // This exact schema exhausted all 5 retries and killed a real run under a
    // 200-char cap — every attempt was 1-4 items a handful of characters over,
    // all of it well-formed real content. Nothing was wrong with the output;
    // the cap was the defect.
    components: { type: 'array', items: { type: 'string', description: 'One component — aim for under ~900 characters.' }, maxItems: 30 },
    conventions: { type: 'array', items: { type: 'string', description: 'One convention — aim for under ~900 characters.' }, maxItems: 30 },
    risks: { type: 'array', items: { type: 'string', description: 'One risk — aim for under ~900 characters.' }, maxItems: 30 },
  },
}

const PLAN_SCHEMA = {
  type: 'object',
  required: ['strategy', 'summary', 'taskPieces', 'tradeoffs'],
  properties: {
    strategy: { enum: ['minimal_patch', 'reuse_abstraction', 'refactor_first'] },
    // A real run had 3 separate plan-strategist calls all retrying against a
    // 600-char cap (929/841/857 first attempts, converging to ~570-660 by
    // their last retry). None crashed, but all of them spent retries on a cap
    // set below this field's normal first-attempt length.
    summary: { type: 'string', description: 'Aim for 2-4 sentences, under ~1200 characters.' },
    taskPieces: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['id', 'description', 'files', 'acceptanceCriteriaIds', 'testCommandArgv'],
        properties: {
          id: { type: 'string' },
          // Observed over 1000 chars for a genuinely multi-part task piece.
          // This string becomes the first line of implementPrompt.
          description: { type: 'string', description: 'Aim for under ~1500 characters.' },
          files: { type: 'array', items: { type: 'string' } },
          acceptanceCriteriaIds: { type: 'array', items: { type: 'string' } },
          testCommandArgv: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            description: 'The command as separate argv elements, e.g. ["node", "--test", "path/to/file.test.js"] — NOT a single shell-command string. This is executed directly, not parsed or split, so quoting/escaping ambiguity cannot arise.',
          },
        },
      },
    },
    // Observed first-attempt lengths of 728/402/484 chars against a 400 cap.
    tradeoffs: { type: 'string', description: 'Aim for under ~800 characters.' },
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
          summary: { type: 'string', description: 'Aim for under ~600 characters.' },
          reasoning: { type: 'string', description: 'Detailed reasoning is welcome here — aim for under ~6000 characters.' },
        },
      },
    },
    discarded: {
      type: 'array',
      items: {
        type: 'object',
        required: ['strategy', 'reason'],
        // This field killed three consecutive runs under a 400-char cap. In
        // the clearest one, plan-judge's first attempt measured 1572 chars and
        // its fifth 425, each attempt shorter than the last, and it ran out of
        // budget 25 characters short of passing. The model was doing exactly
        // the right thing the entire time. That is the single most direct piece
        // of evidence that rejection is the wrong mechanism for length; see the
        // clip()/clipJSON() note above.
        properties: {
          strategy: { type: 'string' },
          reason: { type: 'string', description: 'Aim for under ~1600 characters.' },
        },
      },
    },
    // Observed max 908 chars.
    eligibilityNotes: { type: 'string', description: 'Aim for under ~1200 characters.' },
  },
}

// Deliberately does NOT let the judge return its own taskPieces. The judge
// selects WHICH finalist wins; workflow.v2.js itself pulls that finalist's
// original, already-hardEligibilityCheck-verified taskPieces by strategy
// name (see the tournament call site). A judge that could return a fresh
// taskPieces array could silently reintroduce a hard-eligibility violation
// (dropped AC coverage, a fabricated test command, a forbidden file) after
// the candidate already passed that check — this is the exact gap an
// external review found in an earlier version of this schema.
const TOURNAMENT_SCHEMA = {
  type: 'object',
  required: ['selectedStrategy', 'reasoning'],
  properties: {
    selectedStrategy: { type: 'string' },
    // Deliberately generous, not terse: plan-judge is the pipeline's
    // highest-scrutiny decision, and a real validation run showed detailed
    // multi-paragraph reasoning here is valuable, not noise.
    reasoning: { type: 'string', description: 'Detailed reasoning is welcome — aim for under ~6000 characters.' },
  },
}

const IMPLEMENT_SCHEMA = {
  type: 'object',
  // changedFiles is deliberately NOT required, even though every real,
  // schema-valid answer should include it (as [] when nothing changed).
  // A real validation run showed code-implementer reliably omits this
  // exact field — never as an empty array, just absent — specifically on
  // "no code changes needed" pieces, across 4+ retries in a row, even
  // after implementPrompt was given an explicit no-op example showing
  // "changedFiles": []. Making it required only bought endless identical
  // retries burning the cap on a field whose correct value the caller
  // (see the `|| []` at its one read site) already treats safely as
  // empty when absent. Requiring the field was enforcing a formatting
  // habit, not protecting real information.
  required: ['selfReportChecksPassed', 'diffSummary', 'selfReportChecks'],
  properties: {
    selfReportChecksPassed: { type: 'boolean' },
    // The field with the most measurement behind it, and the clearest record
    // of a cap causing what it was added to prevent.
    //
    // It was originally capped at 800 to stop a crash in which a long
    // multi-finding diffSummary developed internal corruption — a stray
    // tool-call parameter tag (`<parameter name="selfReportChecks">...`)
    // leaked into the middle of the string value, breaking the JSON, after
    // which the model spent all 5 retries confused about which field was
    // "missing" because the validation error kept naming fields that were
    // in fact present.
    //
    // The cap then produced the same spiral itself. A later run showed
    // code-implementer converging a diffSummary from 1925 to 677 chars over
    // 5 retries, tripping the 800 cap on 4 of them, and on the later attempts
    // ALSO dropping selfReportChecks/selfReportChecksPassed while juggling
    // the length constraint on top of field completeness. Measuring every
    // real attempt across all 8 validation runs (124 observations: max 2758,
    // p99 2252, p90 1631) showed 800 was far below this field's normal
    // output — a guess, and the wrong one.
    //
    // Both failures share a mechanism: a retry that keeps the rejected text
    // and the error in context, so each attempt has more malformed material
    // to imitate. Clipping on read removes the retry entirely.
    diffSummary: { type: 'string', description: 'Aim for 2-4 sentences, under ~3200 characters.' },
    changedFiles: { type: 'array', items: { type: 'string' } },
    addressedFindingIds: { type: 'array', items: { type: 'string' } },
    closureChecks: {
      type: 'array',
      description: 'For fix pieces only: one real, runnable command per addressed finding ID that would independently verify that specific fix (e.g. a targeted test or repro script). Evidence-runner re-runs these; they are not self-reported pass/fail.',
      items: {
        type: 'object',
        required: ['findingId', 'commandArgv'],
        properties: {
          findingId: { type: 'string' },
          commandArgv: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            description: 'The command as separate argv elements, e.g. ["node", "--test", "path/to/file.test.js"] — NOT a single shell-command string.',
          },
        },
      },
    },
    selfReportChecks: {
      type: 'object',
      required: ['unitTests', 'lintType'],
      // 'not_run' exists so a no-op piece has an honest answer. On a task
      // piece that needed no code change, neither check actually ran, and the
      // only previously-available values were 'pass' and 'fail' — so the
      // worked example in implementPrompt had to tell the model to claim
      // 'pass', instructing it to assert something untrue in the one field
      // whose entire purpose is honest self-report. These values are
      // informational either way (evidence-runner's exit codes are what gate
      // completion), which is exactly why they should not be a place where
      // the schema forces a false statement.
      properties: {
        unitTests: { enum: ['pass', 'fail', 'not_run'] },
        lintType: { enum: ['pass', 'fail', 'not_run'] },
      },
    },
    failureSummary: { type: 'string', description: 'Aim for under ~600 characters.' },
  },
}

const EVIDENCE_SCHEMA = {
  type: 'object',
  // Only exitCode is required. It is the one field the orchestrator actually
  // gates on (`passed = exitCode === 0`), and the one that always has a real
  // value. The stderr fields have no natural value on a clean run — a passing
  // `npm run build` typically writes nothing to stderr, so the honest answer
  // is an empty string and a digest of empty input, which is exactly the
  // "correct answer has no obvious value" shape that produced repeated
  // omissions elsewhere in this file. evidence-runner is also the most
  // frequently invoked identity in a run (once per build check, per closure
  // check, per required release check), so a single omission-driven retry
  // spiral here has the most chances to occur. Every read site already
  // tolerates these being absent.
  required: ['exitCode'],
  properties: {
    exitCode: { type: 'integer' },
    stdoutHead: { type: 'string' },
    stderrHead: { type: 'string' },
    stdoutDigest: { type: 'string' },
    stderrDigest: { type: 'string' },
    commandNotFound: { type: 'boolean' },
  },
}

const REVIEW_SCHEMA = {
  type: 'object',
  required: ['lens', 'findings', 'criteriaStatus'],
  properties: {
    lens: { enum: ['requirements', 'tests_edge_cases', 'security', 'performance', 'data_integrity', 'compatibility_rollback'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['description', 'severity', 'location', 'rule'],
        properties: {
          // Findings are grouped (2 per fix piece) into one implementPrompt
          // description, so this text reaches a downstream prompt multiplied.
          // Clipped there rather than rejected here.
          description: { type: 'string', description: 'One finding, stated concretely — aim for under ~500 characters.' },
          severity: { enum: ['blocker', 'major', 'minor'] },
          // location becomes part of a finding's ledger fingerprint and is
          // used to derive a fix piece's file list, so prose here degrades
          // both. Kept short by guidance; clipped where it is consumed.
          location: { type: 'string', description: 'A file path, optionally with :line or :start-end — not prose.' },
          rule: { type: 'string', description: 'A short stable slug, e.g. "missing-null-check".' },
          criterionId: { type: 'string' },
        },
      },
    },
    criteriaStatus: {
      type: 'array',
      items: {
        type: 'object',
        required: ['criterionId', 'status'],
        properties: { criterionId: { type: 'string' }, status: { enum: ['met', 'partially_met', 'unmet'] } },
      },
    },
  },
}

const RELEASE_SCHEMA = {
  type: 'object',
  required: ['prOpened', 'merged', 'deployed', 'ticketClosed', 'notes'],
  properties: {
    prOpened: { type: 'boolean' },
    // Required whenever prOpened is true, so there's a concrete PR to
    // independently re-check via evidence-runner rather than trusting
    // prOpened as a bare, unverifiable boolean — the same "narrow, real
    // command over agent assertion" principle this pipeline applies to
    // every other completion claim (checksPassed, closureChecks, etc).
    prNumber: { type: ['integer', 'null'], description: 'The opened PR\'s number, required (non-null) whenever prOpened is true, so it can be independently checked.' },
    merged: { type: 'boolean' },
    deployed: { type: 'boolean' },
    ticketClosed: { type: 'boolean' },
    notes: { type: 'string' },
  },
  // Schema-level enforcement, not just a doc comment: a live adversarial
  // test proved that without this, an agent could satisfy the schema by
  // omitting prNumber entirely while still setting prOpened: true — the
  // runtime check downstream would then treat it as unverified (safe), but
  // the SCHEMA itself wasn't actually the thing enforcing the requirement,
  // just the runtime's own defensive check. This closes that gap at the
  // structural-output-validation layer too.
  if: { properties: { prOpened: { const: true } }, required: ['prOpened'] },
  then: { required: ['prNumber'], properties: { prNumber: { type: 'integer' } } },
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
    'Classify this ticket and produce the engineering work brief with stable AC-# ids as instructed in your role.',
    'Keep brief under ~200 words (a synthesis, not a transcript of the ticket) and each acceptance criterion/constraint under ~2 sentences — this brief gets re-embedded verbatim into five later prompts, so verbosity here compounds downstream.',
  ].join('\n')
}

function riskSignalsPrompt(t, intake) {
  return [
    'Extract blastRadius and hazards for this ticket, as instructed in your role. Do not decide fan-out width yourself.',
    `Engineering work brief: ${clip(intake.brief, PROMPT_CLIP)}`,
    `Work type: ${intake.workType}. Domain: ${t.domain}. Complexity: ${t.complexity}. Ambiguity: ${t.ambiguity}.`,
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
    `Engineering work brief: ${clip(intake.brief, PROMPT_CLIP)}`,
    `Work type: ${intake.workType}. Domain: ${t.domain}.`,
    'Report angle, findings, conventions observed, and risks per your role.',
    // code-investigator is explicitly told to say so when an angle turns up
    // nothing relevant, but "nothing" still has to be reported in the schema's
    // shape — the same required-field-with-no-natural-value situation that
    // caused repeated omissions elsewhere. 2-5 of these run per ticket.
    `Report flat top-level fields; do not wrap or stringify your answer. If this angle genuinely turns up nothing relevant, that is a valid result — report it as {"angle": "${angle}", "findings": [], "conventions": [], "risks": ["No code relevant to this angle was found."]} rather than reaching for something outside the codebase under review.`,
  ].join('\n')
}

function synthesizeDiscoveryPrompt(reports) {
  return [
    'Synthesize these codebase-discovery reports into repository context (components, conventions, risks).',
    clipJSON(reports, PROMPT_CLIP, 2),
  ].join('\n')
}

function planPrompt(strategy, t, intake, repoContext) {
  return [
    `Propose a candidate plan using ONLY the "${strategy}" strategy.`,
    `Engineering work brief: ${clip(intake.brief, PROMPT_CLIP)}`,
    `Acceptance criteria (address every AC-# across your task pieces): ${clipJSON(intake.acceptanceCriteria, PROMPT_CLIP)}`,
    `Constraints: ${clipJSON(intake.constraints, PROMPT_CLIP)}`,
    `Repository context: ${clipJSON(repoContext, PROMPT_CLIP)}`,
    'Return your strategy, a summary (2-4 sentences), an ordered taskPieces list (id, description, files, acceptanceCriteriaIds, testCommandArgv — a real runnable command as an array of argv elements, e.g. ["node", "--test", "path/to/file.test.js"], NOT a single string), and honest tradeoffs (1-2 sentences).',
  ].join('\n')
}

// Deterministic hard-eligibility check, run by workflow.js itself before any
// plan-judge call — this is the fix for "the judge is asked to compare
// plans that should never have been in the running." A plan fails hard
// eligibility if it doesn't cover every AC-#, doesn't give every task piece
// a real test command, or touches a file outside the ticket's declared
// domain root (a cheap proxy for "allowed file scope" without a manifest).
function hardEligibilityCheck(candidate, intake) {
  const reasons = []
  if (!Array.isArray(candidate.taskPieces) || candidate.taskPieces.length === 0) {
    // Schema already enforces taskPieces.minItems: 1, but this is a
    // deterministic backstop independent of schema validation — an empty
    // plan should never be able to pass eligibility through any path,
    // including a future caller that constructs a candidate object outside
    // the agent()/schema flow. With zero acceptance criteria on the ticket,
    // an empty taskPieces list would otherwise vacuously satisfy the
    // AC-coverage check below (every() on an empty set is true).
    return { eligible: false, reasons: ['plan has no task pieces'] }
  }
  const allAcIds = new Set(intake.acceptanceCriteria.map((c) => c.id))
  const coveredAcIds = new Set(candidate.taskPieces.flatMap((p) => p.acceptanceCriteriaIds || []))
  const missingAcIds = [...allAcIds].filter((id) => !coveredAcIds.has(id))
  if (missingAcIds.length > 0) {
    reasons.push(`missing coverage for acceptance criteria: ${missingAcIds.join(', ')}`)
  }
  const piecesWithoutTestCommand = candidate.taskPieces.filter((p) => !Array.isArray(p.testCommandArgv) || p.testCommandArgv.length === 0)
  if (piecesWithoutTestCommand.length > 0) {
    reasons.push(`task piece(s) with no declared test command: ${piecesWithoutTestCommand.map((p) => p.id).join(', ')}`)
  }
  const forbiddenPathsHit = candidate.taskPieces
    .flatMap((p) => p.files || [])
    .filter((f) => /(^|\/)\.claude\//.test(f) || /(^|\/)\.git\//.test(f) || /dev-lifecycle\/workflow(\.dynamic|\.v2)?\.js$/.test(f) || /dev-lifecycle\/README\.md$/.test(f))
  if (forbiddenPathsHit.length > 0) {
    reasons.push(`proposes touching pipeline-internal files: ${forbiddenPathsHit.join(', ')}`)
  }
  const pieceIds = candidate.taskPieces.map((p) => p.id)
  const duplicateIds = pieceIds.filter((id, i) => pieceIds.indexOf(id) !== i)
  if (duplicateIds.length > 0) {
    // Task piece IDs become evidence-check IDs downstream
    // (`${piece.id}:declared-test`), so a duplicate piece ID would let two
    // different checks collide on one ID, silently misattributing results.
    reasons.push(`duplicate task piece id(s): ${[...new Set(duplicateIds)].join(', ')}`)
  }
  return { eligible: reasons.length === 0, reasons }
}

function filterPrompt(eligibleCandidates, ineligible, intake) {
  return [
    'FILTER step: these candidates already passed a deterministic hard-eligibility check (AC coverage, test commands, allowed file scope). Score them on scope discipline and risk only, and pick the strongest two as finalists.',
    `Engineering work brief: ${clip(intake.brief, PROMPT_CLIP)}`,
    `Eligible candidates: ${clipJSON(eligibleCandidates, PROMPT_CLIP, 2)}`,
    ineligible.length
      ? `For your awareness only, these candidates were already rejected before reaching you and should not be reconsidered: ${clipJSON(ineligible, PROMPT_CLIP, 2)}`
      : '',
  ].join('\n')
}

function tournamentPrompt(finalists, intake) {
  return [
    'TOURNAMENT step: pairwise-compare these finalist plans on scope and risk, and select one winner. Preserve the winner\'s task pieces, files, and test commands as given.',
    `Engineering work brief: ${clip(intake.brief, PROMPT_CLIP)}`,
    `Finalists: ${clipJSON(finalists, PROMPT_CLIP, 2)}`,
  ].join('\n')
}

function implementPrompt(piece, t, repoContext, feedback) {
  const lines = [
    `Implement task piece ${piece.id}: ${clip(piece.description, PROMPT_CLIP)}`,
    `Files likely involved: ${JSON.stringify(piece.files)}`,
    `Acceptance criteria this piece addresses: ${JSON.stringify(piece.acceptanceCriteriaIds || [])}`,
    `Test command that will be run independently to verify this piece: ${piece.testCommandArgv ? JSON.stringify(piece.testCommandArgv) : '(none declared)'}`,
    `Repository context: ${clipJSON(repoContext, PROMPT_CLIP)}`,
  ]
  if (piece.findingIds && piece.findingIds.length) {
    lines.push(`This is a fix task for ledger finding(s): ${piece.findingIds.join(', ')}. For each finding ID you actually addressed, report a closureChecks entry with a real, runnable command AS AN ARGV ARRAY (e.g. ["node", "--test", "path/to/file.test.js"], not a single string) that would independently verify that specific fix (a targeted test, or a small repro script if no test covers it yet) — do not report closureChecks for a finding ID you did not address.`)
  }
  if (feedback) lines.push(`Previous attempt failed with: ${feedback}. Fix this specific failure.`)
  lines.push(
    'Write the code, report the files you changed, and report your own check observations as selfReportChecks — these are informational, an independent evidence-runner call re-verifies the real result. selfReportChecks has exactly two fixed fields, unitTests and lintType, each "pass" or "fail" — there is no field for a type-checker, build step, or any other check you ran; fold that observation into diffSummary or failureSummary instead of inventing a new selfReportChecks key, which the schema will reject.',
    // A real validation run showed code-implementer's StructuredOutput
    // calls degrade into a `{"input": "<the whole answer as one JSON
    // string>"}` wrapper — failing schema validation for missing every
    // top-level field even though the stringified text contains them —
    // specifically on task pieces where it concluded no code change was
    // needed. The prompt gave no shape to follow for that case, so the
    // model improvised one. Giving it the literal expected shape removes
    // the guesswork that seemed to trigger the malformed wrapping.
    'If you conclude this task piece needs no code changes (e.g. the acceptance criteria are already satisfied by existing code), report that as a normal result with the same flat top-level fields as any other call — do NOT wrap your answer in an extra object or stringify it. Use "not_run" for a check you did not actually run; do not claim "pass" for a check that never executed. Example: {"selfReportChecksPassed": true, "diffSummary": "No changes needed: <one sentence citing the specific existing code/tests that already satisfy this>.", "changedFiles": [], "selfReportChecks": {"unitTests": "not_run", "lintType": "not_run"}}.'
  )
  return lines.join('\n')
}

function evidencePrompt(check) {
  return [
    `Run exactly this command and report the raw result, nothing more: ${JSON.stringify(check.argv)}`,
    'Do not modify the command. Do not substitute a different command. Do not decide whether the result "counts" as passing.',
    // This identity is invoked more than any other in a run, and its schema
    // names fields whose correct value on a clean run is empty — the shape
    // that produced repeated omissions elsewhere. Say so outright rather than
    // leaving the model to infer that an empty stream means "skip the field".
    'Report exitCode, stdoutHead, stderrHead, stdoutDigest, and stderrDigest as flat top-level fields — do not wrap or stringify your answer. Report every field even when a stream was empty: a command that wrote nothing to stderr still reports stderrHead as "" and stderrDigest as the digest of empty input. An empty stream is a real result, not a missing one.',
  ].join('\n')
}

// Reviewers and release-manager reason about WHAT changed and whether it
// passed — not about the raw bytes of every command that ran. Each changeSet
// entry carries `evidence` and `closureCheckResults`, both of which embed
// evidence-runner's `stdoutHead`/`stderrHead`: up to 40 lines of verbatim
// build/test output per check, per piece, per attempt. changeSet itself grows
// monotonically (`changeSet.concat(fixResults)` every verify round, never
// pruned), so by the last round it holds every fix piece from every earlier
// round with all of their raw failure output still attached. Pretty-printed
// whole, that payload was being re-sent on every lens of every round (up to
// 6 lenses x 4 rounds = 24 reviewer calls) and again at release.
//
// This projection keeps the evidence VERDICT (which check ran, its exit code,
// whether it passed) and drops the output text, which no reviewer lens needs
// and which is the single largest unbounded contributor to prompt size in the
// pipeline. It also removes raw failure text from reviewer context, where it
// otherwise served as in-context precedent for the malformed, half-structured
// output that shows up in retry spirals.
function changeSetForPrompt(cs) {
  return (cs || []).map((p) => ({
    id: p.id,
    description: p.description,
    status: p.status,
    fixAttempts: p.fixAttempts,
    diffSummary: p.diffSummary,
    changedFiles: p.changedFiles,
    addressedFindingIds: p.addressedFindingIds,
    checks: (p.evidence || []).map((e) => ({ id: e.id, exitCode: e.exitCode, passed: e.passed })),
  }))
}

function reviewPrompt(lens, t, intake, changeSet, roundKind, retestScope) {
  const lensBriefs = {
    requirements: 'Review lens: REQUIREMENTS. Compare the change set against every acceptance criterion (by AC-# id) line by line.',
    tests_edge_cases: 'Review lens: TESTS AND EDGE CASES. Check whether tests actually exercise claimed behavior and hunt for missed edge cases.',
    security: 'Review lens: SECURITY. Check for injection, auth gaps, secrets handling, permission issues. Do not also review performance.',
    performance: 'Review lens: PERFORMANCE. Check for N+1s, unbounded loops, blocking calls on hot paths. Do not also review security.',
    data_integrity: 'Review lens: DATA INTEGRITY. Check for data loss paths, migration reversibility, consistency under partial failure.',
    compatibility_rollback: 'Review lens: COMPATIBILITY AND ROLLBACK. Check backward compatibility and whether rollback actually restores prior behavior.',
  }
  const lines = [
    lensBriefs[lens],
    `Acceptance criteria: ${clipJSON(intake.acceptanceCriteria, PROMPT_CLIP)}`,
    `Change set: ${clipJSON(changeSetForPrompt(changeSet), PROMPT_CLIP, 2)}`,
  ]
  if (roundKind === 'retest') {
    lines.push(`This is a RETEST round. Only re-examine these specific prior findings and their files/fixes, do not re-review the whole change set: ${clipJSON(retestScope, PROMPT_CLIP, 2)}`)
  }
  lines.push(
    lens === 'requirements'
      ? 'Populate criteriaStatus with an entry for EVERY acceptance criterion (by AC-# id) and its status. A criterion you omit is treated as unverified and becomes a release blocker — it is not read as passing, so report the ones that are fine too.'
      : 'Leave criteriaStatus as an empty array — that field belongs to the requirements lens only.'
  )
  lines.push('Give every finding a stable rule slug and, for requirements findings, the AC-# criterionId.')
  // A clean review is the expected outcome on many lenses, and this is the
  // most-invoked agent in a run (one call per lens per round). Show the empty
  // shape literally rather than leaving the model to invent one.
  lines.push(
    lens === 'requirements'
      ? 'Report flat top-level fields; do not wrap or stringify your answer. Finding nothing wrong is a valid result — report it as {"lens": "requirements", "findings": [], "criteriaStatus": [ ...one entry per AC-#... ]}.'
      : `Report flat top-level fields; do not wrap or stringify your answer. Finding nothing wrong is a valid result — report it as {"lens": "${lens}", "findings": [], "criteriaStatus": []}.`
  )
  return lines.join('\n')
}

function releasePrompt(t, changeSet, dryRun, gateDecision) {
  const authLine = dryRun
    // Spelled out because "open the PR only" turned out to be read more
    // narrowly than intended. A real run took it to permit committing straight
    // onto the caller's active working branch and pushing that, which is
    // instrumentally true (a PR needs a pushed head branch) and still not what
    // a reader of "dry run" expects. State the boundary rather than leaving it
    // to be inferred.
    ? 'This run is NOT authorized for release. Branch off the CURRENT commit with `git checkout -b <name>` (no base argument), commit ONLY the files in this change set, push that branch, and open the PR. Do NOT commit onto the branch that is currently checked out: it is someone else\'s working branch and may hold unrelated work. Do NOT run `git stash` (especially not `git stash -u`, which sweeps up every untracked file in the repo), `git clean`, `git pull`, `git reset`, or check out any other branch — the working tree already contains the change set, there is nothing to prepare, and unrelated dirty files are not yours to clear. Do NOT merge, deploy, or close the ticket, even though the gate passed.'
    : 'This run IS explicitly authorized to merge, deploy, and close the ticket, now that the gate has already passed.'
  return [
    `Ticket ${t.id}: ${t.title}`,
    `Change set: ${JSON.stringify(changeSetForPrompt(changeSet), null, 2)}`,
    `The orchestrator's release gate already evaluated this run and passed it. Gate evidence: ${JSON.stringify(gateDecision, null, 2)}`,
    authLine,
    `The PR description you write MUST include this EXACT line, verbatim, on its own line: "Source-Ticket: ${t.id}" — no other text on that line, no extra characters before or after the ticket id. The orchestrator independently re-checks the opened PR and requires this exact line to confirm the PR is genuinely for this ticket, not a substring match against the id anywhere in free text (which could false-positive on an unrelated ticket with a similar id, e.g. ${t.id} vs ${t.id}0). A PR description without this exact marker line will be treated as unverified even if the PR is real.`,
    'Report prOpened, merged, deployed, ticketClosed, and notes. If prOpened is true, you MUST also report prNumber (the actual PR number just opened) — the orchestrator independently re-checks this PR via evidence-runner, so it needs a real, checkable identifier, not just your assertion. Do not re-assert CI status — reference the gate evidence given to you.',
  ].join('\n')
}

// --- phase 1: intake ---------------------------------------------------------

phase('Intake')
const intake = await safeAgent(intakePrompt(ticket), {
  agentType: 'ticket-classifier',
  phase: 'Intake',
  label: 'intake-analyst',
  schema: INTAKE_SCHEMA,
})
record('ticket-classifier')
// Intake is not a fan-out with tolerable partial failure — every later
// phase depends on the engineering work brief it produces. A blocked or
// errored call here has no data to plan/build/verify against at all, so
// fail explicitly with an actionable run report instead of letting
// intake.workType crash with a raw, unhelpful stack trace two lines down.
if (!intake) {
  // Schema-valid even on this earliest possible failure: every top-level
  // field run-report.v2.schema.json requires is present with an honest
  // empty/zero value, not just the fields that happen to be known yet —
  // a validator (or a human) checking this report against the schema
  // should see a well-formed "nothing ran" report, not a validation error
  // on top of the underlying failure.
  return {
    ticket: { id: ticket.id, issue_type: ticket.issue_type, complexity: ticket.complexity, ambiguity: ticket.ambiguity, domain: ticket.domain },
    // workType/blastRadius below are arbitrary schema-valid placeholders,
    // not real classifications — intake never ran, so nothing about this
    // ticket was actually assessed. meta.status: 'blocked' and
    // meta.fatalReason are the fields that carry the real signal here.
    intake: { workType: 'bug', acceptanceCriteriaCount: 0, ambiguityFlagged: false },
    risk: { score: 0, blastRadius: 'one_module', hazards: [] },
    discovery: { anglesRun: [], reportsReturned: 0 },
    planning: { blocked: true, reason: 'Intake never completed — planning never started.', candidateCount: 0, ineligibleCandidates: [] },
    buildLoop: { pieces: [], totalFixAttempts: 0, maxRetriesHit: false },
    verifyLoop: { lensesAvailable: [], rounds: 0, roundSummaries: [], converged: false, maxRoundsHit: false, ledgerFinal: [], advisoryFindings: [] },
    release: { prOpened: false, merged: false, deployed: false, ticketClosed: false, dryRun: DRY_RUN, notes: null, gateDecision: { pass: false, reasons: ['Intake never completed'], requiredCheckResults: [], openBlockersOrMajors: [] } },
    meta: {
      agentCallCount: Object.values(callCounts).reduce((a, b) => a + b, 0),
      status: 'blocked',
      callsByIdentity: callCounts,
      fatalReason: 'ticket-classifier (Intake) call was blocked or errored and produced no result — nothing downstream could run.',
    },
  }
}
log(`Intake: classified as ${intake.workType}, ${intake.acceptanceCriteria.length} AC(s)${intake.ambiguityFlagged ? ' (ambiguity flagged)' : ''}`)

// A live adversarial test (real code executed through this workflow with a
// mocked classifier) proved every downstream safeguard — plan eligibility,
// requirements review, criteriaStatus validation — trusts intake's
// acceptanceCriteria list as authoritative, with no check against the raw
// ticket at all. A classifier that returns fewer structured criteria than
// the raw ticket actually listed (including an empty list against a
// nonempty ticket) makes every one of those safeguards pass vacuously,
// since "cover every AC" and "assess every AC" both mean nothing against
// an empty or truncated set. This is a deterministic floor, not a semantic
// check — it can't verify the classifier preserved MEANING, only that it
// didn't silently drop raw criteria count.
function intakeFatalReport(reason, fatalReason) {
  return {
    ticket: { id: ticket.id, issue_type: ticket.issue_type, complexity: ticket.complexity, ambiguity: ticket.ambiguity, domain: ticket.domain },
    intake: { workType: intake.workType, acceptanceCriteriaCount: intake.acceptanceCriteria.length, ambiguityFlagged: intake.ambiguityFlagged },
    risk: { score: 0, blastRadius: 'one_module', hazards: [] },
    discovery: { anglesRun: [], reportsReturned: 0 },
    planning: { blocked: true, reason, candidateCount: 0, ineligibleCandidates: [] },
    buildLoop: { pieces: [], totalFixAttempts: 0, maxRetriesHit: false },
    verifyLoop: { lensesAvailable: [], rounds: 0, roundSummaries: [], converged: false, maxRoundsHit: false, ledgerFinal: [], advisoryFindings: [] },
    release: { prOpened: false, merged: false, deployed: false, ticketClosed: false, dryRun: DRY_RUN, notes: null, gateDecision: { pass: false, reasons: [reason], requiredCheckResults: [], openBlockersOrMajors: [] } },
    meta: {
      agentCallCount: Object.values(callCounts).reduce((a, b) => a + b, 0),
      status: 'blocked',
      callsByIdentity: callCounts,
      fatalReason,
    },
  }
}

const rawAcCount = Array.isArray(ticket.acceptanceCriteria || ticket.acceptance_criteria)
  ? (ticket.acceptanceCriteria || ticket.acceptance_criteria).length
  : 0
if (intake.acceptanceCriteria.length < rawAcCount) {
  return intakeFatalReport(
    `Intake acceptance-criteria count (${intake.acceptanceCriteria.length}) is less than the raw ticket's own count (${rawAcCount})`,
    `ticket-classifier dropped acceptance criteria: raw ticket had ${rawAcCount}, intake reported only ${intake.acceptanceCriteria.length}.`
  )
}
// A live adversarial test also proved the count check alone isn't enough:
// a classifier can preserve the raw COUNT while assigning the same id to
// two different criteria (e.g. both tagged AC-1). Every downstream
// consumer keys off criterionId through a Set/lookup (plan coverage,
// criteriaStatus completeness), so a duplicate id silently collapses two
// real requirements into one — the second one is never separately
// checked, tracked, or reported as covered, even though the count check
// above sees "2 raw, 2 structured" and passes. Empty ids are rejected for
// the same reason: an empty string is a valid Set key that would collide
// with itself the same way a real duplicate would.
const acIds = intake.acceptanceCriteria.map((c) => c.id)
const emptyIds = acIds.filter((id) => !id || !String(id).trim())
const duplicateIds = acIds.filter((id, i) => acIds.indexOf(id) !== i)
if (emptyIds.length > 0 || duplicateIds.length > 0) {
  const problems = []
  if (emptyIds.length > 0) problems.push(`${emptyIds.length} empty id(s)`)
  if (duplicateIds.length > 0) problems.push(`duplicate id(s): ${[...new Set(duplicateIds)].join(', ')}`)
  return intakeFatalReport(
    `Intake acceptance-criteria ids are not all unique and nonempty: ${problems.join('; ')}`,
    `ticket-classifier produced non-unique or empty acceptance-criteria ids (${problems.join('; ')}) — every downstream coverage/completeness check keys off these ids, so a collision would silently merge two distinct requirements into one.`
  )
}

const riskSignals = await safeAgent(riskSignalsPrompt(ticket, intake), {
  agentType: 'risk-router',
  phase: 'Intake',
  label: 'risk-router',
  schema: RISK_SIGNALS_SCHEMA,
})
record('risk-router')
// Same reasoning as intake: computeRiskScore drives every fan-out width
// downstream (Discovery angles, Planning strategies, Verify lenses) — a
// null risk-router result has no signals to compute from. Rather than
// crash inside computeRiskScore, default to the score function's own
// documented worst-case (missing/invalid signals widen coverage, not
// narrow it — see computeRiskScore's blastScore fallback) by passing an
// empty signals object, which its own defensive defaults already handle.
const riskSignalsSafe = riskSignals || { blastRadius: undefined, hazards: [] }
if (!riskSignals) {
  log('Intake WARNING: risk-router call was blocked or errored — defaulting to maximum-width risk signals rather than crashing.')
}
const risk = computeRiskScore(ticket, intake, riskSignalsSafe)
log(`Intake: risk score ${risk.score} (blastRadius=${risk.blastRadius}, hazards=[${risk.hazards.join(', ')}])`)

// --- phase 2: discovery -------------------------------------------------------

phase('Discovery')
const ANGLES = discoveryAngles(risk)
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
    }).catch((err) => {
      // Documented parallel() semantics say an errored thunk resolves to
      // null rather than rejecting the batch, but this .catch() is a
      // defensive backstop against that not holding for every failure mode
      // (e.g. a rejection surfacing from this .then() callback itself) — a
      // single failed call must degrade to "missing coverage," which
      // downstream code already handles, never abort the whole fan-out.
      log(`Discovery WARNING: angle "${angle}" call rejected: ${err && err.message ? err.message : err}`)
      return null
    })
  )
)
const discoveryReports = discoveryReportsRaw.filter(Boolean)
if (discoveryReports.length < ANGLES.length) {
  log(`Discovery WARNING: ${ANGLES.length - discoveryReports.length} of ${ANGLES.length} required angle(s) returned no result — proceeding with partial coverage, noted in the run report.`)
}

// Don't ask an agent to synthesize an empty list. With zero reports the prompt
// degenerates to "synthesize these reports:\n[]" while the schema still asks
// for three populated-looking arrays — an agent given nothing to work from,
// asked to produce required output, which is how invented content or a retry
// spiral starts. Say plainly that there is no context instead.
let repoContext
if (discoveryReports.length === 0) {
  log('Discovery WARNING: every angle returned no result — skipping synthesis and proceeding with empty repository context.')
  repoContext = {
    components: [],
    conventions: [],
    risks: ['Discovery produced no reports; no repository context was established for this run.'],
  }
} else {
  repoContext = await safeAgent(synthesizeDiscoveryPrompt(discoveryReports), {
    agentType: 'report-synthesizer',
    phase: 'Discovery',
    label: 'synthesize-repo-context',
    schema: REPO_CONTEXT_SCHEMA,
  })
  record('report-synthesizer')
  // Unlike intake/riskSignals, a null here was previously silent: it flows
  // into JSON.stringify as `null` and every plan and implement prompt then
  // says "Repository context: null". That degrades the whole run's grounding
  // without ever announcing itself in the log or the run report.
  if (!repoContext) {
    log('Discovery WARNING: report-synthesizer produced no result — planning and build will proceed with no repository context.')
    repoContext = {
      components: [],
      conventions: [],
      risks: ['report-synthesizer returned no result; repository context is unavailable for this run.'],
    }
  }
}
log(`Discovery: risk-routed to ${ANGLES.length} angle(s) [${ANGLES.join(', ')}], ${discoveryReports.length} reports synthesized`)

// --- phase 3: planning ---------------------------------------------------------

phase('Planning')
const STRATEGIES = planningStrategies(risk, intake.workType)
const candidatesRaw = await parallel(
  STRATEGIES.map((strategy) => () =>
    agent(planPrompt(strategy, ticket, intake, repoContext), {
      agentType: 'plan-strategist',
      phase: 'Planning',
      label: `plan:${strategy}`,
      schema: PLAN_SCHEMA,
      ...modelTierFor(risk),
    }).then((r) => {
      record('plan-strategist')
      // Identity is workflow-assigned, not agent-asserted: overwrite
      // r.strategy with the strategy this call actually requested,
      // regardless of what the agent's own output claims. Without this, if
      // two strategist calls (or a mislabeling bug in one) both self-report
      // the same strategy value, every downstream .find((c) => c.strategy
      // === X) lookup could silently resolve to the WRONG candidate — a
      // candidate the filter/tournament never actually intended to select
      // could "win" by strategy-name collision.
      return r ? { ...r, strategy, requestedStrategy: strategy } : r
    }).catch((err) => {
      log(`Planning WARNING: strategy "${strategy}" call rejected: ${err && err.message ? err.message : err}`)
      return null
    })
  )
)
const candidatesRawDeduped = []
const seenStrategies = new Set()
for (const c of candidatesRaw) {
  if (!c) { candidatesRawDeduped.push(c); continue }
  if (seenStrategies.has(c.strategy)) {
    // Cannot happen with the reassignment above (each call's strategy is
    // now literally the STRATEGIES array element it was mapped from, and
    // STRATEGIES itself has no duplicates), but this is a deterministic
    // backstop in case that invariant is ever violated by a future edit.
    log(`Planning WARNING: duplicate strategy "${c.strategy}" produced by planning fan-out — dropping the duplicate to preserve unique candidate identity`)
    continue
  }
  seenStrategies.add(c.strategy)
  candidatesRawDeduped.push(c)
}
const candidates = candidatesRawDeduped.filter(Boolean)

const eligibilityResults = candidates.map((c) => ({ candidate: c, ...hardEligibilityCheck(c, intake) }))
const eligibleCandidates = eligibilityResults.filter((r) => r.eligible).map((r) => r.candidate)
const ineligibleCandidates = eligibilityResults.filter((r) => !r.eligible).map((r) => ({ strategy: r.candidate.strategy, reasons: r.reasons }))
if (ineligibleCandidates.length) {
  log(`Planning: ${ineligibleCandidates.length} candidate(s) failed deterministic hard eligibility before reaching the judge: ${ineligibleCandidates.map((c) => `${c.strategy} (${c.reasons.join('; ')})`).join(' | ')}`)
}

let tournament = null
let filtered = null
let planningBlocked = false
let planningBlockedReason = null

if (eligibleCandidates.length === 0) {
  planningBlocked = true
  planningBlockedReason = 'No candidate plan passed the deterministic hard-eligibility check (AC coverage, test commands, allowed file scope). Regenerating candidates or escalating to a human is required — running a tournament with zero eligible plans would not be a real comparison.'
  log(`Planning BLOCKED: ${planningBlockedReason}`)
} else if (eligibleCandidates.length === 1) {
  // Tournament requires a genuine comparison. With exactly one eligible
  // candidate, skip the judge theater and take it directly, but say so
  // plainly in the run report rather than silently running a one-plan
  // "tournament."
  tournament = {
    selectedStrategy: eligibleCandidates[0].strategy,
    reasoning: 'Only one candidate passed hard eligibility; no tournament was run because a tournament needs at least two real options.',
    taskPieces: eligibleCandidates[0].taskPieces,
  }
  log(`Planning: only 1 eligible candidate (${tournament.selectedStrategy}) — skipped tournament, no genuine comparison was possible`)
} else {
  filtered = await safeAgent(filterPrompt(eligibleCandidates, ineligibleCandidates, intake), {
    agentType: 'plan-judge',
    phase: 'Planning',
    label: 'plan-filter',
    schema: FILTER_SCHEMA,
    ...modelTierFor(risk),
  })
  record('plan-judge')

  if (!filtered) {
    // agent() returned null (blocked/errored call) — there is no filter
    // result to read finalists from. Treat exactly like 0 finalists rather
    // than dereferencing null.
    tournament = null
    log('Planning WARNING: the filter call was blocked or errored, producing no result — no finalists to build from')
  } else if (filtered.finalists.length === 1) {
    // Exactly one finalist survived filtering — take it directly, sourced
    // from the finalist list itself (not eligibleCandidates at large), so a
    // candidate the filter step explicitly discarded can never "win" by
    // name-matching coincidence.
    const only = eligibleCandidates.find((c) => c.strategy === filtered.finalists[0].strategy)
    tournament = only
      ? { selectedStrategy: only.strategy, reasoning: 'Filter step returned exactly 1 finalist; no tournament was run because a tournament needs at least two real options.', taskPieces: only.taskPieces }
      : null
    if (!only) {
      log(`Planning WARNING: filter's sole finalist "${filtered.finalists[0].strategy}" does not match any eligible candidate's strategy — treating as a failed filter call`)
    } else {
      log(`Planning: filter produced exactly 1 finalist (${tournament.selectedStrategy}) — skipped tournament`)
    }
  } else if (filtered.finalists.length === 0) {
    tournament = null
    log('Planning WARNING: filter returned 0 finalists from eligible candidates — no plan to build from')
  } else {
    const tournamentResult = await safeAgent(tournamentPrompt(filtered.finalists, intake), {
      agentType: 'plan-judge',
      phase: 'Planning',
      label: 'plan-tournament',
      schema: TOURNAMENT_SCHEMA,
      ...modelTierFor(risk),
    })
    record('plan-judge')
    // The judge selects a WINNING STRATEGY NAME only (see TOURNAMENT_SCHEMA)
    // — its taskPieces are pulled from the original eligibleCandidates
    // list, never from agent output, so a hard-eligibility violation cannot
    // be reintroduced after the candidate already passed that check. The
    // winner must match a strategy that was actually FILTERED IN
    // (filtered.finalists), not merely any eligible candidate — otherwise a
    // candidate the filter step explicitly discarded could still "win" by
    // the judge naming its strategy in the tournament call.
    const finalistStrategies = new Set(filtered.finalists.map((f) => f.strategy))
    const winner = tournamentResult && finalistStrategies.has(tournamentResult.selectedStrategy)
      ? eligibleCandidates.find((c) => c.strategy === tournamentResult.selectedStrategy)
      : null
    tournament = winner
      ? { selectedStrategy: winner.strategy, reasoning: tournamentResult.reasoning, taskPieces: winner.taskPieces }
      : null
    if (tournamentResult && !winner) {
      log(`Planning WARNING: judge selected "${tournamentResult.selectedStrategy}", which is not one of the actual finalists (${[...finalistStrategies].join(', ')}) — treating as a failed tournament call`)
    }
  }
}

if (!planningBlocked && !tournament) {
  planningBlocked = true
  planningBlockedReason = 'The tournament call was blocked, errored, or selected a strategy that does not match any eligible finalist — no verified task-piece list is available to build from.'
  log(`Planning BLOCKED: ${planningBlockedReason}`)
}

const taskPieces = tournament ? tournament.taskPieces : []
if (tournament) {
  // Defense in depth: re-verify the exact taskPieces Build is about to
  // execute against the same hard-eligibility check every candidate went
  // through, even though this list is sourced from an already-checked
  // candidate above and should always pass. This is the backstop against
  // any future code path that constructs `tournament` differently and
  // forgets to preserve that guarantee.
  const finalEligibility = hardEligibilityCheck(tournament, intake)
  if (!finalEligibility.eligible) {
    planningBlocked = true
    planningBlockedReason = `The selected plan's task pieces failed re-verification against hard eligibility just before Build: ${finalEligibility.reasons.join('; ')}`
    log(`Planning BLOCKED: ${planningBlockedReason}`)
  } else {
    log(`Planning: selected "${tournament.selectedStrategy}" from ${eligibleCandidates.length} eligible candidate(s), ${taskPieces.length} task pieces`)
  }
}

// --- phase 4: build (loop-until-done, evidence-verified) ------------------------
// Sequential by design: task pieces can depend on code landed by earlier pieces.

phase('Build')
const allBuildResults = []

async function runEvidence(check, phaseLabel) {
  const result = await safeAgent(evidencePrompt(check), {
    agentType: 'evidence-runner',
    phase: phaseLabel,
    label: `evidence:${check.id}`,
    schema: EVIDENCE_SCHEMA,
  })
  record('evidence-runner')
  if (!result) {
    return { id: check.id, passed: false, exitCode: null, note: 'evidence-runner call produced no result (blocked or errored)' }
  }
  // This is the load-bearing line for the whole redesign: pass/fail is
  // computed HERE, by this script, from the raw exit code — never trusted
  // from anything the agent asserted about whether it "passed." The digests
  // and argv are retained on the result (not discarded) so the run report
  // carries a genuine audit trail: what command ran, and a hash of its full
  // output, not just a truncated head and a boolean.
  return {
    id: check.id,
    passed: result.exitCode === 0,
    exitCode: result.exitCode,
    argv: check.argv,
    stdoutHead: result.stdoutHead,
    stderrHead: result.stderrHead,
    stdoutDigest: result.stdoutDigest,
    stderrDigest: result.stderrDigest,
    commandNotFound: !!result.commandNotFound,
  }
}

async function buildPieces(pieces) {
  const results = []
  for (const piece of pieces) {
    const isFixPiece = Array.isArray(piece.findingIds) && piece.findingIds.length > 0
    let attempt = 0
    let feedback = null
    let outcome = null
    let evidenceResults = []
    let closureChecksUsed = []
    // Accumulates changedFiles across EVERY attempt in this piece's retry
    // loop, not just the attempt that finally succeeded. An earlier failed
    // attempt can still have written real code changes to disk before a
    // later attempt reports success — if only the last attempt's
    // changedFiles were used, a piece whose final successful attempt
    // touched no files (but an earlier attempt did) would wrongly look like
    // it changed nothing, and the caller's forceBroadNextRound/
    // lensesEverCovered.clear() reset (keyed on changedFiles) would fail to
    // fire even though real code was modified.
    const changedFilesAllAttempts = new Set()
    while (attempt < MAX_FIX_ATTEMPTS) {
      attempt++
      outcome = await safeAgent(implementPrompt(piece, ticket, repoContext, feedback), {
        agentType: 'code-implementer',
        phase: 'Build',
        label: `build:${piece.id}:attempt${attempt}`,
        schema: IMPLEMENT_SCHEMA,
      })
      record('code-implementer')
      if (!outcome) {
        feedback = 'the previous attempt was blocked before it could run (see run diagnostics) and produced no output'
        continue
      }
      for (const f of outcome.changedFiles || []) changedFilesAllAttempts.add(f)
      const checksToRun = []
      if (!isFixPiece && Array.isArray(piece.testCommandArgv) && piece.testCommandArgv.length > 0) {
        checksToRun.push({ id: `${piece.id}:declared-test`, argv: piece.testCommandArgv })
      }
      if (isFixPiece) {
        // Fix pieces are gated per-finding: each closureChecks entry the
        // implementer actually reported gets independently re-run. A
        // finding the implementer claims to have addressed but supplied no
        // closureChecks command for is NOT counted as evidence-verified —
        // it falls through to the no-evidence warning path below, same as
        // any other unverifiable claim.
        const rawClosureChecks = (outcome.closureChecks || []).filter(
          (c) => piece.findingIds.includes(c.findingId) && Array.isArray(c.commandArgv) && c.commandArgv.length > 0
        )
        // Dedupe by findingId — the check ID below is built from
        // `${piece.id}:${findingId}`, so two closureChecks entries for the
        // same finding would collide on that ID and any lookup by ID would
        // silently return whichever one happened to be first, misattributing
        // the other. Keep the first, warn on the rest, rather than let two
        // different commands share one identity.
        const seenFindingIds = new Set()
        closureChecksUsed = []
        for (const c of rawClosureChecks) {
          if (seenFindingIds.has(c.findingId)) {
            log(`Build WARNING: fix piece ${piece.id} reported multiple closureChecks for finding ${c.findingId} — using only the first, ignoring the rest to avoid ID collisions.`)
            continue
          }
          seenFindingIds.add(c.findingId)
          closureChecksUsed.push(c)
        }
        for (const c of closureChecksUsed) {
          checksToRun.push({ id: `${piece.id}:${c.findingId}`, argv: c.commandArgv, findingId: c.findingId })
        }
      }
      const evidenceResultsRaw = await parallel(checksToRun.map((c) => () => runEvidence(c, 'Build')))
      // runEvidence itself always returns a real object (never null), but a
      // defensive backstop here too: if parallel() ever substitutes null
      // for a thunk that threw before reaching runEvidence's own internal
      // null-check, map it to an explicit failed result rather than letting
      // .passed crash on null downstream.
      evidenceResults = evidenceResultsRaw.map((r, i) => r || { id: checksToRun[i].id, passed: false, exitCode: null, note: 'parallel() call for this check produced no result' })
      const allEvidencePassed = evidenceResults.length > 0 && evidenceResults.every((e) => e.passed)
      const findingCoverageComplete = !isFixPiece || piece.findingIds.every((id) => closureChecksUsed.some((c) => c.findingId === id))
      if (allEvidencePassed && findingCoverageComplete) break
      // Retry feedback is fed straight back into the next attempt's
      // implementPrompt, and the retry shares the previous attempt's context.
      // The failed evidence objects carry evidence-runner's stdoutHead and
      // stderrHead — up to 40 lines of verbatim build/test output each, by
      // that identity's own instruction. Passing those through put raw,
      // half-structured failure text into the exact context where malformed
      // tool calls were later observed. Report the verdict (which check, what
      // exit code) plus a clipped stderr head, not the whole payload.
      const failedChecks = evidenceResults
        .filter((e) => !e.passed)
        .map((e) => ({ id: e.id, exitCode: e.exitCode, stderrHead: clip(e.stderrHead, 600) }))
      feedback = clip(outcome.failureSummary, PROMPT_CLIP) || `evidence-runner reported a nonzero exit code, or not every finding got a closure check: ${clipJSON(failedChecks, 600)}`
    }
    // Completion is gated on evidence, not on outcome.selfReportChecksPassed.
    // Fix pieces NEVER fall back to self-report, full stop — a fix piece
    // that supplies zero closureChecks entries is a failed piece, not an
    // unverifiable-but-trusted one. This closes the exact gap an external
    // review found: every fix piece falling through to self-report because
    // fix pieces structurally had no testCommand of their own.
    const findingCoverageComplete = !isFixPiece || piece.findingIds.every((id) => closureChecksUsed.some((c) => c.findingId === id))
    let passed
    if (isFixPiece) {
      passed = evidenceResults.length > 0 && evidenceResults.every((e) => e.passed) && findingCoverageComplete
    } else {
      // Non-fix task pieces still fall back to self-report ONLY if the plan
      // itself never declared a testCommand for this piece — that gap is
      // caught earlier, at hardEligibilityCheck, which rejects any plan
      // with an undeclared testCommand before it ever reaches Build. So by
      // the time buildPieces runs, a non-fix piece should always have a
      // real testCommand; this fallback exists only as a last-resort
      // backstop against that invariant being violated, not an expected path.
      passed = evidenceResults.length > 0 ? evidenceResults.every((e) => e.passed) : !!(outcome && outcome.selfReportChecksPassed)
    }
    if (evidenceResults.length === 0 && outcome) {
      if (isFixPiece) {
        log(`Build WARNING: fix piece ${piece.id} supplied no closureChecks for any of its findings [${piece.findingIds.join(', ')}] — marked blocked, not trusted on self-report.`)
      } else {
        log(`Build WARNING: task piece ${piece.id} had no declared test command — this should have been caught by hardEligibilityCheck before Build; falling back to the implementer's own self-report as a last resort.`)
      }
    }
    results.push({
      id: piece.id,
      description: piece.description,
      status: passed ? 'complete' : 'blocked',
      fixAttempts: attempt,
      diffSummary: outcome ? outcome.diffSummary : null,
      changedFiles: [...changedFilesAllAttempts],
      // Kept separate on purpose: addressedFindingIds is what evidence
      // actually verified; selfReportedFindingIds is only the
      // implementer's unverified claim. Collapsing these into one field
      // (as an earlier version did, falling back to the self-report when
      // no closure check existed) let a blocked piece's report show
      // self-reported finding IDs indistinguishably from verified ones —
      // misleading for anyone reading the evidence trail without also
      // cross-checking `status`.
      addressedFindingIds: closureChecksUsed.map((c) => c.findingId),
      selfReportedFindingIds: (outcome && outcome.addressedFindingIds) || [],
      closureCheckResults: closureChecksUsed.map((c) => ({ findingId: c.findingId, commandArgv: c.commandArgv, result: evidenceResults.find((e) => e.id === `${piece.id}:${c.findingId}`) })),
      evidence: evidenceResults,
      maxRetriesHitForPiece: !passed && attempt >= MAX_FIX_ATTEMPTS,
    })
  }
  allBuildResults.push(...results)
  return results
}

let changeSet = planningBlocked ? [] : await buildPieces(taskPieces)
if (!planningBlocked) {
  log(`Build: ${changeSet.filter((p) => p.status === 'complete').length}/${changeSet.length} task pieces complete (evidence-verified)`)
}

// --- phase 5: verify (persistent finding ledger, risk-sized lenses) -----------

phase('Verify')
const LENSES = verifyLenses(risk)
const ledger = createLedger()
let verifyRound = 0
const roundSummaries = []
let verifyConverged = planningBlocked ? false : undefined
// Accumulates every lens that has EVER actually returned a result across
// all rounds. A lens whose reviewer call is blocked/errored on every round
// it's scheduled never enters this set, and the release gate requires every
// risk-selected lens to be in it — this is what prevents "reviewer failed,
// ledger stayed empty, verification converged" from ever being a release
// path, independent of how many rounds run or what round it happens on.
const lensesEverCovered = new Set()
// Set after any round whose fixPieces actually changed files, so the NEXT
// round is forced broad instead of narrowly retesting only the lenses that
// originally found something — a requirements fix touching shared code
// could introduce a security or data-integrity regression that a
// requirements-only retest would never see. This is the direct fix for
// "fixes aren't reviewed for regressions outside their original lens."
let forceBroadNextRound = false

if (!planningBlocked) {
  while (verifyRound < MAX_VERIFY_ROUNDS) {
    verifyRound++
    const openFindings = unresolvedAnything(ledger)
    // Round 1 (or any round with no open findings yet, or any round right
    // after fixes actually changed files) is a broad review across all
    // risk-selected lenses. Other rounds only retest what's actually open —
    // this is the direct fix for "fresh stateless reviewers every round,"
    // which is what made findings grow instead of converge.
    const roundKind = verifyRound === 1 || openFindings.length === 0 || forceBroadNextRound ? 'broad' : 'retest'
    forceBroadNextRound = false
    const lensesThisRound = roundKind === 'broad' ? LENSES : [...new Set(openFindings.map((f) => f.lens))].filter((l) => LENSES.includes(l))

    const reviewsRaw = await parallel(
      lensesThisRound.map((lens) => () => {
        const opts = {
          agentType: 'adversarial-reviewer',
          phase: 'Verify',
          label: `review:${lens}:round${verifyRound}`,
          schema: REVIEW_SCHEMA,
        }
        if (lens === 'security' || (risk.score >= 4 && lens === 'data_integrity')) {
          opts.model = 'opus'
          opts.effort = 'high'
        }
        return agent(reviewPrompt(lens, ticket, intake, changeSet, roundKind, openFindings.filter((f) => f.lens === lens)), opts).then((r) => {
          record('adversarial-reviewer')
          return { lens, result: r }
        }).catch((err) => {
          log(`Verify round ${verifyRound} WARNING: lens "${lens}" call rejected: ${err && err.message ? err.message : err}`)
          return { lens, result: null }
        })
      })
    )
    // lensesReturned reflects lenses whose agent() call actually came back
    // with a result, NOT lenses that were merely scheduled — a blocked or
    // errored reviewer call must not count as "this lens was covered," or a
    // transient failure would silently resolve real open findings for that
    // lens purely because nothing reappeared (nothing ran, either). The
    // .catch() above already wraps every thunk in { lens, result: null } on
    // rejection, but this filters raw null/undefined too as a defensive
    // backstop against parallel() itself substituting a bare null for a
    // thunk that threw before reaching that .catch().
    const returned = reviewsRaw.filter((r) => r && r.result)
    // Bind every finding to the SCHEDULED lens (r.lens, the value this
    // script itself passed into the agent() call), never to whatever lens
    // the model's own output claims — a reviewer that mislabels its output
    // (e.g. scheduled as "security" but self-reports lens: "requirements")
    // must not be able to advance an unrelated lens's coverage or file its
    // findings under the wrong bucket. If a reviewer's self-reported lens
    // disagrees with what it was scheduled as, that's flagged, not trusted.
    const reviews = returned.map((r) => {
      if (r.result.lens && r.result.lens !== r.lens) {
        log(`Verify round ${verifyRound} WARNING: reviewer scheduled as "${r.lens}" self-reported lens "${r.result.lens}" — using the scheduled lens, not the self-report`)
      }
      return { ...r.result, lens: r.lens }
    })
    const lensesReturned = returned.map((r) => r.lens)
    lensesReturned.forEach((l) => lensesEverCovered.add(l))
    if (lensesReturned.length < lensesThisRound.length) {
      log(`Verify round ${verifyRound} WARNING: ${lensesThisRound.length - lensesReturned.length} scheduled lens(es) returned no result and are NOT treated as covered this round: ${lensesThisRound.filter((l) => !lensesReturned.includes(l)).join(', ')}`)
    }

    const reqReview = reviews.find((r) => r.lens === 'requirements')
    const requirementsFindingsThisRound = reqReview ? reqReview.criteriaStatus : null

    // An unmet or partially_met acceptance criterion is a real release
    // blocker, not just a status field to display — synthesize it into the
    // SAME ledger machinery every other finding goes through (fingerprint,
    // severity, closure check), rather than leaving criteriaStatus as an
    // unconsumed report field that a clean requirements review with zero
    // `findings` could otherwise slip past entirely.
    const validAcIds = new Set(intake.acceptanceCriteria.map((ac) => ac.id))
    const criteriaFindings = (reqReview ? reqReview.criteriaStatus : [])
      // Only real AC-# ids from the ticket count — a reviewer hallucinating
      // a criterionId that was never actually part of intake.
      // acceptanceCriteria must not be able to manufacture a fake blocker
      // (or, conversely, have a real unmet AC crowded out by noise).
      .filter((c) => validAcIds.has(c.criterionId) && (c.status === 'unmet' || c.status === 'partially_met'))
      .map((c) => ({
        lens: 'requirements',
        rule: 'unmet-acceptance-criterion',
        acGate: true,
        criterionId: c.criterionId,
        location: `acceptance-criteria:${c.criterionId}`,
        description: `Acceptance criterion ${c.criterionId} is ${c.status}`,
        severity: c.status === 'unmet' ? 'blocker' : 'major',
      }))
    // A requirements reviewer that actually ran this round but returned an
    // incomplete criteriaStatus (missing an AC-# entirely, or duplicating
    // one while skipping another) has NOT verified those criteria — an
    // unassessed criterion is not evidence it's met, so treat it the same
    // as 'unmet' rather than letting an incomplete report pass silently.
    // This is a deterministic comparison against intake.acceptanceCriteria,
    // not something the reviewer gets to self-certify as complete.
    const missingCriteriaFindings = []
    if (reqReview) {
      const assessedIds = new Set((reqReview.criteriaStatus || []).map((c) => c.criterionId))
      for (const ac of intake.acceptanceCriteria) {
        if (!assessedIds.has(ac.id)) {
          missingCriteriaFindings.push({
            lens: 'requirements',
            rule: 'unassessed-acceptance-criterion',
            acGate: true,
            criterionId: ac.id,
            location: `acceptance-criteria:${ac.id}`,
            description: `Acceptance criterion ${ac.id} was never assessed by the requirements reviewer this round (missing from criteriaStatus) — treated as unverified, not as met.`,
            severity: 'blocker',
          })
        }
      }
    }

    const rawFindings = reviews.flatMap((r) => r.findings.map((f) => ({ ...f, lens: r.lens }))).concat(criteriaFindings).concat(missingCriteriaFindings)
    // applyReviewRound is the only function that mutates ledger state; the
    // adversarial-reviewer agents above only supply raw findings, they never
    // set resolved/open themselves. Findings not reproduced this round move
    // to resolved_pending_check; resolveIfClosureCheckPassed immediately
    // after is the only path from there to a terminal 'resolved' state —
    // this is what lets resolved_pending_check ever actually clear instead
    // of blocking release forever.
    applyReviewRound(ledger, rawFindings, verifyRound, lensesReturned)
    await resolveIfClosureCheckPassed(ledger, runEvidence)

    // There used to be an auto-waive step here that flipped still-open minor
    // findings to 'waived' on the final round, because a minor finding never
    // routed to a fix piece could not leave 'open' on its own and so blocked
    // convergence unconditionally. That was a workaround for the gate requiring
    // an empty ledger. Now that advisory findings are excluded from the gate and
    // from the fix loop by isActionableFinding, minors simply stay 'open' and
    // are reported as advisory. Nothing needs to pretend they were reviewed and
    // waived, which is more honest than the auto-waiver was: a person reading
    // the report sees an open observation, not a machine-generated waiver.

    const openNow = openActionable(ledger)
    const stillUnresolved = unresolvedAnything(ledger)
    roundSummaries.push({
      round: verifyRound,
      kind: roundKind,
      lensesScheduled: lensesThisRound,
      lensesReturned,
      openBlockersOrMajors: openNow.length,
      totalUnresolved: stillUnresolved.length,
      requirementsFindings: requirementsFindingsThisRound,
    })
    log(`Verify round ${verifyRound} (${roundKind}, lenses=[${lensesReturned.join(', ')}]): ${openNow.length} open blocker/major, ${stillUnresolved.length} total unresolved`)

    // Convergence requires BOTH an empty ledger AND every risk-selected
    // lens having actually returned a result since the last real code
    // change (lensesEverCovered, reset whenever a fix changes files — see
    // above). An empty ledger from "nothing was ever reviewed" must never
    // report as converged just because a reviewer call failed and nothing
    // reappeared to contradict it.
    const allLensesCovered = LENSES.every((l) => lensesEverCovered.has(l))
    if (stillUnresolved.length === 0 && allLensesCovered) {
      verifyConverged = true
      break
    }
    if (stillUnresolved.length === 0 && !allLensesCovered) {
      log(`Verify round ${verifyRound}: ledger is empty but lens(es) [${LENSES.filter((l) => !lensesEverCovered.has(l)).join(', ')}] never returned a result since the last code change — NOT reporting convergence yet.`)
    }

    // Deterministic fix-task generation, restricted to ACTIONABLE findings:
    // acceptance-criterion findings and blockers. Major/minor findings from the
    // quality lenses are recorded in the ledger and reported as advisory, and
    // deliberately never generate a fix task — see isActionableFinding for the
    // measured reason. The ticket's acceptance criteria are what this pipeline
    // is accountable for; a reviewer's suggestion to improve something nobody
    // asked about is information for the human reading the report.
    const toFix = Object.values(ledger.findingsById).filter((f) => f.state === 'open' && isActionableFinding(f))
    const fixPieces = []
    // Group size 2, not 3: a real validation run grouped 3 findings into one
    // fix-piece and the resulting task (describing all 3 fixes plus a test
    // file in one diffSummary) pushed code-implementer into a retry spiral —
    // failing the combined "all required fields present" + "under maxLength"
    // schema check repeatedly, then hallucinating literal tool-call XML tags
    // (`</diffSummary><parameter name="...">`) into the diffSummary string
    // itself, corrupting the JSON payload until the retry cap was exhausted.
    // Capping description length alone (see IMPLEMENT_SCHEMA/REVIEW_SCHEMA
    // comments) did not prevent this — it only added a second simultaneous
    // constraint for the model to juggle. Smaller groups mean less content
    // to compress into one diffSummary, which lowers how often the model
    // hits that compounding-constraint failure mode in the first place.
    for (let i = 0; i < toFix.length; i += 2) {
      const group = toFix.slice(i, i + 2)
      const pieceId = `fix-r${verifyRound}-${Math.floor(i / 2) + 1}`
      group.forEach((f) => { f.state = 'fixing'; f.fixTaskPieceId = pieceId })
      fixPieces.push({
        id: pieceId,
        description: group.map((f) => `[${f.id}] ${f.description}`).join(' | '),
        // Strip a trailing line-number suffix (case/whitespace preserved,
        // unlike fingerprinting's normalized stripLineSuffix) so two
        // findings in the same file at different lines don't look like two
        // distinct files to the implementer.
        //
        // Requirements/criteria findings are the exception, and getting this
        // wrong deadlocked the loop: they carry a synthetic location of the
        // form `acceptance-criteria:AC-2`, whose suffix is not numeric, so the
        // strip above left it intact and the fix piece was handed
        // files: ['acceptance-criteria:AC-2'] — a path that does not exist.
        // code-implementer is explicitly instructed to refuse a task piece
        // whose premise doesn't match the codebase and to write nothing
        // outside its files list, so those pieces could only ever block. The
        // findings then sat in 'fixing' forever and the release gate could
        // never pass. Fall back to the files the build actually touched, which
        // is where an unmet acceptance criterion has to be addressed anyway.
        files: (() => {
          const real = [...new Set(
            group
              .map((f) => (f.location || '').replace(/:\d+(-\d+)?$/, ''))
              .filter((loc) => loc && !loc.startsWith('acceptance-criteria:'))
          )]
          if (real.length) return real
          return [...new Set(allBuildResults.flatMap((p) => p.changedFiles || []))]
        })(),
        findingIds: group.map((f) => f.id),
      })
    }
    const fixResults = await buildPieces(fixPieces)
    changeSet = changeSet.concat(fixResults)
    // Trigger on ANY fix piece reaching 'complete', not on the implementer's
    // self-reported changedFiles list. A prior version keyed this reset on
    // changedFiles.length > 0, which a live adversarial test (real code run
    // through this workflow with a mocked implementer) proved exploitable:
    // an implementer that edits shared code but reports changedFiles: []
    // (or omits the field) left lensesEverCovered un-reset, so stale
    // pre-fix coverage from unrelated lenses silently satisfied the release
    // gate. A piece reaching 'complete' already required its evidence-
    // runner-verified closure checks to pass by real exit code (see
    // buildPieces' findingCoverageComplete/passed logic) — that is a much
    // smaller trust surface than a free-text file list, since it means the
    // implementer did SOMETHING that a real command verified, even if we
    // can't independently confirm exactly which files.
    if (fixResults.some((r) => r.status === 'complete')) {
      forceBroadNextRound = true
      // Coverage must be tied to the LATEST code, not the whole run's
      // history. Without this reset, a lens that returned a result before
      // this fix would still count as "ever covered" even though it never
      // saw the code this fix just changed — the release gate would then
      // accept stale pre-fix coverage as if it verified the current
      // snapshot. Clearing the set forces every risk-selected lens to
      // actually return a fresh result again before release can pass,
      // which is the whole point of forcing the next round broad.
      lensesEverCovered.clear()
    }
    // Wire each fix piece's actual closure-check commands onto the ledger
    // entries they claim to address, then independently re-run those
    // checks — this is the only path that can move a finding out of
    // resolved_pending_check into a terminal resolved state.
    for (const result of fixResults) {
      for (const cc of result.closureCheckResults || []) {
        const entry = ledger.findingsById[cc.findingId]
        if (entry) entry.closureCheck = { id: `${result.id}:${cc.findingId}`, argv: cc.commandArgv }
      }
    }
    // A fix piece reaching 'complete' already means buildPieces() itself
    // verified every one of its closure checks passed by real exit code
    // (see findingCoverageComplete in buildPieces).
    //
    // A BLOCKED fix piece used to leave its findings in 'fixing' permanently,
    // on the reasoning that a failed fix shouldn't be quietly recycled. In a
    // real run that turned out to be a dead end with no exit: nothing
    // transitions a 'fixing' finding. New fix pieces are generated only from
    // 'open' (see the allOpen filter below), a reappearing finding is
    // explicitly not reset out of 'fixing' (see applyReviewRound), and only
    // 'open'/'ready_for_retest' can reach resolved_pending_check. Since the
    // gate counts 'fixing' as non-terminal, one blocked piece in round 1
    // guaranteed the whole run could never pass, and the remaining rounds were
    // spent unable to touch the thing that was blocking them. SYN-1014 lost
    // four findings across two blocked pieces exactly this way.
    //
    // MAX_FIX_ATTEMPTS bounds retries WITHIN one piece. The verify loop has
    // its own separate round budget, and a finding that defeated one fix piece
    // deserves the remaining rounds rather than being written off in the
    // first. So a blocked piece returns its findings to 'open' to be grouped
    // into a fresh piece next round, and records how many pieces have now been
    // spent on them so the run report shows the real cost instead of hiding it.
    for (const f of toFix) {
      const piece = fixResults.find((r) => r.id === f.fixTaskPieceId)
      if (!piece) continue
      if (piece.status === 'complete') {
        f.state = 'ready_for_retest'
      } else {
        f.fixPiecesSpent = (f.fixPiecesSpent || 0) + 1
        f.state = 'open'
        f.fixTaskPieceId = null
      }
    }
    const reopened = toFix.filter((f) => f.state === 'open' && f.fixPiecesSpent)
    if (reopened.length) {
      log(`Verify round ${verifyRound}: ${reopened.length} finding(s) had their fix piece blocked and were returned to open for a later round: ${reopened.map((f) => `${f.id}(${f.fixPiecesSpent} piece(s) spent)`).join(', ')}`)
    }
    // ready_for_retest findings are picked up by the NEXT iteration's retest
    // scope (lensesThisRound includes any lens with unresolved findings —
    // see the roundKind/lensesThisRound computation at the top of this
    // loop). If that next round's reviewer doesn't reproduce it,
    // applyReviewRound moves it to resolved_pending_check, and the
    // resolveIfClosureCheckPassed call right after applyReviewRound is what
    // actually clears it to a terminal 'resolved' state — see there for why
    // this can't happen in the same iteration a fix piece completes.
  }
}

// Reported once after the loop rather than per round: the same advisory
// findings would otherwise be re-logged every round, and the point is a single
// clear statement of what the pipeline saw and chose not to touch. Logged even
// when the loop converged on round 1, which is the common case now and exactly
// when a reader most needs to know that observations exist and were left alone.
{
  const advisory = advisoryFindings(ledger)
  if (advisory.length) {
    log(`Verify: ${advisory.length} advisory finding(s) recorded and NOT auto-fixed (no acceptance criterion attached, not blocker severity) — reported for human triage: ${advisory.map((f) => `${f.id}(${f.severity}, ${f.lens})`).join(', ')}`)
  }
}

// --- confirmation round -----------------------------------------------------
//
// The verify loop has an off-by-one that no amount of extra rounds fixes. Every
// round may apply fixes, a fix that changes files clears lensesEverCovered, and
// the gate requires every lens to have reported since the last code change. So
// the LAST round's fixes are structurally unconfirmable: raising
// MAX_VERIFY_ROUNDS just relocates the same problem to the new last round.
//
// Measured across this session's batch, three runs (SYN-1002, SYN-1001,
// SYN-1003) ended with every one of their non-terminal findings in
// `ready_for_retest` and NONE in `open` or `fixing`. `ready_for_retest` means
// the fix landed and its closure check already passed by real exit code; all
// that was missing was one review round declining to reproduce it. Each of
// those runs was a single confirmation pass away from a passing gate, and the
// budget could never supply it.
//
// So: after the fix/review loop exhausts its rounds, if the only thing standing
// in the way is retest confirmation, run exactly one more review round that
// applies NO fixes. It can only resolve findings or reproduce them honestly. It
// cannot introduce a new fix, so it cannot re-invalidate lens coverage, which
// is what makes it terminate. Refusing to release unconfirmed code stays
// intact; this gives the loop a way to actually obtain that confirmation.
let confirmationRoundRan = false
let confirmationRoundReproduced = []
if (!planningBlocked && !verifyConverged) {
  const nonTerminal = unresolvedAnything(ledger)
  const onlyAwaitingRetest = nonTerminal.length > 0 && nonTerminal.every((f) => f.state === 'ready_for_retest')
  if (onlyAwaitingRetest) {
    confirmationRoundRan = true
    verifyRound++
    // BROAD, not just the lenses holding pending findings. The gate requires
    // every risk-selected lens to have reported since the last code change, and
    // the final round's fixes changed files — so confirming only the pending
    // lenses leaves the rest uncovered and the gate still refuses, which a
    // narrower first version of this block did. A broad pass both confirms the
    // retests and satisfies the coverage requirement, and it is exactly the
    // cross-lens regression check forceBroadNextRound was queueing with nowhere
    // to run it.
    const lensesToConfirm = LENSES
    // This round IS that queued regression check, so it is no longer skipped.
    forceBroadNextRound = false
    log(`Verify: round budget (${MAX_VERIFY_ROUNDS}) exhausted with ${nonTerminal.length} finding(s) awaiting retest confirmation and none open — running one fix-free broad confirmation round over all ${lensesToConfirm.length} lens(es).`)

    const confirmRaw = await parallel(
      lensesToConfirm.map((lens) => () => {
        const opts = {
          agentType: 'adversarial-reviewer',
          phase: 'Verify',
          label: `confirm:${lens}:round${verifyRound}`,
          schema: REVIEW_SCHEMA,
        }
        if (lens === 'security' || (risk.score >= 4 && lens === 'data_integrity')) {
          opts.model = 'opus'
          opts.effort = 'high'
        }
        return agent(reviewPrompt(lens, ticket, intake, changeSet, 'broad', nonTerminal.filter((f) => f.lens === lens)), opts).then((r) => {
          record('adversarial-reviewer')
          return { lens, result: r }
        }).catch((err) => {
          log(`Verify confirmation WARNING: lens "${lens}" call rejected: ${err && err.message ? err.message : err}`)
          return { lens, result: null }
        })
      })
    )
    const confirmReturned = confirmRaw.filter((r) => r && r.result)
    const confirmReviews = confirmReturned.map((r) => ({ ...r.result, lens: r.lens }))
    const confirmLensesReturned = confirmReturned.map((r) => r.lens)
    confirmLensesReturned.forEach((l) => lensesEverCovered.add(l))
    if (confirmLensesReturned.length < lensesToConfirm.length) {
      log(`Verify confirmation WARNING: ${lensesToConfirm.length - confirmLensesReturned.length} lens(es) returned no result and are NOT treated as covered: ${lensesToConfirm.filter((l) => !confirmLensesReturned.includes(l)).join(', ')}`)
    }

    // Same ledger machinery as any other round. Findings the confirmation
    // round does not reproduce become resolved_pending_check, then a passing
    // closure check clears them to resolved. Deliberately no fix generation
    // after this point.
    const confirmFindings = confirmReviews.flatMap((r) => (r.findings || []).map((f) => ({ ...f, lens: r.lens })))
    applyReviewRound(ledger, confirmFindings, verifyRound, confirmLensesReturned)
    await resolveIfClosureCheckPassed(ledger, runEvidence)

    confirmationRoundReproduced = unresolvedAnything(ledger)
    const stillOpen = confirmationRoundReproduced.length
    const allLensesCoveredNow = LENSES.every((l) => lensesEverCovered.has(l))
    if (stillOpen === 0 && allLensesCoveredNow) {
      verifyConverged = true
      log('Verify: confirmation round cleared every remaining finding — verification converged.')
    } else {
      log(`Verify: confirmation round left ${stillOpen} finding(s) unresolved${allLensesCoveredNow ? '' : ' and not every lens has reported since the last code change'} — not reporting convergence.`)
    }
    roundSummaries.push({
      round: verifyRound,
      kind: 'confirmation',
      lensesScheduled: lensesToConfirm,
      lensesReturned: confirmLensesReturned,
      openBlockersOrMajors: openActionable(ledger).length,
      totalUnresolved: stillOpen,
      requirementsFindings: null,
    })
  }
}

const maxVerifyRoundsHit = !planningBlocked && !verifyConverged && verifyRound >= MAX_VERIFY_ROUNDS
// A fix applied on the LAST round of the budget sets forceBroadNextRound to
// queue a regression check across all lenses — but the while loop's own
// condition (verifyRound < MAX_VERIFY_ROUNDS) prevents that next round from
// ever running, so the queued regression check is silently skipped. This is
// folded into maxVerifyRoundsHit's generic "did not converge" gate reason
// already (since verifyConverged never got set true in this scenario), but
// it deserves its own explicit, specific reason rather than being invisible
// inside a generic round-budget message — a human reading the run report
// should see exactly why, not just that rounds ran out.
const regressionCheckSkippedAtRoundBudget = !planningBlocked && forceBroadNextRound
const finalOpenBlockersOrMajors = openActionable(ledger)
const finalUnresolved = unresolvedAnything(ledger)

// --- phase 6: release (deterministic gate, then mechanical execution) -----------

phase('Release')

const gateReasons = []
if (planningBlocked) gateReasons.push(`planning never produced an eligible plan: ${planningBlockedReason}`)
if (!planningBlocked && allBuildResults.some((p) => p.status === 'blocked')) {
  gateReasons.push(`build has blocked piece(s): ${allBuildResults.filter((p) => p.status === 'blocked').map((p) => p.id).join(', ')}`)
}
if (!planningBlocked && finalOpenBlockersOrMajors.length > 0) {
  // Say which kind, because "blocker/major" was inherited from the old
  // severity-based rule and became wrong once actionability stopped tracking
  // severity: an unmet acceptance criterion blocks at any severity, and a
  // major-severity observation with no AC attached does not block at all. A
  // reader of the run report needs to see which of the two is holding it.
  gateReasons.push(
    `${finalOpenBlockersOrMajors.length} unresolved actionable finding(s): ` +
    finalOpenBlockersOrMajors
      .map((f) => `${f.id} (${f.acGate ? `acceptance criterion ${f.criterionId}` : 'blocker'})`)
      .join(', ')
  )
}
if (!planningBlocked && finalUnresolved.length > 0) {
  const byState = finalUnresolved.reduce((acc, f) => { acc[f.state] = (acc[f.state] || 0) + 1; return acc }, {})
  gateReasons.push(`${finalUnresolved.length} finding(s) not in a terminal resolved/waived state: ${JSON.stringify(byState)}`)
}
if (!planningBlocked && maxVerifyRoundsHit) {
  gateReasons.push(`verification did not converge within ${MAX_VERIFY_ROUNDS} rounds`)
}
if (regressionCheckSkippedAtRoundBudget) {
  gateReasons.push('a fix applied on the final verify round changed files and queued a cross-lens regression check that never ran because the round budget was exhausted — this is a distinct, specific reason from generic non-convergence: real code changed after the last full review')
}
// A risk-selected lens that never once actually returned a result (every
// scheduled call for it was blocked/errored) must block release even if the
// ledger is otherwise empty — an empty ledger from "nothing was ever
// reviewed" and an empty ledger from "everything was reviewed and found
// clean" are NOT the same thing, and only the gate can tell them apart.
if (!planningBlocked) {
  const uncoveredLenses = LENSES.filter((l) => !lensesEverCovered.has(l))
  if (uncoveredLenses.length > 0) {
    gateReasons.push(`required review lens(es) never returned a result since the last code change (lensesEverCovered is reset whenever a fix modifies files): ${uncoveredLenses.join(', ')}`)
  }
}

// Every required check must actually have been run and passed by real exit
// code — computed here, not asserted by any agent. This is the direct fix
// for workflow.js's ordering bug where anyBlockedPiece was computed AFTER
// the release decision.
let requiredCheckResults = []
if (gateReasons.length === 0) {
  const requiredCheckResultsRaw = await parallel(REQUIRED_CHECKS.map((c) => () => runEvidence(c, 'Release')))
  requiredCheckResults = requiredCheckResultsRaw.map((r, i) => r || { id: REQUIRED_CHECKS[i].id, passed: false, exitCode: null, note: 'parallel() call for this check produced no result' })
  const failedChecks = requiredCheckResults.filter((r) => !r.passed)
  if (failedChecks.length > 0) {
    gateReasons.push(`required release check(s) failed by real exit code: ${failedChecks.map((c) => `${c.id}(exit=${c.exitCode})`).join(', ')}`)
  }
}

const gateDecision = {
  pass: gateReasons.length === 0,
  reasons: gateReasons,
  requiredCheckResults,
  openBlockersOrMajors: finalOpenBlockersOrMajors.map((f) => f.id),
}

let release = {
  prOpened: false,
  merged: false,
  deployed: false,
  ticketClosed: false,
  notes: gateDecision.pass
    ? null
    : `Release gate did not pass: ${gateReasons.join('; ')}`,
}

if (gateDecision.pass) {
  const releaseResult = await safeAgent(releasePrompt(ticket, changeSet, DRY_RUN, gateDecision), {
    agentType: 'release-manager',
    phase: 'Release',
    label: 'release',
    schema: RELEASE_SCHEMA,
  })
  record('release-manager')
  if (!releaseResult) {
    // agent() returned null (blocked/errored call) — do not crash on
    // dereferencing it; report the gate's own pass as real, but the actual
    // release execution as unknown/incomplete, which the status computation
    // below already treats correctly as not a success (prOpened stays false).
    release = { prOpened: false, merged: false, deployed: false, ticketClosed: false, notes: 'Release gate passed, but the release-manager call was blocked or errored and produced no result — no release action was confirmed to have happened.' }
    log('Release: gate PASSED, but release-manager call produced no result — treating as incomplete, not a success')
  } else {
    release = releaseResult
    // A live adversarial test proved release-manager's prOpened/merged/
    // deployed/ticketClosed booleans were copied straight into the run
    // report and treated as proof of completion, contradicting this
    // pipeline's own design principle (every other completion claim in
    // this file — checksPassed, closureChecks, exit codes — is
    // independently re-verified, never trusted as a bare agent assertion).
    // If release-manager claims prOpened, independently re-check that
    // exact PR number via evidence-runner, the same narrow-command-with-
    // real-exit-code pattern used everywhere else. A claim with no
    // checkable prNumber, or a PR check that fails, downgrades prOpened to
    // false rather than trusting the claim.
    if (release.prOpened) {
      if (release.prNumber === null || release.prNumber === undefined) {
        log('Release WARNING: release-manager claimed prOpened but supplied no prNumber to verify — treating prOpened as unverified, not true.')
        release.prOpened = false
        release.merged = false
        release.prOpenedUnverifiedReason = 'release-manager claimed prOpened but gave no prNumber to independently check'
      } else {
        // A live adversarial test proved checking "does PR #N exist" alone
        // is not enough: release-manager could cite any pre-existing,
        // unrelated PR number and the check would pass vacuously, since
        // nothing bound the checked PR to THIS ticket's change. The fix:
        // fetch title/body too, and deterministically verify (in this
        // script's own code, not by asking evidence-runner or
        // release-manager to judge it) that (a) the PR is in a state
        // consistent with what was actually claimed (OPEN if only
        // prOpened, MERGED if merged is also claimed — a merged PR
        // legitimately no longer shows state: OPEN, so checking for OPEN
        // unconditionally would incorrectly reject a real successful
        // merge), and (b) the ticket's own id string appears in the PR's
        // title or body — a cheap but real binding check, since
        // releasePrompt already instructs release-manager to link the
        // source ticket in the PR description. This same PR check verifies
        // BOTH prOpened and merged; deployed/ticketClosed have no
        // analogous cheap, generic command (no universal "check deploy
        // status" or "check ticket system" API this pipeline can assume),
        // so they remain self-reported and are documented as such — see
        // README §7's release-manager row.
        // Two live-execution bugs were found and fixed in how this check is
        // built:
        // (1) A previous version parsed prCheck.stdoutHead as the complete
        //     gh pr view JSON response — but stdoutHead is documented as a
        //     TRUNCATED head (evidence-runner reports only the first ~40
        //     lines), so a real PR with a long body would legitimately blow
        //     past that truncation and fail to parse, incorrectly rejecting
        //     a genuine release.
        // (2) A previous version checked "does the exact marker line
        //     appear," which a live test defeated by putting MULTIPLE
        //     Source-Ticket lines (for different ticket ids) in one PR body
        //     — that PR could then satisfy any of those tickets' checks,
        //     breaking exclusive binding between one PR and one ticket.
        // Both are fixed by pushing the counting into gh's own --jq filter
        // server-side: it returns a small, bounded JSON object (never
        // subject to stdoutHead truncation regardless of PR body length)
        // containing the PR's state and TWO counts — how many lines exactly
        // equal this ticket's own marker, and how many lines match the
        // Source-Ticket pattern at all. Verified identity requires exactly
        // one marker line total, and that line must be this ticket's own.
        const sourceTicketLine = `Source-Ticket: ${ticket.id}`
        // JSON.stringify for the jq string literal, not a hand-rolled
        // .replace(/"/g, ...) — a ninth-round live test flagged that manual
        // escaping only covers double quotes, not backslashes or other
        // jq-string-literal-sensitive characters a future non-SYN-XXXX
        // ticket id scheme might contain. JSON string-literal syntax and jq
        // string-literal syntax are compatible for this purpose.
        // `.body // ""` guards a PR with no description at all (gh returns
        // body: null) — jq's `split` on null throws, which the exit-code
        // path already treats as "unverified, not verified" (fail-closed),
        // but handling it explicitly here is cleaner than relying on that
        // fallback.
        const jqSourceLineLiteral = JSON.stringify(sourceTicketLine)
        const jqFilter = `{state: .state, matchingMarkerCount: ([(.body // "") | split("\\n")[] | select(. == ${jqSourceLineLiteral})] | length), totalMarkerCount: ([(.body // "") | split("\\n")[] | select(test("^Source-Ticket: "))] | length)}`
        const prCheck = await runEvidence({ id: 'release:pr-exists', argv: ['gh', 'pr', 'view', String(release.prNumber), '--json', 'state,body', '--jq', jqFilter] }, 'Release')
        release.prCheckResult = prCheck
        let prVerified = false
        let mergedVerified = false
        let prUnverifiedReason = null
        if (!prCheck.passed) {
          prUnverifiedReason = `independent PR check failed by real exit code: ${prCheck.exitCode}`
        } else {
          let prData = null
          try { prData = JSON.parse(prCheck.stdoutHead) } catch { /* prData stays null, handled below */ }
          if (!prData) {
            prUnverifiedReason = 'PR check exit code was 0 but stdout was not valid JSON — cannot verify PR identity'
          } else if (prData.totalMarkerCount !== 1) {
            // Exactly one Source-Ticket marker line total, of ANY ticket —
            // a PR with zero markers isn't bound to anything; a PR with
            // multiple markers (even if one of them is this ticket's own)
            // is not exclusively bound to this ticket, so it must not be
            // trusted for this run either.
            prUnverifiedReason = prData.totalMarkerCount === 0
              ? `PR #${release.prNumber} exists, but its body does not contain the required "${sourceTicketLine}" line — cannot confirm this PR is actually for this change`
              : `PR #${release.prNumber} contains ${prData.totalMarkerCount} Source-Ticket marker lines, not exactly 1 — a PR must be exclusively bound to one ticket, not shared across multiple`
          } else if (prData.matchingMarkerCount !== 1) {
            prUnverifiedReason = `PR #${release.prNumber} has exactly one Source-Ticket marker, but it does not match this ticket ("${sourceTicketLine}") — this PR belongs to a different ticket`
          } else if (release.merged && prData.state === 'MERGED') {
            prVerified = true
            mergedVerified = true
          } else if (release.merged && prData.state !== 'MERGED') {
            prUnverifiedReason = `release-manager claimed merged=true, but PR #${release.prNumber}'s actual state is "${prData.state}", not MERGED`
          } else if (!release.merged && prData.state === 'OPEN') {
            prVerified = true
          } else {
            prUnverifiedReason = `PR #${release.prNumber} exists and references this ticket, but its state ("${prData.state}") is inconsistent with what was claimed (prOpened, merged=${release.merged})`
          }
        }
        if (!prVerified) {
          log(`Release WARNING: release-manager claimed prOpened=true for PR #${release.prNumber}, but independent verification failed: ${prUnverifiedReason} — treating prOpened (and merged) as unverified, not true.`)
          release.prOpened = false
          release.merged = false
          release.prOpenedUnverifiedReason = prUnverifiedReason
        } else if (release.merged && !mergedVerified) {
          // Defensive: should be unreachable given the branches above, but
          // never let `merged: true` survive without having actually gone
          // through the mergedVerified === true path.
          release.merged = false
          release.prOpenedUnverifiedReason = 'merged claim could not be independently confirmed'
        }
      }
    } else if (release.merged) {
      // merged can't be true if prOpened isn't — a PR has to exist and be
      // referenced before it can be merged. This closes the case where an
      // agent reports prOpened: false but merged: true, which the schema
      // doesn't forbid but is logically incoherent and must not be
      // trusted.
      log('Release WARNING: release-manager claimed merged=true while prOpened=false — logically incoherent, treating merged as unverified.')
      release.merged = false
    }
    log(`Release: gate PASSED. pr=${release.prOpened} merged=${release.merged} deployed=${release.deployed} (dryRun=${DRY_RUN})`)
  }
} else {
  log(`Release: gate BLOCKED — ${gateReasons.join('; ')}`)
}
release.dryRun = DRY_RUN
release.gateDecision = gateDecision

// --- run report --------------------------------------------------------------

// Status reflects what actually happened, not just gate eligibility. Gate
// failing is always 'blocked'. Gate passing is only 'success' if the release
// step that was actually authorized to run also actually completed — a
// dry run that opens a PR as intended IS a success (merge/deploy were never
// supposed to happen); a non-dry-run that was authorized to merge but the PR
// never actually opened, or never actually closed the ticket, is NOT a
// success just because the gate passed. A dry run that reports having
// merged/deployed/closed anyway is a release-manager prompt violation —
// treated as untrustworthy, not as a success, regardless of what it claims.
let status
if (!gateDecision.pass) {
  status = 'blocked'
} else if (!release.prOpened) {
  status = 'blocked'
} else if (DRY_RUN && (release.merged || release.deployed || release.ticketClosed)) {
  status = 'blocked'
} else if (!DRY_RUN && (!release.merged || !release.deployed || !release.ticketClosed)) {
  status = 'blocked'
} else {
  status = 'success'
}

return {
  ticket: {
    id: ticket.id,
    issue_type: ticket.issue_type,
    complexity: ticket.complexity,
    ambiguity: ticket.ambiguity,
    domain: ticket.domain,
  },
  intake: { workType: intake.workType, acceptanceCriteriaCount: intake.acceptanceCriteria.length, ambiguityFlagged: intake.ambiguityFlagged },
  risk: { score: risk.score, blastRadius: risk.blastRadius, hazards: risk.hazards },
  discovery: { anglesRun: ANGLES, reportsReturned: discoveryReports.length },
  planning: planningBlocked
    ? { blocked: true, reason: planningBlockedReason, candidateCount: candidates.length, ineligibleCandidates }
    : {
        candidateCount: candidates.length,
        eligibleCandidateCount: eligibleCandidates.length,
        ineligibleCandidates,
        finalistCount: filtered ? filtered.finalists.length : null,
        selectedStrategy: tournament.selectedStrategy,
        taskPieceCount: taskPieces.length,
        judgeReasoning: tournament.reasoning,
      },
  buildLoop: {
    pieces: allBuildResults.map((p) => ({ id: p.id, status: p.status, fixAttempts: p.fixAttempts, evidence: p.evidence })),
    totalFixAttempts: allBuildResults.reduce((sum, p) => sum + p.fixAttempts, 0),
    maxRetriesHit: allBuildResults.some((p) => p.maxRetriesHitForPiece),
  },
  verifyLoop: {
    lensesAvailable: LENSES,
    rounds: verifyRound,
    roundSummaries,
    converged: !!verifyConverged,
    maxRoundsHit: maxVerifyRoundsHit,
    // fixPiecesSpent is reported so a finding that repeatedly defeated its fix
    // pieces is visible as such, rather than looking indistinguishable from one
    // nobody ever attempted.
    ledgerFinal: Object.values(ledger.findingsById).map((f) => ({ id: f.id, rule: f.rule, severity: f.severity, state: f.state, firstSeenRound: f.firstSeen.round, fixPiecesSpent: f.fixPiecesSpent || 0, waivedReason: f.waivedReason || null })),
    // The handoff to the human. These are the reviewers' observations that the
    // pipeline deliberately did not act on: real findings, none of them tied to
    // an acceptance criterion, none blocker severity. They carry description and
    // location because their whole purpose is to be read and triaged by a person
    // deciding whether any of them deserves its own ticket. Keeping them out of
    // the fix loop is what stops the pipeline from rewriting code nobody asked
    // it to touch; reporting them here is what keeps that from being a silent
    // loss of information.
    advisoryFindings: advisoryFindings(ledger).map((f) => ({
      id: f.id,
      lens: f.lens,
      rule: f.rule,
      severity: f.severity,
      location: f.location,
      description: clip(f.description, 500),
      firstSeenRound: f.firstSeen.round,
      state: f.state,
    })),
  },
  release,
  meta: {
    agentCallCount: Object.values(callCounts).reduce((a, b) => a + b, 0),
    status,
    callsByIdentity: callCounts,
  },
}
