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

test('keeps both valid records in order and drops the invalid one from a batch', () => {
  const rows = exportNotes([
    validRecord,
    { ...validRecord, id: 2, tagIds: [42] },
    { ...validRecord, id: 3 },
  ])
  assert.deepEqual(rows, [
    { id: 1, title: 'Note A', tagIds: ['work'] },
    { id: 3, title: 'Note A', tagIds: ['work'] },
  ])
})
