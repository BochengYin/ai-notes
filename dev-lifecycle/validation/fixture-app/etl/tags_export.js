// tags_export ETL job. Validation now delegates to the shared validation.js
// module instead of reimplementing its own copy of the same checks that
// notes_export.js and notes_archive.js each independently reimplement — the
// duplication SYN-1003 asks to extract into one shared module.

import { validateRecord } from './validation.js'

export function exportTags(records) {
  const rows = []
  for (const record of records) {
    const result = validateRecord(record)
    if (result.ok) rows.push({ id: record.id, tagIds: record.tagIds })
  }
  return rows
}

export { validateRecord as _validate }
