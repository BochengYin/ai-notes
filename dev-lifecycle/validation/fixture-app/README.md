# Northwind Notes fixture app

Minimal, real Node.js code standing in for the fictional "Northwind Notes"
product `../synthetic-data/tickets.json` describes. It exists so
`code-implementer` has actual files to read, modify, and test against for
the subset of tickets that assume concrete pre-existing behavior — not so
every one of the 16 tickets becomes buildable.

## Ticket → file mapping

| Ticket | File(s) | What's already there | What the ticket asks for |
| --- | --- | --- | --- |
| SYN-1001 | `scheduler/date-picker.js` | `DatePicker` with a grid cache keyed by month only | Fix the stale-year cache bug without changing the public API |
| SYN-1002 | `api/server.js` | `adminConfig` table, `InMemoryRedisClient`, `handleRequest` implementing per-key fixed-window rate limiting backed by `redis` and configurable via `adminConfig` (accepted trade-off: up to ~2x burst at window boundaries) | (implemented) |
| SYN-1003 | `etl/notes_export.js`, `etl/notes_archive.js`, `etl/tags_export.js` | Three independent `validate()` copies, `notes_archive`'s missing the tag-reference check | Extract one shared validation module all three jobs import |
| SYN-1009 | `etl/notes_export.js` | `exportNotes` dedupes by note id (first-copy-wins) within a single call; default schema stays `{id, title, tagIds}` per AC-2, with `dedup_key` available opt-in via `includeDedupKey` per AC-3 | (implemented — this ticket's ACs deliberately conflict, see `../synthetic-data/tickets.json`; two open questions for Ops remain, documented inline as SYN-1009 in `notes_export.js`: which AC governs the nightly feed's default, and first-wins vs last-wins on duplicate suppression; the per-call dedup is also not idempotent across retries/re-runs) |
| SYN-1013 | `etl/notes_archive.js` | `archiveNotes` crashes on `tagIds: []` | Skip the bad record instead of halting the whole run |
| SYN-1014 | `notes/model.js` | `createNote`/`listNotes`, append-only, no insert-at-position | Add a duplicate action that reuses `createNote` and inserts right after the source note |

## Deliberately out of scope

Tickets describing billing, checkout, auth-token refresh, a notifications
center, offline sync, or a Postgres migration (SYN-1004/1005/1006/1010/1011/
1012/1015/1016) have no fixture code here. Those tickets exist to stress the
workflow's handling of vagueness, conflicting requirements, and risk
assessment — not `code-implementer`'s ability to produce a working diff — so
grounding them in real code isn't the point. If you're adapting this workflow
to your own repository, extend this fixture (or point the workflow at your
real codebase directly) to cover whichever of those domains you actually
have.

## Running the tests

```
find dev-lifecycle/validation/fixture-app -name "*.test.js" | xargs node --test
```
