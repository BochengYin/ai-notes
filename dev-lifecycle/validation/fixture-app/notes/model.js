// Minimal in-memory note store for the Northwind Notes fixture app.
// createNote is the single creation path every other note-producing
// feature (e.g. SYN-1014's duplicate action) is expected to reuse rather
// than reimplementing note construction in parallel.

let notes = []
let nextId = 1

export function resetStore() {
  notes = []
  nextId = 1
}

export function createNote({ title, content = '', tags = [], formatting = {} }) {
  if (!title) throw new Error('title is required')
  const note = {
    id: nextId++,
    title,
    content,
    tags: [...tags],
    formatting: { ...formatting },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  notes.push(note)
  return note
}

export function listNotes() {
  return notes.slice()
}

export function getNote(id) {
  return notes.find((n) => n.id === id) || null
}
