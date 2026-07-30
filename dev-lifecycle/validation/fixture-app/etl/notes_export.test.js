import { test } from 'node:test'
import assert from 'node:assert/strict'
import { exportNotes } from './notes_export.js'

const validRecord = { id: 1, title: 'Note A', tagIds: ['work'], updatedAt: 1700000000000 }

test('exports a valid record', () => {
  const rows = exportNotes([validRecord])
  assert.deepEqual(rows, [{ id: 1, title: 'Note A', tagIds: ['work'] }])
})

test('drops a record with no title', () => {
  const rows = exportNotes([{ ...validRecord, title: '' }])
  assert.equal(rows.length, 0)
})

test('drops a record with invalid tag references', () => {
  const rows = exportNotes([{ ...validRecord, tagIds: [42] }])
  assert.equal(rows.length, 0)
})

test('drops a record with an out-of-bounds timestamp', () => {
  const rows = exportNotes([{ ...validRecord, updatedAt: -1 }])
  assert.equal(rows.length, 0)
})

test('dedupes duplicate ids, keeping the first copy', () => {
  const rows = exportNotes([
    validRecord,
    { ...validRecord, title: 'Note A (edited)', updatedAt: 1700000005000 },
  ])
  assert.deepEqual(rows, [{ id: 1, title: 'Note A', tagIds: ['work'] }])
})

test('is deterministic across repeated calls with the same input', () => {
  const input = [
    validRecord,
    { ...validRecord, title: 'Note A (edited)', updatedAt: 1700000005000 },
  ]
  const first = exportNotes(input)
  const second = exportNotes(input)
  assert.deepEqual(first, second)
})

test('emits both records when ids differ', () => {
  const rows = exportNotes([validRecord, { ...validRecord, id: 2, title: 'Note B' }])
  assert.deepEqual(rows, [
    { id: 1, title: 'Note A', tagIds: ['work'] },
    { id: 2, title: 'Note B', tagIds: ['work'] },
  ])
})

test('does not let an invalid first copy consume the id slot', () => {
  const rows = exportNotes([
    { ...validRecord, title: '' },
    { ...validRecord, title: 'Note A (edited)', updatedAt: 1700000005000 },
  ])
  assert.deepEqual(rows, [{ id: 1, title: 'Note A (edited)', tagIds: ['work'] }])
})

test('default schema is unchanged: no dedup_key key present', () => {
  const rows = exportNotes([validRecord])
  assert.deepEqual(rows, [{ id: 1, title: 'Note A', tagIds: ['work'] }])
})

test('opt-in dedup_key is added as String(record.id), row otherwise identical', () => {
  const rows = exportNotes([validRecord], { includeDedupKey: true })
  assert.deepEqual(rows, [{ id: 1, title: 'Note A', tagIds: ['work'], dedup_key: '1' }])
})

test('duplicate suppression is identical with includeDedupKey: true', () => {
  const rows = exportNotes(
    [validRecord, { ...validRecord, title: 'Note A (edited)', updatedAt: 1700000005000 }],
    { includeDedupKey: true }
  )
  assert.deepEqual(rows, [{ id: 1, title: 'Note A', tagIds: ['work'], dedup_key: '1' }])
})

test('duplicate suppression is identical with includeDedupKey: false (default)', () => {
  const rows = exportNotes([
    validRecord,
    { ...validRecord, title: 'Note A (edited)', updatedAt: 1700000005000 },
  ])
  assert.deepEqual(rows, [{ id: 1, title: 'Note A', tagIds: ['work'] }])
})

test('F-0018: records with no id are dropped, not silently collapsed to one row', () => {
  const rows = exportNotes([
    { title: 'Alpha', tagIds: ['work'], updatedAt: 1700000000000 },
    { title: 'Beta', tagIds: ['work'], updatedAt: 1700000000000 },
    { title: 'Gamma', tagIds: ['work'], updatedAt: 1700000000000 },
  ])
  assert.equal(rows.length, 0)
})

test('F-0018: two records with a null id are both dropped, not merged into one row', () => {
  const rows = exportNotes([
    { ...validRecord, id: null, title: 'Alpha' },
    { ...validRecord, id: null, title: 'Beta' },
  ])
  assert.equal(rows.length, 0)
})

test('F-0018: two records with a NaN id are both dropped, not merged into one row', () => {
  const rows = exportNotes([
    { ...validRecord, id: NaN, title: 'Alpha' },
    { ...validRecord, id: NaN, title: 'Beta' },
  ])
  assert.equal(rows.length, 0)
})

test('F-0018: a valid-id record is still emitted alongside dropped no-id records', () => {
  const rows = exportNotes([
    { title: 'Alpha', tagIds: ['work'], updatedAt: 1700000000000 },
    validRecord,
  ])
  assert.deepEqual(rows, [{ id: 1, title: 'Note A', tagIds: ['work'] }])
})

test('F-0012/F-0018: includeDedupKey never assigns a shared dedup_key to distinct no-id records', () => {
  const rows = exportNotes(
    [
      { title: 'Alpha', tagIds: ['work'], updatedAt: 1700000000000 },
      { title: 'Beta', tagIds: ['work'], updatedAt: 1700000000000 },
      validRecord,
    ],
    { includeDedupKey: true }
  )
  assert.deepEqual(rows, [{ id: 1, title: 'Note A', tagIds: ['work'], dedup_key: '1' }])
})
