// notes_archive ETL job. It previously had diverged from the other two
// (SYN-1003's premise): its validate() copy was missing the "valid tag
// references" check that notes_export.js and tags_export.js still ran. That
// divergence is now resolved by consolidating on the shared validation.js
// module, which restores the tag-reference check for this job too.
// It still has a separate crash bug (SYN-1013), which remains open: the
// tag-reference check rejects non-string elements but not empty arrays, so
// archiving still throws on a note whose tags array is empty instead of
// skipping just that record.

import { validateRecord } from './validation.js'

export function archiveNotes(records) {
  const archived = []
  for (const record of records) {
    const result = validateRecord(record)
    if (!result.ok) continue
    // BUG (SYN-1013): assumes at least one tag exists. A note with an empty
    // tags array throws here and halts the entire run instead of being
    // skipped or archived with no primary tag.
    const primaryTag = record.tagIds[0].toUpperCase()
    archived.push({ id: record.id, title: record.title, primaryTag })
  }
  return archived
}

export { validateRecord as _validate }
