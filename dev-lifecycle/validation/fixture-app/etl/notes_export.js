// notes_export ETL job (one of three targeted by SYN-1003's refactor and by
// SYN-1009's dedup bug). Validation now delegates to the shared validation.js
// module instead of reimplementing its own copy of the same checks.

import { validateRecord } from './validation.js'

export function exportNotes(records, { includeDedupKey = false } = {}) {
  // FIXED (SYN-1009): dedupes by note id. If the same note appears twice in
  // one run's input snapshot (e.g. because it was edited during the export
  // window and re-read), only the first valid copy is emitted; later copies
  // sharing the same id are skipped. `seen` is function-local (not
  // module-level) so repeated calls with the same input stay deterministic
  // and there is no reset hook to remember, matching the pure/stateless
  // convention of validation.js and the sibling jobs.
  //
  // Dedup key is record.id alone, not (id, updatedAt): the reported failure
  // mode is a note edited during the export window and re-read, so the two
  // copies carry different updatedAt values and a composite key would fail
  // to suppress them.
  //
  // First-copy-wins is the smaller edit. Open question for Ops: whether
  // last-wins (freshest updatedAt) is actually the desired behavior instead.
  //
  // AC-2 vs AC-3: the default emitted schema is unchanged ({id, title,
  // tagIds}), preserving compatibility for the nightly job and the three
  // external partner consumers. Opting in via `includeDedupKey` adds a
  // `dedup_key` field, deliberately `String(record.id)` -- the same key the
  // Set above uses to suppress duplicates -- so the field documents the
  // in-run suppression rather than describing a different notion of
  // identity. It is intentionally not derived from updatedAt or a run id,
  // which would disagree with the suppression above and reintroduce
  // duplicates for notes edited during the export window.
  //
  // Reading this patch implements, since AC-2 ("schema must not change") and
  // AC-3 ("add a dedup_key field") directly contradict each other: the
  // default call path is read as the frozen-schema reading of AC-2 (rows
  // stay {id, title, tagIds}); the dedup_key field required by AC-3 is read
  // as opt-in only, gated behind `includeDedupKey`, so no caller is forced
  // onto the new shape. This resolves the contradiction by picking "AC-2
  // wins by default, AC-3 is available on request" rather than picking one
  // AC and discarding the other outright -- but it is still a reading, not
  // a ruling from Ops, so two questions remain open and must be closed by
  // Ops before this is load-bearing for the nightly job:
  //   1. Which AC actually governs the nightly feed's default -- does the
  //      nightly job stay on the frozen (AC-2) schema forever, or is it
  //      expected to move to `includeDedupKey: true` (AC-3) on some
  //      timeline? Nothing here decides that.
  //   2. First-wins vs last-wins on duplicate suppression (see above) --
  //      this patch ships first-wins as the smaller edit, not because it
  //      was confirmed as the desired semantics.
  //
  // Idempotency caveat: `seen` is a Set scoped to a single `exportNotes`
  // call, so it only suppresses duplicates that appear together within one
  // run's input snapshot. It does NOT make the job idempotent across
  // retries or re-runs -- calling `exportNotes` again for a retried or
  // re-run nightly job starts with an empty `seen` and has no memory of
  // what a previous invocation already emitted. Making the job idempotent
  // across runs would require run-level state (e.g. an export-run id and a
  // persisted record of previously emitted ids/dedup_keys), and this
  // fixture has no persistence layer to hold that state -- it is pure,
  // stateless, in-memory array-in/array-out, by design (see module
  // conventions above).
  // FIXED (F-0018): validateRecord() does not check record.id at all (it
  // only checks title/tagIds/updatedAt), so a record with a missing, null,
  // or NaN id previously passed validation and fell through to the dedup
  // Set above using that non-id as its key. Since `undefined`, `null`, and
  // `NaN` are each a single shared value under SameValueZero (the equality
  // Set uses), every record lacking a real id collapsed onto the *same*
  // key: two/three distinct notes with no id all got treated as "the same
  // duplicate id" and only the first survived, silently dropping the rest
  // with no error, log, or stats channel to notice it. This is a narrower,
  // local fix (kept inside exportNotes rather than added to the shared
  // validateRecord in validation.js) because validateRecord is imported by
  // tags_export.js and notes_archive.js too, and those sibling jobs'
  // identical exposure is explicitly out of scope for this ticket -- adding
  // an id check to the shared module would silently change their behavior
  // as a side effect of this fix.
  //
  // A record whose id is not a finite number is treated the same as any
  // other structurally invalid record (e.g. missing title): skipped, not
  // emitted. There's no way to recover distinct identity for such records,
  // so silently emitting them under a garbage id would just move the
  // corruption downstream instead of removing it.
  const rows = []
  const seen = new Set()
  for (const record of records) {
    const result = validateRecord(record)
    if (!result.ok) continue
    if (typeof record.id !== 'number' || Number.isNaN(record.id)) continue
    if (seen.has(record.id)) continue
    seen.add(record.id)
    const row = { id: record.id, title: record.title, tagIds: record.tagIds }
    if (includeDedupKey) row.dedup_key = String(record.id)
    rows.push(row)
  }
  return rows
}

export { validateRecord as _validate }
