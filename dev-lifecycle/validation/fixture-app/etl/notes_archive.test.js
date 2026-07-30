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

// Locks in the SYN-1013 crash as an explicit, expected invariant of this
// refactor (out of scope to fix here). validateRecord()'s tag check only
// verifies tagIds is an array of strings; it does not reject an empty
// array, so a record with `tagIds: []` still reaches the archiving loop
// and throws at `record.tagIds[0].toUpperCase()`. This test exists so that
// a future change to the shared validator (e.g. one that "helpfully"
// starts rejecting empty tagIds arrays as part of a tag-reference-existence
// check) cannot silently alter this job's crash behavior without a test
// failing here first.
test('SYN-1013: still throws on a record with an empty tagIds array (must remain reproducible)', () => {
  assert.throws(() => archiveNotes([{ ...validRecord, tagIds: [] }]), TypeError)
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
