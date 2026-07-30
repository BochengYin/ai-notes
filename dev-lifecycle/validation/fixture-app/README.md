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
| SYN-1002 | `api/server.js` | `adminConfig` table, `InMemoryRedisClient`, `NetworkedRedisClient`, `handleRequest` implementing per-key fixed-window rate limiting backed by `redis` and configurable via `adminConfig`, with a disk-backed store and a multi-instance guard (`NORTHWIND_MULTI_INSTANCE` requires `REDIS_URL`) (accepted trade-offs: up to ~2x burst at window boundaries, and lost increments under concurrent disk-backed writes to one `RATE_LIMIT_STORE_PATH`) | (implemented; see AC-to-test mapping below) |
| SYN-1003 | `etl/notes_export.js`, `etl/notes_archive.js`, `etl/tags_export.js` | Three independent `validate()` copies, `notes_archive`'s missing the tag-reference check | Extract one shared validation module all three jobs import |
| SYN-1009 | `etl/notes_export.js` | `exportNotes` with no id-based dedup | Fix the duplicate-row bug without a schema change (this ticket's ACs deliberately conflict — see `../synthetic-data/tickets.json`) |
| SYN-1013 | `etl/notes_archive.js` | `archiveNotes` crashes on `tagIds: []` | Skip the bad record instead of halting the whole run |
| SYN-1014 | `notes/model.js` | `createNote`/`listNotes`, append-only, no insert-at-position | Add a duplicate action that reuses `createNote` and inserts right after the source note |

## SYN-1002 acceptance-criteria → test mapping

`api/server.test.js` line numbers below are current as of this writing and
will drift as the file grows; use them as a starting point for `grep`, not a
permanent index.

| AC | Criterion | Pinning test(s) |
| --- | --- | --- |
| AC-1 | Each API key is limited to 120 requests per minute by default | `the 120th request within a window succeeds` and `the 121st request within a window is blocked` (~line 162, 182) |
| AC-2 | Requests over the limit receive HTTP 429 with a Retry-After header | `a 429 carries Retry-After and the preceding 200s on the same key do not` (~line 538) |
| AC-3 | Limit is configurable per API key via the existing admin config table | `a per-key override of 60 blocks the 61st request while the default key still allows 120` (~line 349) and `a per-key override written into adminConfig takes effect on the next request with no module reload` (~line 584) |
| AC-4 | Rate limit state survives an app server restart | `rate limit counter survives a real app server restart (two separate node processes, disk-backed client)` (~line 1001, via `runRestartHarness`), plus the multi-instance constraint (no in-memory-only counters) pinned by `two NetworkedRedisClient instances sharing one backing store share a counter across concurrent instances` (~line 1900) and the guard tests `module-level redis singleton throws end-to-end when NORTHWIND_MULTI_INSTANCE=1 is set without REDIS_URL` (~line 2208) / `module-level redis singleton import is unaffected when NORTHWIND_MULTI_INSTANCE is unset` (~line 2223) |

Two accepted limitations are pinned by tests but are not bugs — do not
mistake either for a regression:

- **Fixed-window boundary burst (F-0012):** a key can be admitted up to
  ~2x its configured limit in a short burst straddling a window boundary.
  Pinned by `a burst straddling a fixed-window boundary can admit up to ~2x
  the configured limit (documented, accepted trade-off)` (~line 1593).
- **Lost increments under concurrent disk-backed writes:** two processes
  writing the same key concurrently through one `RATE_LIMIT_STORE_PATH`
  file (no file locking) can lose an increment. Pinned by `two processes
  writing the same key concurrently through one RATE_LIMIT_STORE_PATH can
  lose an increment (documented disk-backed limitation)` (~line 1174).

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
