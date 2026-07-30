import { test } from 'node:test'
import assert from 'node:assert/strict'
import { archiveNotes } from './notes_archive.js'

const validRecord = { id: 1, title: 'Note A', tagIds: ['work'], updatedAt: 1700000000000 }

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

// SYN-1013 is fixed: validateRecord()'s tag check only verifies tagIds is an
// array of strings and does not reject an empty array, so a record with
// `tagIds: []` still reaches the archiving loop, but the primary-tag lookup
// is null-safe (`record.tagIds[0]?.toUpperCase()`), so the record is
// archived with an undefined primaryTag instead of throwing.
test('SYN-1013: archives a record with an empty tagIds array instead of throwing', () => {
  const archived = archiveNotes([{ ...validRecord, tagIds: [] }])
  assert.deepEqual(archived, [{ id: 1, title: 'Note A', primaryTag: undefined }])
})

test('keeps both valid records in order and drops the invalid one from a batch', () => {
  const archived = archiveNotes([
    validRecord,
    { ...validRecord, id: 2, tagIds: [42] },
    { ...validRecord, id: 3 },
  ])
  assert.deepEqual(archived, [
    { id: 1, title: 'Note A', primaryTag: 'WORK' },
    { id: 3, title: 'Note A', primaryTag: 'WORK' },
  ])
})
