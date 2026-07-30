import { test } from 'node:test'
import assert from 'node:assert/strict'
import { exportTags } from './tags_export.js'

const validRecord = { id: 1, title: 'Note A', tagIds: ['work', 'urgent'], updatedAt: 1700000000000 }

test('exports tag references for a valid record', () => {
  const rows = exportTags([validRecord])
  assert.deepEqual(rows, [{ id: 1, tagIds: ['work', 'urgent'] }])
})

test('drops a record with no title', () => {
  const rows = exportTags([{ ...validRecord, title: '' }])
  assert.equal(rows.length, 0)
})

test('drops a record with invalid tag references', () => {
  const rows = exportTags([{ ...validRecord, tagIds: [null] }])
  assert.equal(rows.length, 0)
})

test('drops a record with an out-of-bounds timestamp', () => {
  const rows = exportTags([{ ...validRecord, updatedAt: 0 }])
  assert.equal(rows.length, 0)
})

test('keeps both valid records in order and drops the invalid one from a batch', () => {
  const rows = exportTags([
    validRecord,
    { ...validRecord, id: 2, tagIds: [null] },
    { ...validRecord, id: 3 },
  ])
  assert.deepEqual(rows, [
    { id: 1, tagIds: ['work', 'urgent'] },
    { id: 3, tagIds: ['work', 'urgent'] },
  ])
})
