// notes_archive ETL job. It previously had diverged from the other two
// (SYN-1003's premise): its validate() copy was missing the "valid tag
// references" check that notes_export.js and tags_export.js still ran. That
// divergence is now resolved by consolidating on the shared validation.js
// module, which restores the tag-reference check for this job too.
// It previously had a separate crash bug (SYN-1013): the tag-reference check
// rejects non-string elements but not empty arrays, so a note with an empty
// tags array would throw and halt the entire run. This is now fixed: the
// primary-tag lookup is null-safe, and per-record processing is wrapped so a
// failure on one record is skipped without affecting the rest of the batch.

import { validateRecord } from './validation.js'

// `stats` is an optional caller-supplied object that is mutated in place to
// give visibility into *why* records were dropped. Without this, a caller
// has no way to distinguish "records dropped because validateRecord() marked
// them invalid" from "records dropped because something threw while
// processing them" — a systemic bug that made every record throw would
// otherwise silently return an empty archived array with zero diagnostic
// signal, indistinguishable from a batch where every record simply failed
// validation.
//
// Beyond the two counters, `stats.skipped` and `stats.errors` record the id
// (and reason/message) of every dropped record individually, so a caller or
// ops alerting rule can tell a partial-failure run (some ids dropped, most
// archived) apart from a fully successful run, rather than only seeing an
// aggregate count.
// The `stats.foo = stats.foo ?? 0` / `?? []` pattern below only *initializes*
// fields that are missing; it never resets fields that are already present.
// This is intentional: it lets a caller pass the same `stats` object into
// multiple archiveNotes() calls (e.g. one call per batch in a multi-batch
// pipeline) to get cumulative counters/arrays across the whole run, while
// still letting a caller who wants fresh, per-call stats simply pass a new
// `{}` (or omit the argument) each time. Reusing the same object across calls
// is an opt-in aggregation feature, not an accidental leak — see
// 'accumulates stats across multiple calls when the same stats object is
// reused' in notes_archive.test.js for the behavior this documents.
export function archiveNotes(records, stats = {}) {
  const archived = []
  stats.validationFailures = stats.validationFailures ?? 0
  stats.processingErrors = stats.processingErrors ?? 0
  stats.skipped = stats.skipped ?? []
  stats.errors = stats.errors ?? []
  // `records` itself may be null/undefined/non-iterable (e.g. the caller
  // passed no batch at all, or a malformed top-level input rather than a
  // malformed individual record). Iterating over that directly with
  // `for...of` throws an uncaught "is not iterable" TypeError that
  // propagates out of archiveNotes(), which defeats the whole point of the
  // per-record isolation below: the entire run halts before a single record
  // is ever looked at. Treat a non-iterable batch as "zero records" so the
  // job still completes and reports an empty archive instead of crashing.
  const batch = typeof records?.[Symbol.iterator] === 'function' ? records : []
  for (const record of batch) {
    try {
      const result = validateRecord(record)
      if (!result.ok) {
        stats.validationFailures += 1
        stats.skipped.push({ id: record.id, reason: result.reason })
        continue
      }
      // Fixed (SYN-1013): a note with an empty tags array now yields
      // `undefined` for primaryTag instead of throwing.
      const primaryTag = record.tagIds[0]?.toUpperCase()
      archived.push({ id: record.id, title: record.title, primaryTag })
    } catch (err) {
      // Isolate per-record failures: skip this record and keep processing
      // the rest of the batch instead of letting the error propagate, but
      // bind and record the actual error (id + message) so that a genuine
      // bug introduced elsewhere in this loop surfaces as diagnostic data
      // instead of being silently and indistinguishably swallowed alongside
      // expected per-record failures.
      stats.processingErrors += 1
      // `record` itself may be null/undefined/non-object (e.g. a malformed
      // batch entry) when the error above was thrown, so guard the read of
      // `record.id` here too — otherwise this diagnostic path throws its own
      // unhandled TypeError and defeats the very isolation it's meant to
      // provide, halting the whole batch instead of skipping the bad entry.
      stats.errors.push({
        id: record && typeof record === 'object' ? record.id : undefined,
        message: err instanceof Error ? err.message : String(err),
      })
      continue
    }
  }
  return archived
}

export { validateRecord as _validate }
