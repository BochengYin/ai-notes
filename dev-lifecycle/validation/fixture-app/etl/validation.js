// Shared record validation for the ETL jobs (SYN-1003). notes_export.js,
// tags_export.js, and notes_archive.js each reimplemented their own copy of
// this exact check sequence; this module is the single place that logic is
// expected to live going forward, so any future job reuses validateRecord
// instead of reimplementing it in parallel.
//
// Pure function: no module-level state, no lazy init, no import-time side
// effects (deliberately, unlike notes/model.js's store + resetStore()
// pattern) so callers never need a reset hook between uses.
//
// Scope notes on what each check actually verifies (faithfully reproduced
// from all three pre-existing job implementations, not new gaps introduced
// by this consolidation):
// - "invalid tag references": this is a *type* check only (tagIds must be
//   an array of strings). It does NOT check that referenced tag ids exist
//   against any tag registry/model, so `tagIds: []` (no tags at all) passes
//   this check. Callers should not read "valid tag references" as an
//   existence/reference check.
// - "timestamp out of bounds": only enforces a lower bound
//   (`updatedAt <= 0` is rejected). There is no upper bound and no
//   finiteness check, so `NaN` and `Infinity` both pass (`NaN <= 0` is
//   `false`, and `Infinity <= 0` is `false`).
export function validateRecord(record) {
  if (!record.title) return { ok: false, reason: 'missing title' }
  if (!Array.isArray(record.tagIds) || record.tagIds.some((t) => typeof t !== 'string')) {
    return { ok: false, reason: 'invalid tag references' }
  }
  if (typeof record.updatedAt !== 'number' || record.updatedAt <= 0) {
    return { ok: false, reason: 'timestamp out of bounds' }
  }
  return { ok: true }
}
