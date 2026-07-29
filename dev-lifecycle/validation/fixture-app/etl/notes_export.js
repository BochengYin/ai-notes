// notes_export ETL job (one of three targeted by SYN-1003's refactor and by
// SYN-1009's dedup bug). Validation now delegates to the shared validation.js
// module instead of reimplementing its own copy of the same checks.

import { validateRecord } from './validation.js'

export function exportNotes(records) {
  // BUG (SYN-1009): does not dedupe by note id. If the same note appears
  // twice in one run's input snapshot (e.g. because it was edited during
  // the export window and re-read), both copies pass straight through as
  // duplicate rows for the same note ID.
  const rows = []
  for (const record of records) {
    const result = validateRecord(record)
    if (result.ok) rows.push({ id: record.id, title: record.title, tagIds: record.tagIds })
  }
  return rows
}

export { validateRecord as _validate }
