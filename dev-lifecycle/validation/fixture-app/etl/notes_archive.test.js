import { test } from 'node:test'
import assert from 'node:assert/strict'
import { archiveNotes } from './notes_archive.js'

const validRecord = { id: 1, title: 'Note A', tagIds: ['work'], updatedAt: 1700000000000 }

test('archives an empty batch without error', () => {
  const archived = archiveNotes([])
  assert.deepEqual(archived, [])
})

test('archives a valid record with its primary tag', () => {
  const archived = archiveNotes([validRecord])
  assert.deepEqual(archived, [{ id: 1, title: 'Note A', primaryTag: 'WORK' }])
})

test('drops a record with no title', () => {
  const archived = archiveNotes([{ ...validRecord, title: '' }])
  assert.equal(archived.length, 0)
})

test('drops a record with an out-of-bounds timestamp', () => {
  const archived = archiveNotes([{ ...validRecord, updatedAt: 0 }])
  assert.equal(archived.length, 0)
})

// Added by SYN-1003 to capture the pre-refactor baseline (AC-3 evidence),
// now updated to the post-refactor expectation now that the divergence is
// closed. notes_export.js and tags_export.js both drop a record with a
// non-string tag reference (the shared validateRecord() checks
// `record.tagIds.some(t => typeof t !== 'string')`). notes_archive.js used to
// have a DIVERGED validate() that never ran that check, so the invalid record
// reached the archiving loop and threw on `record.tagIds[0].toUpperCase()`
// (42 has no toUpperCase). Now that notes_archive.js delegates to the same
// shared validateRecord(), the invalid-tag record is rejected by validation
// before it ever reaches the archiving loop, so it is dropped cleanly instead
// of throwing — this is the intended, tracked consequence of closing the
// divergence (this assertion changed from assert.throws to
// assert.equal(archived.length, 0)), not a regression.
test('drops a record with invalid tag references', () => {
  const archived = archiveNotes([{ ...validRecord, tagIds: [42] }])
  assert.equal(archived.length, 0)
})

// SYN-1013 is now fixed: validateRecord()'s tag check only verifies tagIds
// is an array of strings and does not reject an empty array, so a record
// with `tagIds: []` still reaches the archiving loop, but the primary-tag
// lookup is now null-safe (`record.tagIds[0]?.toUpperCase()`), so the record
// is archived with an undefined primaryTag instead of throwing.
test('SYN-1013: archives a record with an empty tagIds array instead of throwing', () => {
  const archived = archiveNotes([{ ...validRecord, tagIds: [] }])
  assert.deepEqual(archived, [{ id: 1, title: 'Note A', primaryTag: undefined }])
})

// A thrown error on one record (e.g. from unexpected malformed input that
// slips past validateRecord()) is isolated to that record: the batch
// continues processing subsequent records instead of the whole run halting.
test('skips a record that throws during processing and continues the batch', () => {
  const throwing = { ...validRecord, id: 2, get tagIds() { throw new Error('boom') } }
  const archived = archiveNotes([throwing, validRecord])
  assert.deepEqual(archived, [{ id: 1, title: 'Note A', primaryTag: 'WORK' }])
})

// Batch-level proof for AC-2: a record that would previously have crashed the
// whole run (either an empty-tagIds record, per SYN-1013, or a record
// engineered to throw during processing) is sandwiched between two valid
// records. The run must complete without throwing and both valid records —
// the one before and the one after the problem record — must still show up
// in the archived output, proving the failure is isolated per-record rather
// than aborting the rest of the batch.
test('archives valid records that surround a record that used to crash the batch', () => {
  const before = { ...validRecord, id: 1, title: 'Note A' }
  const emptyTags = { ...validRecord, id: 2, title: 'Note B', tagIds: [] }
  const throwing = { ...validRecord, id: 3, title: 'Note C', get tagIds() { throw new Error('boom') } }
  const after = { ...validRecord, id: 4, title: 'Note D' }

  assert.doesNotThrow(() => archiveNotes([before, emptyTags, throwing, after]))

  const archived = archiveNotes([before, emptyTags, throwing, after])
  const ids = archived.map((r) => r.id)
  assert.ok(ids.includes(1), 'record before the problem record should be archived')
  assert.ok(ids.includes(4), 'record after the problem record should be archived')

  // The emptyTags record (id 2) is valid per validateRecord() (tagIds: []
  // passes the type-only check) and is expected to be archived alongside
  // the surrounding valid records, with an undefined primaryTag rather than
  // throwing. Only the genuinely throwing record (id 3) should be dropped.
  assert.equal(archived.length, 3, 'exactly the throwing record (id 3) should be excluded from the batch')
  assert.ok(!ids.includes(3), 'the throwing record should not leak into the archived output')

  assert.deepEqual(
    archived.find((r) => r.id === 1),
    { id: 1, title: 'Note A', primaryTag: 'WORK' }
  )
  assert.deepEqual(
    archived.find((r) => r.id === 2),
    { id: 2, title: 'Note B', primaryTag: undefined }
  )
  assert.deepEqual(
    archived.find((r) => r.id === 4),
    { id: 4, title: 'Note D', primaryTag: 'WORK' }
  )
})

// AC-2 coverage for consecutive failures: two records that each throw during
// processing appear back-to-back in the same batch. A subtle off-by-one or
// loop-continuation bug (e.g. one that only recovers from a single failure
// before losing track of the loop, or that skips an extra record after a
// failure) would surface here but not in a test with only one isolated
// failure per batch.
test('skips two consecutive throwing records and still archives the valid records around them', () => {
  const before = { ...validRecord, id: 1, title: 'Note A' }
  const throwingA = { ...validRecord, id: 2, title: 'Note B', get tagIds() { throw new Error('boom-a') } }
  const throwingB = { ...validRecord, id: 3, title: 'Note C', get tagIds() { throw new Error('boom-b') } }
  const after = { ...validRecord, id: 4, title: 'Note D' }

  const archived = archiveNotes([before, throwingA, throwingB, after])
  const ids = archived.map((r) => r.id)

  assert.equal(archived.length, 2, 'both consecutive throwing records should be excluded, leaving only the two valid records')
  assert.ok(!ids.includes(2), 'the first consecutive throwing record should not leak into the archived output')
  assert.ok(!ids.includes(3), 'the second consecutive throwing record should not leak into the archived output')
  assert.deepEqual(
    archived.find((r) => r.id === 1),
    { id: 1, title: 'Note A', primaryTag: 'WORK' }
  )
  assert.deepEqual(
    archived.find((r) => r.id === 4),
    { id: 4, title: 'Note D', primaryTag: 'WORK' }
  )
})

// The catch block used to drop records silently with no way for a caller to
// tell "dropped because validateRecord() rejected it" apart from "dropped
// because something threw while processing it". A systemic bug that made
// every record throw would otherwise look identical to a batch where every
// record simply failed validation: an empty archived array either way, with
// zero diagnostic signal. archiveNotes() now accepts an optional `stats`
// object it mutates in place with separate counters for each cause.
test('reports validation failures and processing errors separately via the stats object', () => {
  const invalidTitle = { ...validRecord, id: 1, title: '' }
  const throwing = { ...validRecord, id: 2, get tagIds() { throw new Error('boom') } }
  const valid = { ...validRecord, id: 3 }

  const stats = {}
  const archived = archiveNotes([invalidTitle, throwing, valid], stats)

  assert.deepEqual(archived, [{ id: 3, title: 'Note A', primaryTag: 'WORK' }])
  assert.equal(stats.validationFailures, 1)
  assert.equal(stats.processingErrors, 1)
})

test('stats counters default to zero and stay zero when nothing is dropped', () => {
  const stats = {}
  archiveNotes([validRecord], stats)
  assert.equal(stats.validationFailures, 0)
  assert.equal(stats.processingErrors, 0)
})

// stats.foo = stats.foo ?? 0 only initializes a field the first time it's
// missing; it never resets an already-present field on a later call. This is
// documented, intentional behavior: passing the same `stats` object into
// multiple archiveNotes() calls (e.g. once per batch in a multi-batch
// pipeline) accumulates counters and the skipped/errors arrays across all of
// those calls, rather than resetting per call. A caller who wants isolated,
// per-call stats must pass a fresh `{}` (or omit the argument) on each call.
test('accumulates stats across multiple calls when the same stats object is reused', () => {
  const invalidTitle = { ...validRecord, id: 1, title: '' }
  const throwing = { ...validRecord, id: 2, get tagIds() { throw new Error('boom') } }
  const valid = { ...validRecord, id: 3 }

  const stats = {}
  archiveNotes([invalidTitle], stats)
  archiveNotes([throwing], stats)
  archiveNotes([valid], stats)

  assert.equal(stats.validationFailures, 1)
  assert.equal(stats.processingErrors, 1)
  assert.deepEqual(stats.skipped, [{ id: 1, reason: 'missing title' }])
  assert.deepEqual(stats.errors, [{ id: 2, message: 'boom' }])
})

// Contrast case: a caller who wants fresh, per-call stats (not cumulative
// across batches) gets exactly that by passing a new object for each call.
test('does not leak stats across calls when a fresh stats object is passed each time', () => {
  const invalidTitle = { ...validRecord, id: 1, title: '' }
  const valid = { ...validRecord, id: 2 }

  const firstStats = {}
  archiveNotes([invalidTitle], firstStats)
  assert.equal(firstStats.validationFailures, 1)

  const secondStats = {}
  archiveNotes([valid], secondStats)
  assert.equal(secondStats.validationFailures, 0)
  assert.equal(secondStats.processingErrors, 0)
  assert.deepEqual(secondStats.skipped, [])
  assert.deepEqual(secondStats.errors, [])
})

// stats.skipped and stats.errors expose the id (and reason/message) of every
// dropped record individually, not just an aggregate count, so a caller can
// tell which specific records were dropped and why — e.g. to distinguish a
// partial-failure run from a fully successful one by inspecting exactly
// which ids are missing from the archived output.
test('stats.skipped and stats.errors record per-record ids and reasons', () => {
  const invalidTitle = { ...validRecord, id: 1, title: '' }
  const throwing = { ...validRecord, id: 2, get tagIds() { throw new Error('boom') } }
  const valid = { ...validRecord, id: 3 }

  const stats = {}
  archiveNotes([invalidTitle, throwing, valid], stats)

  assert.deepEqual(stats.skipped, [{ id: 1, reason: 'missing title' }])
  assert.deepEqual(stats.errors, [{ id: 2, message: 'boom' }])
})

// A future bug unrelated to expected per-record failures (e.g. a typo
// introduced later in the processing branch) must still surface as a bound,
// inspectable error rather than being silently swallowed by a bare catch.
test('binds and records the real error for an unexpected exception', () => {
  const buggy = { ...validRecord, id: 5, get tagIds() { throw new TypeError('unexpected bug') } }
  const stats = {}
  archiveNotes([buggy], stats)
  assert.equal(stats.errors.length, 1)
  assert.equal(stats.errors[0].id, 5)
  assert.equal(stats.errors[0].message, 'unexpected bug')
})

// A malformed batch entry (null, undefined, or a non-object primitive) throws
// inside validateRecord() when it tries to read `record.title`. The catch
// block used to re-throw its own unhandled TypeError while trying to read
// `record.id` for diagnostics, which propagated out of archiveNotes() and
// halted the entire batch instead of isolating the one bad entry (AC-2).
test('skips a null record in the batch instead of crashing the whole run', () => {
  const stats = {}
  let archived
  assert.doesNotThrow(() => {
    archived = archiveNotes([validRecord, null, { ...validRecord, id: 3 }], stats)
  })
  assert.deepEqual(archived, [
    { id: 1, title: 'Note A', primaryTag: 'WORK' },
    { id: 3, title: 'Note A', primaryTag: 'WORK' },
  ])
  assert.equal(stats.processingErrors, 1)
  assert.equal(stats.errors[0].id, undefined)
})

test('skips an undefined record in the batch instead of crashing the whole run', () => {
  const stats = {}
  let archived
  assert.doesNotThrow(() => {
    archived = archiveNotes([validRecord, undefined], stats)
  })
  assert.deepEqual(archived, [{ id: 1, title: 'Note A', primaryTag: 'WORK' }])
  assert.equal(stats.processingErrors, 1)
})

// Non-object primitives (strings, numbers) don't throw when a property is
// read off them (they're auto-boxed), so they're rejected by
// validateRecord()'s "missing title" check rather than reaching the catch
// block — unlike null/undefined, which throw immediately. Both paths must
// leave the rest of the batch intact.
test('skips a non-object primitive record in the batch instead of crashing the whole run', () => {
  const stats = {}
  let archived
  assert.doesNotThrow(() => {
    archived = archiveNotes([validRecord, 'not-a-record', 42], stats)
  })
  assert.deepEqual(archived, [{ id: 1, title: 'Note A', primaryTag: 'WORK' }])
  assert.equal(stats.validationFailures, 2)
  assert.equal(stats.processingErrors, 0)
})

// F-0010: `records` itself (not just an individual record within it) may be
// null/undefined/non-iterable, e.g. an upstream fetch that returns nothing
// instead of an empty array. A bare `for...of records` throws "records is
// not iterable", which is a TypeError that propagates straight out of
// archiveNotes() uninterrupted -- unlike the per-record failures above,
// nothing inside the function ever gets a chance to isolate it. Treat a
// non-iterable top-level input as zero records so the job reports an empty
// archive instead of crashing the whole run.
test('returns an empty archive instead of throwing when records is null', () => {
  const stats = {}
  let archived
  assert.doesNotThrow(() => {
    archived = archiveNotes(null, stats)
  })
  assert.deepEqual(archived, [])
})

test('returns an empty archive instead of throwing when records is undefined', () => {
  const stats = {}
  let archived
  assert.doesNotThrow(() => {
    archived = archiveNotes(undefined, stats)
  })
  assert.deepEqual(archived, [])
})

test('returns an empty archive instead of throwing when records is a non-iterable value', () => {
  const stats = {}
  let archived
  assert.doesNotThrow(() => {
    archived = archiveNotes(42, stats)
  })
  assert.deepEqual(archived, [])
})

// F-0011: a batch where every record fails or throws must still complete and
// return an empty archived array, with stats.errors/stats.skipped capturing
// every dropped record individually rather than the run halting partway
// through or losing track of some of the failures.
test('returns an empty archive and records every failure when the whole batch fails', () => {
  const invalidTitle = { ...validRecord, id: 1, title: '' }
  const throwingA = { ...validRecord, id: 2, get tagIds() { throw new Error('boom-a') } }
  const throwingB = { ...validRecord, id: 3, get tagIds() { throw new Error('boom-b') } }
  const invalidTags = { ...validRecord, id: 4, tagIds: [42] }

  const stats = {}
  const archived = archiveNotes([invalidTitle, throwingA, throwingB, invalidTags], stats)

  assert.deepEqual(archived, [])
  assert.equal(stats.validationFailures, 2)
  assert.equal(stats.processingErrors, 2)
  assert.deepEqual(
    stats.skipped.map((s) => s.id),
    [1, 4]
  )
  assert.deepEqual(
    stats.errors.map((e) => e.id),
    [2, 3]
  )
  assert.deepEqual(
    stats.errors.map((e) => e.message),
    ['boom-a', 'boom-b']
  )
})
