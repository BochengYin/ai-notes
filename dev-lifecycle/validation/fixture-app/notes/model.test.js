import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { resetStore, createNote, listNotes, getNote } from './model.js'

beforeEach(() => {
  resetStore()
})

test('createNote requires a title', () => {
  assert.throws(() => createNote({ title: '' }))
})

test('createNote stores tags and formatting independently per note', () => {
  const tags = ['work']
  const note = createNote({ title: 'A', tags, formatting: { bold: true } })
  tags.push('mutated-after-create')
  assert.deepEqual(note.tags, ['work'])
})

test('listNotes returns notes in creation order', () => {
  createNote({ title: 'First' })
  createNote({ title: 'Second' })
  createNote({ title: 'Third' })
  assert.deepEqual(
    listNotes().map((n) => n.title),
    ['First', 'Second', 'Third']
  )
})

test('getNote finds by id, returns null when missing', () => {
  const note = createNote({ title: 'Findable' })
  assert.equal(getNote(note.id).title, 'Findable')
  assert.equal(getNote(999999), null)
})
