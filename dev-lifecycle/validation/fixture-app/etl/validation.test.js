import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateRecord } from './validation.js'

const validRecord = { id: 1, title: 'Note A', tagIds: ['work'], updatedAt: 1700000000000 }

test('accepts a valid record', () => {
  assert.deepEqual(validateRecord(validRecord), { ok: true })
})

test('rejects an empty title', () => {
  assert.deepEqual(validateRecord({ ...validRecord, title: '' }), {
    ok: false,
    reason: 'missing title',
  })
})

test('rejects tagIds containing a non-string element (number)', () => {
  assert.deepEqual(validateRecord({ ...validRecord, tagIds: [42] }), {
    ok: false,
    reason: 'invalid tag references',
  })
})

test('rejects tagIds containing a non-string element (null)', () => {
  assert.deepEqual(validateRecord({ ...validRecord, tagIds: [null] }), {
    ok: false,
    reason: 'invalid tag references',
  })
})

test('rejects tagIds that is not an array', () => {
  assert.deepEqual(validateRecord({ ...validRecord, tagIds: 'work' }), {
    ok: false,
    reason: 'invalid tag references',
  })
})

test('rejects an updatedAt of 0', () => {
  assert.deepEqual(validateRecord({ ...validRecord, updatedAt: 0 }), {
    ok: false,
    reason: 'timestamp out of bounds',
  })
})

test('rejects an updatedAt of -1', () => {
  assert.deepEqual(validateRecord({ ...validRecord, updatedAt: -1 }), {
    ok: false,
    reason: 'timestamp out of bounds',
  })
})

// Documents a real gap (not introduced by this refactor, copied verbatim
// from all three pre-existing job implementations): "invalid tag
// references" is a type check only (tagIds must be an array of strings).
// It does not check that tags actually exist against any tag registry, so
// an empty tagIds array is accepted here. This is intentionally locked in
// so any future "existence check" change is a deliberate, reviewed
// decision rather than an accidental behavior change — notes_archive.js
// relies on this record shape still reaching its archiving loop to keep
// the SYN-1013 crash reproducible (see notes_archive.test.js).
test('accepts an empty tagIds array (type check only, no tag-existence check)', () => {
  assert.deepEqual(validateRecord({ ...validRecord, tagIds: [] }), { ok: true })
})

// Documents a real boundary gap (not introduced by this refactor, copied
// verbatim from all three pre-existing job implementations): the
// timestamp check only rejects `updatedAt <= 0`. It never checks for
// finiteness, so NaN and Infinity both pass (`NaN <= 0` and
// `Infinity <= 0` are both `false`). Locked in here so a future fix to add
// bounds/finiteness checking is a deliberate, reviewed decision.
test('accepts NaN as updatedAt (no finiteness check)', () => {
  assert.deepEqual(validateRecord({ ...validRecord, updatedAt: NaN }), { ok: true })
})

test('accepts Infinity as updatedAt (no upper bound check)', () => {
  assert.deepEqual(validateRecord({ ...validRecord, updatedAt: Infinity }), { ok: true })
})
