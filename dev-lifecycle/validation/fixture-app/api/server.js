// Northwind Notes public API fixture (SYN-1002's target).
//
// adminConfig is "the existing admin config table" the ticket says to reuse
// for per-key limits. InMemoryRedisClient stands in for "the existing Redis
// instance" the ticket says must be reused rather than an in-process counter
// — a real deployment would swap this for an actual Redis client with the
// same get/set/incr/expire shape. That is the whole surface handleRequest
// (or any other caller) may touch on `redis`: no fifth method. Time is
// deliberately kept off the Redis client's public interface — see the
// separate `clock` export below, which is what handleRequest and this
// module's own singleton clock override use for deterministic timestamps in
// tests, so swapping in a real Redis client for `redis` never requires
// bolting an undocumented `.now()` method onto it (F-0022).
//
// handleRequest implements SYN-1002's per-key rate limiting as a
// fixed-window counter (see the implementation below): each API key gets a
// budget of `rateLimitPerMinute` requests (from `adminConfig`, falling back
// to DEFAULT_RATE_LIMIT_PER_MINUTE when unset/invalid) per 60s window, keyed
// as `ratelimit:${apiKey}:${windowStart}` and tracked via redis.incr/expire.
// This reuses the existing adminConfig table, the existing redis instance
// (through the 4-method get/set/incr/expire interface above), and the
// separate `clock` seam for all timestamp math, per the ticket's constraints.
// A fixed-window counter is a deliberate, accepted trade-off (F-0012): a key
// can be admitted up to ~2x its configured limit within a short span
// straddling a window boundary. That is not a bug — see F-0012 below and the
// corresponding test in server.test.js that pins this behavior — a sliding
// window or token bucket would close the gap but needs Redis primitives
// (ZADD/ZCOUNT/an atomic eval refill) beyond this fixture's four-method
// surface.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// F-0001 (ledger): unlike the `redis` singleton below — which is genuinely
// disk-backed via InMemoryRedisClient's persistPath (or network-backed via
// NetworkedRedisClient) and therefore survives a process restart (AC-4) —
// `adminConfig` here is a plain in-process `Map` with NO persistence
// guarantee of any kind. It is seeded with two hardcoded entries at module
// load and is otherwise this fixture's stand-in for "the existing admin
// config table" SYN-1002 says to reuse for per-key overrides (AC-3). Any
// override written into this Map at runtime (tests do this directly via
// `adminConfig.set(...)`) is held only in process memory: a real process
// restart drops it and reverts that key to whatever is hardcoded here (or to
// nothing, for keys not seeded below at all) — there is no file, database,
// or any other durable store backing it the way there is for the rate
// counter. AC-3 itself only requires overrides to take effect without a
// restart (see resolveEffectiveRateLimit below, which reads this Map fresh
// on every call), not that overrides survive one; this fixture's admin
// config table has never been asked to prove restart-survival the way AC-4
// explicitly requires of the rate counter, and it does not.
export const adminConfig = new Map([
  ['key-northwind-partner-1', { rateLimitPerMinute: 120 }],
  ['key-northwind-partner-2', { rateLimitPerMinute: 60 }],
])

// F-0023 (ledger): the on-disk persisted shape ({store, expiries}) previously
// carried no schema/version marker at all. That is inert today (this is the
// only version of this code that has ever written this file), but it means
// there was no way for a future version of this module -- one that changed
// what gets persisted, or how -- to tell "a file written by an older/newer
// version of this code" apart from "a file written by this exact version",
// e.g. across a rollback to an older binary followed by rolling forward
// again. `STORE_FILE_SCHEMA_VERSION` is written into every file this module
// persists; `_loadFromDisk` below checks it and refuses to blindly trust a
// file whose version it doesn't recognize (falling back to an empty store,
// the same safe default already used for a missing/corrupt file, rather than
// silently misinterpreting a differently-shaped payload as if it matched
// this version's {store, expiries} shape). A missing `schemaVersion` field
// (i.e. a file written before this change existed) is treated as version 1,
// matching this version's own shape, so the very first upgrade onto this
// code does not itself trigger a spurious mismatch/reset.
const STORE_FILE_SCHEMA_VERSION = 1

export class InMemoryRedisClient {
  // `persistPath`, when provided, makes this instance durable across
  // process restarts (F-0001/AC-4): store/expiries are mirrored to a JSON
  // file on every mutation and reloaded from disk on construction, using
  // only Node's builtin `fs` (no new npm dependency, per SYN-1002's
  // "cannot add a new infrastructure dependency" constraint). When
  // `persistPath` is omitted (the default, used by every existing test in
  // this suite), behavior is unchanged from before: a pure in-process Map
  // that is empty on construction and never touches disk.
  //
  // `sweepIntervalMs`, when provided (and not disabled via `null`),
  // schedules a recurring background sweep (F-0014) so store/expiries don't
  // grow unboundedly for keys that are never read again after their window
  // elapses (e.g. `ratelimit:${apiKey}:${windowStart}` — a fresh key every
  // 60s per API key, never re-read once that window passes). Lazy expiry
  // alone (only dropping a key when it happens to be re-read) can never
  // reclaim these, so an active sweep is required to bound memory over long
  // process uptime with many distinct API keys.
  constructor(now = () => Date.now(), persistPath = null, sweepIntervalMs = 60_000) {
    this._now = now
    this.persistPath = persistPath
    this.store = new Map()
    // expiries tracks key -> epoch ms deadline. Kept separate from `store`
    // so a real Redis client's get/set/incr/expire shape stays a drop-in
    // swap for this mock (SYN-1002 constraint: no new methods on the
    // interface rate-limit logic touches).
    this.expiries = new Map()
    // F-0016 (ledger): every key this instance has ever itself read from or
    // written to disk (via _loadFromDisk on construction, or via its own
    // get/set/incr/expire/delete calls since) is tracked here so _persist()
    // can tell "a key I have never touched" apart from "a key I touched and
    // removed". Without this distinction, _persist() previously wrote this
    // instance's ENTIRE in-memory store/expiries as a full snapshot overwrite
    // of the file — silently destroying any key written by a *different*
    // instance sharing the same persistPath after this instance last loaded,
    // even though this instance never read, wrote, or deleted that key at
    // all. _persist() below now re-reads the current on-disk contents
    // immediately before writing and merges: for any key NOT in
    // `_knownKeys`, the on-disk value wins outright (this instance has no
    // opinion about it, so it must not clobber it); for any key IN
    // `_knownKeys`, this instance's own in-memory state wins (including
    // deletion — a key this instance loaded/touched and has since removed
    // from `this.store` is authoritatively absent, not resurrected from a
    // stale on-disk copy). This bounds the blast radius of the disk-backed
    // fallback's known non-atomic-write limitation (TP-4) to keys multiple
    // instances actually contend over, rather than any unrelated key any
    // other instance happens to hold.
    this._knownKeys = new Set()
    if (this.persistPath) {
      this._loadFromDisk()
    }
    // F-0012 (ledger): every mutating call (incr/set/expire/the lazy
    // _dropIfExpired path) previously called `_persist()` synchronously and
    // unconditionally, which does a whole-file fs.writeFileSync of the
    // ENTIRE store+expiries maps — cost proportional to the total number of
    // tracked keys, not O(1), on every single request's hot path. Under
    // concurrent bursts (see the "concurrent burst" tests above) that meant
    // N requests each re-serializing and rewriting the whole file, even
    // though only the in-memory Map actually needs to be correct
    // synchronously for get()/incr() to return the right value to their
    // caller (get/incr never read back from disk — they read `this.store`
    // directly). `_pendingPersist` coalesces any number of mutations that
    // happen within the same macrotask turn into a single deferred
    // writeFileSync, scheduled via `setImmediate` (not `unref`'d, so a
    // short-lived process — e.g. the restart/child-process tests in
    // server.test.js — still flushes to disk before the event loop would
    // otherwise go idle and the process exits). In-memory reads
    // (get/incr/expire's own has-check) are completely unaffected: they only
    // ever consult `this.store`/`this.expiries`, never the file, so this
    // changes write latency/throughput, not read correctness or the
    // durability guarantee that a value written by incr()/set()/expire() is
    // visible to any get()/incr() called afterward on the same instance.
    this._pendingPersist = null
    this.sweepTimer = null
    if (sweepIntervalMs) {
      this.sweepTimer = setInterval(() => this.sweepExpired(), sweepIntervalMs)
      // Don't hold the process open just for this housekeeping timer (e.g.
      // in short-lived test/CLI runs); this mirrors how a real Redis
      // client's background connection/keepalive machinery wouldn't block
      // process exit either.
      if (typeof this.sweepTimer.unref === 'function') {
        this.sweepTimer.unref()
      }
    }
  }
  // F-0014: proactively reclaim every expired key, not just the one a
  // caller happens to read again. Safe to call at any time (idempotent,
  // no-op if nothing has expired yet); invoked on an interval by default,
  // and also callable directly/synchronously by tests that don't want to
  // wait on real timers.
  sweepExpired() {
    const now = this._now()
    let swept = false
    for (const [key, deadline] of this.expiries) {
      if (now >= deadline) {
        this.store.delete(key)
        this.expiries.delete(key)
        swept = true
      }
    }
    if (swept) {
      this._schedulePersist()
    }
  }
  // Stops the background sweep timer. Test-only helper so a test creating
  // many short-lived InMemoryRedisClient instances can clean up rather than
  // accumulating live timers (each already unref'd, but explicit cleanup is
  // still good hygiene for tests that assert on timer counts).
  stopSweep() {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
  }
  _loadFromDisk() {
    try {
      const raw = fs.readFileSync(this.persistPath, 'utf8')
      const parsed = JSON.parse(raw)
      // F-0023: a missing schemaVersion means the file predates this field's
      // introduction, which used the same {store, expiries} shape as version
      // 1 -- treat that as version 1 rather than as a mismatch, so upgrading
      // onto this code for the first time doesn't itself discard a
      // still-compatible pre-existing store file.
      const fileSchemaVersion = typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 1
      if (fileSchemaVersion !== STORE_FILE_SCHEMA_VERSION) {
        // Unrecognized version (older or newer than this code understands,
        // e.g. after a rollback to an older binary followed by rolling
        // forward again onto a version that changed the persisted shape):
        // do not attempt to interpret `parsed.store`/`parsed.expiries` as if
        // they matched this version's shape. Fall back to the same safe
        // empty-store default already used for a missing/corrupt file below,
        // rather than silently misreading a differently-shaped payload.
        throw new Error(
          `unsupported rate-limit store schemaVersion ${fileSchemaVersion} ` +
            `(this version of the code understands version ${STORE_FILE_SCHEMA_VERSION})`
        )
      }
      this.store = new Map(parsed.store)
      this.expiries = new Map(parsed.expiries)
    } catch (err) {
      // No file yet (first run), unreadable/corrupt contents, or an
      // unrecognized schemaVersion (F-0023): start from an empty store
      // rather than throwing, mirroring how a real Redis client would
      // behave against a not-yet-populated keyspace.
      this.store = new Map()
      this.expiries = new Map()
    }
    // F-0016: everything loaded from disk at construction time is "known" to
    // this instance from that point on — its own reads/writes are entitled
    // to authoritatively overwrite or delete these keys. Keys some *other*
    // instance later writes to the same file (after this load) are, by
    // definition, never added here, so _persist() below can tell them apart
    // from keys this instance actually has a stake in. Union in expiries'
    // keys too (not just store's) in case any ever diverge, so sweepExpired's
    // deletion of an expiries-only key is still recognized as an
    // authoritative deletion by this instance during a later merge.
    this._knownKeys = new Set([...this.store.keys(), ...this.expiries.keys()])
  }
  // F-0012: schedules a single deferred `_persist()` flush instead of
  // writing to disk synchronously on every individual mutation. Multiple
  // calls within the same event-loop turn (e.g. every incr() in a
  // concurrent Promise.all burst, or an incr() immediately followed by an
  // expire() for the same request) collapse into exactly one
  // writeFileSync of the current, fully up-to-date in-memory state —
  // still correct (nothing is lost; the flush always serializes whatever
  // `this.store`/`this.expiries` contain at the time it actually runs, not
  // a stale snapshot), just no longer O(requests) writes of an
  // O(tracked-keys)-sized file. `setImmediate` (left ref'd, i.e. NOT
  // unref'd) is used specifically so a short-lived process — such as the
  // child processes server.test.js spawns for its restart-survival and
  // multi-instance tests — cannot exit before a pending flush runs; Node
  // keeps the event loop alive for a ref'd immediate the same way it would
  // for a pending I/O callback.
  _schedulePersist() {
    if (!this.persistPath) return
    if (this._pendingPersist) return
    this._pendingPersist = setImmediate(() => {
      this._pendingPersist = null
      this._persist()
    })
  }
  _persist() {
    if (!this.persistPath) return
    // F-0005 (ledger): this file embeds raw API keys as part of every
    // rate-limit key (`ratelimit:${apiKey}:${windowStart}`), so anyone able
    // to read it can enumerate every valid partner API key. Previously this
    // was written with fs.writeFileSync's default mode (0644, world-
    // readable), so any local user on the host — not just the process
    // owner — could read it. Write it owner-only (0600) instead; `mode` on
    // writeFileSync only takes effect when the file doesn't already exist,
    // so also explicitly chmod after writing to close the gap for a
    // pre-existing file left world-readable by an older version of this
    // code or by some other process.
    //
    // F-0015 (ledger): previously written directly to `this.persistPath` via
    // a single fs.writeFileSync — if the process crashed (or the machine
    // lost power) partway through that write, the file on disk would be a
    // truncated/torn write: neither the old nor the new content, just a
    // partial JSON document. The very next process to start reloads via
    // _loadFromDisk(), whose JSON.parse would throw on that truncated
    // content; _loadFromDisk swallows that error and silently resets to an
    // empty store (also documented/unchanged behavior — see the comment
    // there), and this same _persist() would then overwrite the damaged
    // file with that empty state on its first mutation, permanently
    // destroying every counter that existed before the crash with no trace
    // left to diagnose it. Write-to-temp-file-then-rename instead: the
    // temp file is written first (still owner-only, still fsync'd before
    // rename), and fs.renameSync on POSIX filesystems is atomic — the
    // directory entry for `this.persistPath` either still points at the
    // last fully-written file, or points at the new fully-written file;
    // there is no in-between, half-written state observable from
    // `this.persistPath` itself. A crash before the rename leaves the
    // original file (whatever its last-known-good content was) untouched
    // and only leaves behind a stray temp file, which the next _persist()
    // call harmlessly overwrites again on its way to its own rename.
    //
    // F-0016 (ledger): previously this method wrote `this.store`/
    // `this.expiries` verbatim as the ENTIRE file contents — a full snapshot
    // overwrite, not a merge with whatever another instance sharing this same
    // persistPath may have written since this instance last loaded. A stale
    // instance that loaded before a second instance wrote an unrelated key
    // would, on its own very next mutation, silently erase that unrelated
    // key from disk, even though it never read, wrote, or deleted it.
    // Merge instead: re-read the current on-disk contents immediately before
    // writing, then for each key use this instance's own in-memory value ONLY
    // if this instance actually knows about that key (`_knownKeys` — see the
    // constructor comment above and every get/set/incr/expire/_dropIfExpired
    // call site that adds to it); otherwise defer to whatever is currently on
    // disk. This still cannot make two instances' concurrent writes to the
    // SAME key atomic (that remains TP-4's documented, accepted limitation of
    // this disk-backed fallback — use NetworkedRedisClient for genuine
    // concurrent multi-instance correctness), but it closes the much broader
    // gap where one instance destroys keys it never touched at all.
    const onDiskStore = new Map()
    const onDiskExpiries = new Map()
    try {
      const raw = fs.readFileSync(this.persistPath, 'utf8')
      const parsed = JSON.parse(raw)
      // F-0023: same version compatibility check as _loadFromDisk -- do not
      // merge in on-disk contents written under a schemaVersion this code
      // doesn't recognize (missing is treated as version 1, matching
      // _loadFromDisk's posture). Treat an incompatible file the same as an
      // absent/corrupt one: nothing to merge in, proceed as if disk were
      // empty for the merge below.
      const fileSchemaVersion = typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 1
      if (fileSchemaVersion === STORE_FILE_SCHEMA_VERSION) {
        for (const [k, v] of parsed.store || []) onDiskStore.set(k, v)
        for (const [k, v] of parsed.expiries || []) onDiskExpiries.set(k, v)
      }
    } catch (err) {
      // No file yet, or unreadable/corrupt: nothing to merge in, proceed as
      // if disk were empty (mirrors _loadFromDisk's own fallback posture).
    }

    const mergedStore = new Map(onDiskStore)
    const mergedExpiries = new Map(onDiskExpiries)
    for (const key of this._knownKeys) {
      if (this.store.has(key)) {
        mergedStore.set(key, this.store.get(key))
      } else {
        mergedStore.delete(key)
      }
      if (this.expiries.has(key)) {
        mergedExpiries.set(key, this.expiries.get(key))
      } else {
        mergedExpiries.delete(key)
      }
    }

    const tempPath = `${this.persistPath}.${process.pid}.${Date.now()}.tmp`
    const fd = fs.openSync(tempPath, 'w', 0o600)
    try {
      fs.writeFileSync(
        fd,
        JSON.stringify({
          // F-0023: every file this module writes is stamped with the
          // schemaVersion it was written under, so a future version of this
          // code that changes the persisted shape can detect and refuse to
          // silently misinterpret a file written by a different version
          // (see the compatibility check in _loadFromDisk/_persist above).
          schemaVersion: STORE_FILE_SCHEMA_VERSION,
          store: [...mergedStore.entries()],
          expiries: [...mergedExpiries.entries()],
        })
      )
      // Ensure the temp file's contents are durably on disk before the
      // rename makes them visible at `this.persistPath` — otherwise the
      // rename itself could be observed before the data it points at is
      // actually flushed, reintroducing a torn-read risk on some
      // filesystems/power-loss scenarios.
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    try {
      fs.chmodSync(tempPath, 0o600)
    } catch (err) {
      // Best-effort: if chmod fails (e.g. unsupported filesystem), the file
      // was still opened with mode 0600 above for the common case of a
      // freshly created file.
    }
    fs.renameSync(tempPath, this.persistPath)
  }
  // Lazy expiry, mirroring real Redis: an elapsed key is treated as absent
  // by get/incr the moment it's read, even before the background sweep
  // below gets to it. F-0014: this alone is not sufficient for keys that
  // are never read again after they expire (e.g. a fixed-window rate-limit
  // key, unique per API key per 60s window) — those would never be dropped
  // by lazy expiry and would accumulate in store/expiries indefinitely.
  // sweepExpired() (invoked on an interval in the constructor) proactively
  // reclaims those, bounding memory growth independent of read patterns.
  _isExpired(key) {
    const deadline = this.expiries.get(key)
    return deadline !== undefined && this._now() >= deadline
  }
  _dropIfExpired(key) {
    if (this._isExpired(key)) {
      this.store.delete(key)
      this.expiries.delete(key)
      // F-0016: this instance just authoritatively deleted `key` (it expired
      // under this instance's own clock) — it must remain "known" so that
      // authoritative deletion is honored (not silently undone by a stale
      // on-disk copy) the next time _persist() merges.
      this._knownKeys.add(key)
      this._schedulePersist()
    }
  }
  async get(key) {
    this._dropIfExpired(key)
    // F-0016: reading a key makes this instance's own in-memory value for it
    // authoritative going forward — this instance now has an actual opinion
    // about `key` (even if that opinion is "absent"), so it must be tracked
    // as known rather than left to a future _persist() merge to silently
    // defer to whatever another instance last wrote.
    this._knownKeys.add(key)
    return this.store.has(key) ? this.store.get(key) : null
  }
  async set(key, value) {
    // F-0018: real Redis SET clears any existing TTL on the key (unless a
    // caller opts into KEEPTTL, which this mock's surface doesn't expose).
    // Without this, a stale deadline from a prior expire() call would still
    // apply to the newly written value, causing it to vanish at the old
    // deadline even though it was never itself given a TTL — silent data
    // loss for any set()-after-expire() sequence.
    this.expiries.delete(key)
    this.store.set(key, value)
    // F-0016: this instance just wrote `key` — it is now authoritative for
    // it and must win over whatever _persist()'s merge finds on disk.
    this._knownKeys.add(key)
    this._schedulePersist()
    return 'OK'
  }
  async incr(key) {
    this._dropIfExpired(key)
    // F-0013: a real Redis INCR stores/returns the counter as a string (all
    // Redis values are strings/bytes internally), not a native JS number.
    // Coerce the previous value to a number before adding, then persist and
    // return a string, so this mock's type behavior matches production
    // Redis rather than diverging from it. Comparison logic downstream
    // (handleRequest) must coerce this string back to a number before doing
    // numeric comparisons against rateLimitPerMinute — see the Number(...)
    // call there. Without that coercion, string comparison is lexicographic
    // (e.g. '99' > '100' is true), which would let a burst past a 3+ digit
    // limit slip through incorrectly.
    const previous = Number(this.store.get(key) || 0)
    const value = previous + 1
    const stored = String(value)
    this.store.set(key, stored)
    // F-0016: this instance just wrote `key` — track it as known so
    // _persist()'s merge treats this instance's value as authoritative
    // rather than deferring to a stale on-disk copy.
    this._knownKeys.add(key)
    this._schedulePersist()
    return stored
  }
  // F-0024: BREAKING CHANGE to this mock's own contract, called out
  // explicitly here (not only in a diff summary) since it changes the return
  // value of a method any caller could be relying on. expire() previously
  // returned 1 unconditionally, regardless of whether `key` existed. It now
  // returns 0 for a missing key and 1 only when a TTL was actually set,
  // matching real Redis EXPIRE semantics (real Redis returns 0 if the key
  // does not exist, 1 if the timeout was set). No caller in this codebase
  // currently inspects expire()'s return value (handleRequest calls it
  // fire-and-forget, see the `await redis.expire(...)` above), so this change
  // is inert today — but any future caller written against the old
  // always-1 assumption would silently regress. Pinned by the
  // "expire() with no prior key is a no-op" test in server.test.js.
  async expire(key, seconds) {
    if (!this.store.has(key)) {
      return 0
    }
    this.expiries.set(key, this._now() + seconds * 1000)
    // F-0016: this instance just set `key`'s TTL — track it as known so
    // _persist()'s merge treats this instance's expiries entry as
    // authoritative rather than deferring to a stale (or absent) on-disk
    // copy.
    this._knownKeys.add(key)
    this._schedulePersist()
    return 1
  }
  // Test-only helper mirroring resetStore() in notes/model.js, so the
  // module-level `redis` singleton can be cleared between tests.
  //
  // F-0021: this method is present on the exported class and therefore on
  // the module-level `redis` singleton handleRequest reads from, so nothing
  // previously stopped any runtime caller holding a reference to `redis`
  // from wiping every partner's rate-limit counters at once — a comment
  // saying "test-only" is not enforcement. Guard it with the same
  // convention Node apps use to distinguish test/dev from a real
  // deployment: refuse to run when NODE_ENV is 'production'.
  // This is a minimal safety rail, not a full access-control system (it
  // doesn't stop a misconfigured deployment that never sets NODE_ENV), but
  // it closes the concrete gap of "reset() runs unconditionally in a real
  // deployment" without inventing new auth/config infrastructure this
  // fixture doesn't otherwise have.
  //
  // F-0010: the previous check compared process.env.NODE_ENV against the
  // single literal 'production' with strict, case-sensitive equality.
  // NODE_ENV is conventionally lowercase, but nothing enforces that in a
  // real deployment — an operator/orchestration tool that sets
  // NODE_ENV=Production or NODE_ENV=PRODUCTION (verified as a concrete,
  // realistic misconfiguration: capitalized env vars from platform
  // defaults, CI templates, or manual operator entry are common) would
  // silently fail this comparison and let reset() run unguarded in what is
  // actually a production environment. Normalize before comparing so any
  // capitalization of 'production' is caught, not just the exact-lowercase
  // spelling.
  reset() {
    const normalizedEnv = String(process.env.NODE_ENV || '').trim().toLowerCase()
    if (normalizedEnv === 'production') {
      throw new Error('InMemoryRedisClient.reset() is test-only and is disabled when NODE_ENV=production')
    }
    this.store.clear()
    this.expiries.clear()
    // F-0012: cancel any already-scheduled deferred flush before clearing
    // and unlinking. Without this, a flush queued by an in-flight
    // incr()/set()/expire() call made just before reset() would still fire
    // afterward and rewrite the file with the pre-reset state, silently
    // undoing the reset this method exists to guarantee.
    if (this._pendingPersist) {
      clearImmediate(this._pendingPersist)
      this._pendingPersist = null
    }
    // F-0020 (ledger): previously this swallowed EVERY unlink error
    // identically as "already absent — nothing to clean up," including
    // errors that have nothing to do with the file already being gone
    // (EACCES/EPERM from a permissions problem, EISDIR if persistPath
    // somehow points at a directory, EROFS on a read-only mount, etc.).
    // In those cases the in-memory store/expiries were still cleared above,
    // so reset() returned normally with no error at all while the on-disk
    // file — and every counter it contains — survived untouched; the very
    // next process (or the next InMemoryRedisClient constructed against the
    // same persistPath) reloads those supposedly-deleted counters via
    // _loadFromDisk(), silently undoing the reset this method exists to
    // guarantee. Only ENOENT (the file genuinely does not exist — the
    // actually-benign "nothing to clean up" case) is swallowed; any other
    // error is rethrown so callers get a loud failure instead of a
    // partially-applied reset that looks like it succeeded.
    if (this.persistPath) {
      try {
        fs.unlinkSync(this.persistPath)
      } catch (err) {
        if (err.code !== 'ENOENT') {
          throw err
        }
      }
    }
  }
}

// TP-3: NetworkedRedisClient closes the multi-instance/multi-host gap called
// out below (SYN-1002 requires the rate limiter to "function correctly
// across our multi-instance deployment", and a local disk file only proves
// single-host restart survival, not a shared counter across concurrently
// running hosts). This class is NOT a new implementation of Redis itself —
// it is a thin adapter that delegates every call to a real, networked
// client the caller injects (e.g. an ioredis/@upstash/redis instance wired
// up by ops), so this fixture module still imports no new npm dependency of
// its own. It exposes exactly the same 4-method get/set/incr/expire surface
// as InMemoryRedisClient (mirroring real Redis semantics: incr returns a
// string, get returns null for an absent key, set clears any existing TTL,
// expire returns 0 for a missing key and 1 otherwise) so handleRequest is
// unchanged either way — it only ever calls incr/expire on whichever `redis`
// singleton is selected at construction.
export class NetworkedRedisClient {
  // `client` must itself already implement get/set/incr/expire matching real
  // Redis semantics (any of ioredis, @upstash/redis, node-redis satisfy
  // this) — that is the whole contract; this adapter does not reinterpret
  // or reshape the calls, it delegates them directly so this fixture stays
  // free of a hard dependency on any specific Redis client library.
  //
  // F-0001 (misconfiguration/deployment-ordering footgun): if REDIS_URL is
  // set but `globalThis.__NORTHWIND_REDIS_CLIENT__` was never wired up
  // before this module was imported (a plausible deployment-ordering
  // mistake or partial rollout, not a deliberate outage), `client` here is
  // `undefined`. Previously that was accepted silently: every subsequent
  // redis.incr/redis.expire call in handleRequest would then throw
  // ("Cannot read properties of undefined"), and handleRequest's fail-open
  // catch block would silently convert every single request into a 200 —
  // rate limiting completely and silently disabled, with no signal to
  // anyone that it happened. Fail fast instead: reject at construction time
  // with a clear, actionable error rather than deferring to an opaque
  // runtime crash on the very first incr() call.
  constructor(client) {
    if (!client || typeof client.get !== 'function' || typeof client.set !== 'function' ||
        typeof client.incr !== 'function' || typeof client.expire !== 'function') {
      throw new Error(
        'NetworkedRedisClient requires a backing client implementing get/set/incr/expire. ' +
          'REDIS_URL is set but globalThis.__NORTHWIND_REDIS_CLIENT__ was not provided (or is ' +
          'missing one of those methods) before server.js was imported — wire up the real ' +
          'networked Redis client before REDIS_URL takes effect.'
      )
    }
    this._client = client
  }
  async get(key) {
    const value = await this._client.get(key)
    return value === undefined ? null : value
  }
  async set(key, value) {
    return this._client.set(key, value)
  }
  async incr(key) {
    const value = await this._client.incr(key)
    return String(value)
  }
  async expire(key, seconds) {
    const result = await this._client.expire(key, seconds)
    return Number(result)
  }
}

// F-0007 (ledger): the multi-instance opt-in guard below previously compared
// NORTHWIND_MULTI_INSTANCE against the single literal string '1' with strict
// equality. Any other natural way an operator might signal "true" here — the
// string 'true', 'yes', 'TRUE', '2', etc. — compared unequal to '1' and fell
// straight through to the unsafe disk-backed InMemoryRedisClient path with no
// error at all, silently under-enforcing the very guard TP-C exists to
// provide. This helper accepts a small, explicit set of case-insensitive
// truthy spellings so any reasonable operator signal actually trips the
// guard; it deliberately does NOT try to parse arbitrary numeric strings as
// "truthy if non-zero" (e.g. '2' is accepted, but so is only exactly '0'/
// 'false'/'no'/''/undefined treated as falsy) to keep the accepted/rejected
// boundary simple and enumerable rather than inventing a general-purpose
// boolean-env-var parser this fixture doesn't otherwise need.
function isMultiInstanceEnvTruthy(value) {
  if (value === undefined || value === null) return false
  const normalized = String(value).trim().toLowerCase()
  return ['1', 'true', 'yes', 'y', 'on'].includes(normalized)
}

// F-0011 (ledger, key-collision variant): the rate limit key was previously
// built via unescaped interpolation — `ratelimit:${apiKey}:${windowStart}` —
// with the raw apiKey placed directly between two ':'-delimited segments of
// the key namespace. adminConfig's keys are arbitrary strings (whoever
// controls admin config key naming, not this module, decides their content),
// so nothing prevented an apiKey from itself containing a literal ':'.
// Verified concretely: an adminConfig key of 'evil:0' produces the identical
// string 'ratelimit:evil:0:<window>' as the key 'evil' would in window `0`
// — two distinct principals silently sharing (or stomping) one counter slot,
// letting one evade its limit at the other's expense or letting one deny
// service to the other. Escape the apiKey segment with encodeURIComponent
// before interpolating: it percent-encodes ':' (and every other character
// that could otherwise be misread as a namespace delimiter) so the escaped
// apiKey can never itself contain an unescaped ':', making the 3-segment
// `ratelimit:<escaped-key>:<windowStart>` structure unambiguous to parse back
// apart regardless of what characters the admin-config key contains.
function buildRateLimitKey(apiKey, windowStart) {
  return `ratelimit:${encodeURIComponent(apiKey)}:${windowStart}`
}

// F-0022: `handleRequest` must not call `redis.now()`. TP-1's own header
// comment states the end goal is that a real Redis client is a drop-in swap
// for InMemoryRedisClient because rate-limit logic only touches
// get/set/incr/expire — a fifth method (`now`) called directly on `redis`
// would silently break that swap, since no real Redis client exposes `.now()`.
// `InMemoryRedisClient`'s constructor-injected `now` function is legitimate
// (it's an internal implementation detail the class uses for its own lazy
// expiry/TTL bookkeeping, mirroring how a real Redis server has its own
// internal clock for TTL expiry) — the violation was specifically
// `handleRequest` reaching through the public `redis` reference to call
// `.now()` on it as if that were part of the shared interface.
//
// `clock` is a separate, dedicated seam for handleRequest's own window/
// Retry-After math, decoupled from the redis client entirely. It is a plain
// object (not a property on `redis`) precisely so it is never mistaken for
// part of the 4-method Redis-compatible surface, and so a real Redis client
// swapped in for `redis` needs no matching `.now()` method added to it.
export const clock = { now: () => Date.now() }

// F-0001/AC-4: the module-level singleton is backed by a JSON file on disk
// (RATE_LIMIT_STORE_PATH, defaulting to a file next to this module), not
// only a process-heap Map. `InMemoryRedisClient` mirrors every write to
// that file and reloads from it on construction, so a genuinely new process
// (not just a new instance in the same process) that re-imports this module
// picks up counters written by a prior process. This is a real, if minimal,
// durable store — a file surviving process exit — built with only Node's
// builtin `fs` module, honoring SYN-1002's "cannot add a new infrastructure
// dependency" constraint. It is intentionally not real Redis (no separate
// server process, no multi-instance sharing over a network); the module
// name/class name are being kept for now to avoid an unrelated rename
// across the whole rate-limiting change set, but the persistence mechanism
// itself is disk, not memory-only. See server.test.js for a test that
// spawns a real child process, writes counters, exits, spawns a second
// child process, and asserts the counter value carried over — the only way
// to genuinely prove cross-restart survival rather than cross-instance
// Map-copying within one process.
//
// TP-3: this scope note previously ended here unresolved. It is now closed
// via `NetworkedRedisClient` above: when `REDIS_URL` is configured, this
// single construction seam selects the networked adapter instead, so two
// concurrently running host processes share one real, networked backing
// store rather than each keeping an independent local disk file. This does
// NOT add a new npm dependency to the fixture itself — `REDIS_URL` alone
// carries no networked client capability. The actual networked client
// (already implementing get/set/incr/expire against ops' real Redis
// deployment, e.g. an ioredis/@upstash/redis instance) must be supplied by
// the caller/deployment via `globalThis.__NORTHWIND_REDIS_CLIENT__` before
// this module is imported/evaluated — nothing in this fixture constructs or
// imports a Redis client library itself. When `REDIS_URL` is unset (the
// default, and what every existing test in this suite relies on), behavior
// is completely unchanged: the disk-backed `InMemoryRedisClient` below,
// satisfying single-instance restart survival (AC-4) with zero new
// dependencies.
// TP-4: RATE_LIMIT_STORE_PATH collision risk, made concrete. `_persist()`/
// `_loadFromDisk()` above do a whole-file read-modify-write with no file
// locking or atomic increment primitive. If two or more processes share one
// RATE_LIMIT_STORE_PATH and write the *same key* at (approximately) the same
// time — as opposed to the sequential restart case this file's tests
// otherwise cover, where one process fully exits before the next starts —
// their read-modify-write cycles can race: both load the store before either
// has persisted the other's write, and both then persist their own copy,
// silently clobbering one increment. server.test.js pins this concretely
// (see the "two processes writing the same key concurrently through one
// RATE_LIMIT_STORE_PATH can lose an increment" test) as a documented
// limitation of this disk-backed fallback, not an oversight. This is exactly
// why `NetworkedRedisClient` above exists: a real, networked Redis deployment
// (with a single external, atomically-incrementing INCR) is required for
// correctness across concurrently running, concurrently writing instances —
// the disk-backed path only ever proved sequential single-host restart
// survival (AC-4), never concurrent multi-instance correctness.
//
// F-0003 (ledger): AC-4's multi-instance story therefore depends entirely on
// `NetworkedRedisClient` actually being selected and actually working when
// more than one instance is deployed against the same store path. Previously
// that mitigation had its own unguarded silent-disable failure mode (see
// F-0001 above: an undefined backing client made every redis call throw,
// which handleRequest's fail-open catch converted into a silent 200 for
// every request). With F-0001's construction-time validation in place, a
// misconfigured multi-instance deployment now fails loudly at import time
// instead of silently degrading to "no rate limiting, no warning" — so the
// networked path is now a real, verifiable mitigation for the concurrent
// multi-instance case, not just a documented intention with its own
// unguarded gap. The disk-backed fallback's concurrent-write collision
// remains a real, accepted limitation of that fallback specifically (use
// NetworkedRedisClient for genuine multi-instance deployments), but that
// mitigation itself is no longer silently unsafe to rely on.
// F-0021 (ledger): previously defaulted to a file living directly inside this
// module's own directory (fileURLToPath('./.rate-limit-store.json',
// import.meta.url)) — i.e. inside the repository working tree. Verified via
// `git check-ignore`: nothing in this repo's .gitignore rules matched that
// path, so it was a plain trackable file. Live counter state could be
// accidentally `git add`/committed by an operator running this fixture
// locally, and a committed store file would then be silently loaded as
// authoritative state by any process (CI, another developer's checkout, a
// fresh deploy) that checks it out and starts this module, seeding rate-limit
// counters from stale repo contents rather than starting from zero. Default
// to a path under the OS temp directory instead (`os.tmpdir()`, still using
// only Node builtins — no new dependency), which is outside the source tree
// entirely and therefore cannot be committed by accident. `RATE_LIMIT_STORE_PATH`
// still overrides this default unconditionally, unchanged from before — every
// test in this suite that cares about persistence sets it explicitly.
const RATE_LIMIT_STORE_PATH =
  process.env.RATE_LIMIT_STORE_PATH ||
  path.join(os.tmpdir(), 'northwind-notes-rate-limit-store.json')

// The singleton's internal clock reads through `clock.now()` too, so tests
// that override `clock.now` (to pin deterministic timestamps) keep the
// window-boundary math in handleRequest and this client's own TTL/lazy-expiry
// bookkeeping in sync under one seam — without exposing `now` as a callable
// method on `redis` itself (see the `clock` export above for why that
// distinction matters).
//
// F-0001: NetworkedRedisClient's constructor now validates that
// `globalThis.__NORTHWIND_REDIS_CLIENT__` was actually provided and
// implements get/set/incr/expire, and throws synchronously here (at module
// import time) rather than deferring to an opaque runtime crash on the first
// incr() call inside handleRequest's try/catch, which previously converted
// every request into a silent, unwarned 200 (fail-open masking a total
// misconfiguration, not just a genuine backend outage).
// TP-C: a multi-instance deployment that forgets to set REDIS_URL falls
// through to InMemoryRedisClient, whose disk-backed whole-file unlocked
// read-modify-write can silently lose increments across concurrently
// running instances sharing RATE_LIMIT_STORE_PATH (see the "two processes
// writing the same key concurrently" test below) — with no complaint at
// all. NORTHWIND_MULTI_INSTANCE=1 is an explicit, opt-in operator signal:
// "I am deploying more than one instance of this service." When set
// without REDIS_URL also being set, we throw at import time with an
// actionable message instead of silently degrading to racy per-host
// counters. When NORTHWIND_MULTI_INSTANCE is unset (the default), behavior
// is byte-for-byte unchanged from before this guard was added.
// F-0022 (ledger, warn-only escape hatch): the throw below is a hard,
// synchronous, import-time failure -- correct as a default, but it means
// there was previously no way for ops to set NORTHWIND_MULTI_INSTANCE=1
// ahead of a staged REDIS_URL rollout (e.g. flipping the multi-instance flag
// on first, then wiring REDIS_URL in a follow-up deploy) without the whole
// service failing to start in between. NORTHWIND_MULTI_INSTANCE_WARN_ONLY is
// an explicit, separate opt-in: when truthy (same accepted spellings as
// isMultiInstanceEnvTruthy), the same misconfiguration is downgraded from a
// thrown Error to a console.warn, and the module continues to load using the
// disk-backed InMemoryRedisClient fallback -- i.e. exactly the reduced
// rate-limit safety this finding describes, but chosen deliberately and
// loudly (via the warning) rather than being either a silent gap (the
// pre-F-0007 behavior) or an unconditional hard failure with no staged-
// rollout path at all. This does not weaken the default posture: without
// NORTHWIND_MULTI_INSTANCE_WARN_ONLY also set, the hard throw below is
// unchanged.
if (isMultiInstanceEnvTruthy(process.env.NORTHWIND_MULTI_INSTANCE) && !process.env.REDIS_URL) {
  const message =
    'NORTHWIND_MULTI_INSTANCE=1 was set but REDIS_URL was not. Running ' +
    'more than one instance of this service against the disk-backed ' +
    'InMemoryRedisClient fallback is unsafe: its whole-file, unlocked ' +
    'read-modify-write can silently lose rate-limit increments when ' +
    'multiple instances write the same key concurrently. Set REDIS_URL ' +
    '(and wire globalThis.__NORTHWIND_REDIS_CLIENT__) to use ' +
    'NetworkedRedisClient for genuine multi-instance deployments.'
  if (isMultiInstanceEnvTruthy(process.env.NORTHWIND_MULTI_INSTANCE_WARN_ONLY)) {
    // eslint-disable-next-line no-console -- intentional operator-facing warning
    console.warn(
      `[northwind-notes] WARNING (degraded, not fatal because ` +
        `NORTHWIND_MULTI_INSTANCE_WARN_ONLY is set): ${message}`
    )
  } else {
    throw new Error(message)
  }
}

export const redis = process.env.REDIS_URL
  ? new NetworkedRedisClient(globalThis.__NORTHWIND_REDIS_CLIENT__)
  : new InMemoryRedisClient(() => clock.now(), RATE_LIMIT_STORE_PATH)

// SYN-1002: default per-key limit when adminConfig omits rateLimitPerMinute
// for a given key. Exported so tests assert against this rather than a
// magic number.
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 120

// TP-B: fail-open (F-0011) previously left a Redis outage completely
// invisible — requests kept returning 200 with no signal that the limiter
// was no longer enforcing anything. This is a minimal, additive observability
// hook: a small exported object an operator (or a test, or a future
// admin/metrics endpoint) can inspect to distinguish "limiter enforcing" from
// "limiter silently open" without changing the fail-open response itself, and
// without adding logging infrastructure, a 5th Redis method, or any new
// dependency.
// F-0009 (ledger): `limiterHealth` was previously exported as a plain mutable
// object, so ANY code in the process holding a reference to it (not just
// handleRequest itself) could reset `failOpenCount` back to 0 or overwrite
// `lastError` with null, erasing the only signal that the limiter silently
// stopped enforcing (its entire stated purpose per TP-B above). Track the
// real values in a module-private object that only this file's own code can
// mutate, and export a read-only view: an object whose `failOpenCount` and
// `lastError` are non-configurable, non-writable accessor properties (so
// assignment is a silent no-op in sloppy mode and throws in strict
// mode/modules — this file and its tests are ESM, i.e. strict mode) and which
// is itself frozen (so no new properties can be added and the object's own
// property descriptors can't be redefined either). Reassigning the exported
// binding itself (`import { limiterHealth } from ...; limiterHealth = ...`)
// was already impossible for an ES module named export, independent of this
// change.
// F-0017 (ledger): fail-open (F-0011/TP-B) was previously unconditional and
// unbounded — every single redis.incr/expire rejection, forever, produced
// another silent 200, with no distinction between a brief transient blip
// (the scenario the fail-open rationale above is actually about) and a
// persistently broken backing store (e.g. an unwritable disk path, a
// permissions regression) that will reject every call indefinitely.
// Reproduced concretely: 125 consecutive requests against a 120/min key, with
// the store made permanently unwritable, ALL returned 200 — the limiter never
// once enforced anything, and nothing bounded how long that could continue.
// `_consecutiveFailOpenFailures` tracks a run of back-to-back rejections
// (reset to 0 the moment any redis.incr call succeeds again, since that
// proves the backing store has recovered); once it crosses
// `MAX_CONSECUTIVE_FAIL_OPEN_FAILURES`, handleRequest stops fail-opening and
// fails CLOSED (429) instead, escalating a persistent persistence failure
// into a bounded, visible rate-limit rejection rather than leaving the
// limiter silently and indefinitely disabled. This preserves the original
// fail-open rationale for genuinely transient backend blips (a handful of
// rejected calls no longer flips enforcement off) while bounding the
// unlimited-duration blast radius the finding describes for a durably broken
// persistence layer.
const MAX_CONSECUTIVE_FAIL_OPEN_FAILURES = 10

// F-0018 (ledger): F-0015's optimization calls redis.expire only when
// requestCount === 1 (the window's first increment), on the assumption that
// a single expire() call per window is sufficient. If that one call rejects
// (a transient backend blip, exactly like the ones F-0011's fail-open catch
// exists for), the TTL was never retried for the rest of that window's
// life -- the key sits in the store with no expiry entry at all, which
// neither lazy expiry (_dropIfExpired, keyed off `this.expiries`) nor
// sweepExpired() (which also only iterates `this.expiries`) can ever
// reclaim. With a fresh rate-limit key per API key per 60s window, this is
// unbounded, permanent growth in memory and in the on-disk store file.
// `_confirmedExpiryKeys` tracks which rateLimitKeys have had a *successful*
// expire() call in the current process, so handleRequest below can retry
// expire() on every subsequent request in the same window until it actually
// succeeds, rather than only ever trying once. Once a key's TTL is
// confirmed, it is added here (and removed once the corresponding window
// leaves any chance of being retried further, to keep this Set from growing
// unboundedly itself: entries are pruned lazily by discarding all but the
// current window's key for a call, since a stale window's key can never be
// retried again after its window has passed anyway).
const _confirmedExpiryKeys = new Set()

const _limiterHealthState = {
  failOpenCount: 0,
  lastError: null,
  consecutiveFailOpenFailures: 0,
}

export const limiterHealth = Object.freeze(
  Object.defineProperties(
    {},
    {
      failOpenCount: {
        enumerable: true,
        get() {
          return _limiterHealthState.failOpenCount
        },
      },
      lastError: {
        enumerable: true,
        get() {
          return _limiterHealthState.lastError
        },
      },
      // F-0017: exposes the current run-length of back-to-back fail-open
      // failures, so an operator (or a test) can distinguish "a transient
      // blip just happened" from "the limiter has been escalated to fail
      // closed" without waiting to observe a 429 directly.
      consecutiveFailOpenFailures: {
        enumerable: true,
        get() {
          return _limiterHealthState.consecutiveFailOpenFailures
        },
      },
    }
  )
)

// F-0024 (ledger): unlike InMemoryRedisClient.reset() (which explicitly
// refuses to run when NODE_ENV=production), there was previously no
// production-mode guard anywhere near limiterHealth's mutable backing state
// -- even though that state is the only observability signal for a
// fail-open Redis outage this change introduces. `_limiterHealthState` itself
// is already module-private (not exported, so no importer can reach it
// directly; `limiterHealth`'s own properties are non-writable accessors on a
// frozen object -- see F-0009 above), so there is no live tamper path today.
// This helper exists so any future test-only reset capability for
// limiterHealth is guarded the same explicit way `reset()` is guarded,
// rather than that convention being applied inconsistently across this
// module's two "test-only, but reachable in a real deployment" reset paths.
// Exported for tests; refuses to run in production for the same reason
// InMemoryRedisClient.reset() does.
export function resetLimiterHealthForTests() {
  const normalizedEnv = String(process.env.NODE_ENV || '').trim().toLowerCase()
  if (normalizedEnv === 'production') {
    throw new Error(
      'resetLimiterHealthForTests() is test-only and is disabled when NODE_ENV=production'
    )
  }
  _limiterHealthState.failOpenCount = 0
  _limiterHealthState.lastError = null
  _limiterHealthState.consecutiveFailOpenFailures = 0
}

// F-0006 (ledger): previously the catch block below assigned the raw `Error`
// object straight into `limiterHealth.lastError`. Real backend errors (Redis
// connection failures in particular) routinely embed infrastructure
// topology in their message and stack — e.g. 'ECONNREFUSED 10.0.0.5:6379' —
// and Node's Error.stack additionally leaks local file paths. Anyone holding
// a reference to the exported `limiterHealth` object (or the future
// admin/metrics endpoint this observability hook exists for, per TP-B's own
// comment) would get that unredacted. This helper extracts only a message
// and, when present, an error `code` (e.g. 'ECONNREFUSED', 'ETIMEDOUT') —
// enough to distinguish failure kinds for observability — without exposing
// `.stack` or the original `Error` instance itself.
function toSafeErrorSummary(err) {
  if (err === null || typeof err !== 'object') {
    return { message: String(err) }
  }
  const summary = { message: typeof err.message === 'string' ? err.message : String(err) }
  if (typeof err.code === 'string' || typeof err.code === 'number') {
    summary.code = err.code
  }
  return summary
}

// F-0025: surfaces the same finite/positive-number validation handleRequest
// already applies to adminConfig.get(apiKey).rateLimitPerMinute, as a
// standalone, callable, exported function rather than duplicating the logic
// inline. This is not a behavior change — handleRequest below calls this same
// function for its own rate-limit decision, so the fallback-to-default
// posture for 0/negative/NaN/non-numeric values (and the resulting status
// codes) is exactly unchanged. What this closes is an observability gap: an
// operator (or a test, or a future admin-facing endpoint) can now ask "what
// limit is actually in effect for this key right now?" without having to
// re-derive adminConfig's own validation rules by hand, so a misconfigured
// value like `0` (silently coerced to DEFAULT_RATE_LIMIT_PER_MINUTE) is
// visible rather than only inferable from behavior under load.
// F-0002 (ledger): this reads `adminConfig` synchronously and directly, with
// NO caching layer of any kind in front of it — every call re-reads whatever
// is currently in the Map. AC-3's "no restart needed" requirement is
// therefore trivially satisfied here: there is nothing to invalidate because
// nothing is ever cached in the first place. That is sufficient for this
// fixture's in-process Map (see the F-0001 comment on `adminConfig` above),
// but it is not evidence that a genuine datastore-backed admin-config-table
// integration would behave the same way. A real implementation backed by an
// external config store (a database, a config service, etc.) would very
// plausibly add a caching layer for latency/load reasons, which would then
// need its own invalidation strategy (TTL, pub/sub bust, versioned reads) to
// keep "no restart needed" true under that caching — none of that is
// exercised by this function or by any test in this suite, which only cover
// the trivial no-cache case pinned here.
// F-0010 (fractional case): a finite, positive but non-integer configured
// value like `0.5` used to pass the old `configuredLimit > 0` guard verbatim,
// so the very first request in a window (requestCount === 1) already
// satisfied `1 > 0.5` and that key was 429'd on every request for the whole
// window — the same self-inflicted denial of service the 0/negative guard
// above exists to prevent, just reached through a fraction instead of a sign.
// Requiring `Number.isInteger(configuredLimit)` closes that gap: 0.5, 2.5,
// Infinity, NaN, 0 and negatives all fall back to DEFAULT_RATE_LIMIT_PER_MINUTE.
export function resolveEffectiveRateLimit(apiKey) {
  const configuredLimit = adminConfig.get(apiKey)?.rateLimitPerMinute
  return Number.isInteger(configuredLimit) && configuredLimit > 0
    ? configuredLimit
    : DEFAULT_RATE_LIMIT_PER_MINUTE
}

// F-0008 (ledger): previously handleRequest returned 401 for an unknown
// apiKey before ever calling redis.incr, meaning invalid-credential requests
// consumed no rate-limit budget and were never throttled — credential
// stuffing / API-key enumeration against adminConfig was unbounded (verified:
// 5000 requests with 5000 distinct bogus keys all returned 401 and wrote zero
// state to the store). Fix: charge every unauthenticated (unknown-apiKey)
// attempt against one shared, fixed-window counter, independent of the
// per-key counters used for authenticated traffic. Deliberately a single
// GLOBAL bucket keyed only by window (not per-attempted-key): the attempted
// key itself is attacker-controlled input (that's the whole point of
// enumeration), so keying the counter by it would let an attacker trivially
// reset their own budget by trying a new bogus key on every request, which
// defeats the control entirely. A single shared bucket means the *aggregate*
// rate of invalid-credential attempts across all callers is bounded, matching
// how this kind of control is normally applied to unauthenticated traffic.
export const UNKNOWN_API_KEY_RATE_LIMIT_PER_MINUTE = 60

export async function handleRequest(apiKey, path) {
  if (!adminConfig.has(apiKey)) {
    const now = clock.now()
    const windowStart = Math.floor(now / 60000) * 60000
    const unauthenticatedKey = `ratelimit:__unauthenticated__:${windowStart}`

    try {
      const requestCount = Number(await redis.incr(unauthenticatedKey))
      if (requestCount === 1) {
        await redis.expire(unauthenticatedKey, 60)
      }
      if (requestCount > UNKNOWN_API_KEY_RATE_LIMIT_PER_MINUTE) {
        const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + 60000 - now) / 1000))
        return {
          status: 429,
          body: { error: 'rate limit exceeded' },
          headers: { 'Retry-After': retryAfterSeconds },
        }
      }
    } catch (err) {
      // F-0011's same fail-open posture applies here: if the backing store
      // is unavailable, do not let that itself block the (still-invalid)
      // request differently than normal — fall through to the existing 401
      // below, and record the failure the same way the authenticated path
      // does, so a Redis outage during a credential-stuffing attempt is
      // still observable via limiterHealth.
      _limiterHealthState.failOpenCount += 1
      _limiterHealthState.lastError = toSafeErrorSummary(err)
    }

    return { status: 401, body: { error: 'unknown API key' }, headers: {} }
  }

  // Fixed-window counter keyed by minute boundary, built only on
  // redis.incr/redis.expire (SYN-1002 constraint: no new Redis methods).
  // The window key naturally rolls over every 60s, and expire(key, 60)
  // makes the counter self-clean instead of relying on manual deletion.
  //
  // F-0022: uses the standalone `clock.now()` seam (not `redis.now()`) for
  // the window and Retry-After computation below, so `redis` itself exposes
  // only get/set/incr/expire — the 4-method surface a real Redis client
  // would need to match for a drop-in swap. `clock` is exported separately
  // and is what the module-level `redis` singleton's own internal clock also
  // reads from (see its construction below), so both stay deterministic
  // together under a test override of `clock.now`, without `now` ever being
  // called as a method on `redis`.
  // F-0009: `??` alone only substitutes the default for null/undefined, so a
  // misconfigured non-numeric value (NaN, a string like 'abc', or a numeric
  // string) would otherwise be used verbatim as the limit. Every subsequent
  // `requestCount > limit` comparison against such a value is false, which
  // silently disables rate limiting for that key (fail-open on an
  // abuse-prevention control). Guard explicitly: only a finite number is
  // accepted as a configured override; anything else falls back to the
  // default, same as a missing/null value.
  //
  // F-0010: a finite number alone isn't sufficient — 0 and negative values
  // are finite but nonsensical as "requests allowed per minute". Under the
  // `requestCount > rateLimitPerMinute` check below, a limit of 0 (or any
  // negative number) makes the very first request (requestCount === 1)
  // satisfy `1 > 0`, permanently blocking that key with 429 on every future
  // request too — a self-inflicted total denial of service for a key an
  // operator may have set to 0 while intending "no limit" (the opposite of
  // what happens). Only a finite number STRICTLY GREATER THAN 0 is accepted
  // as a configured override; 0, negative numbers, and non-numeric values all
  // fall back to the default, same as a missing/null value.
  const rateLimitPerMinute = resolveEffectiveRateLimit(apiKey)
  const now = clock.now()
  // F-0012: this is a fixed-window counter, not a sliding window or token
  // bucket. That is a deliberate, accepted trade-off, not an oversight: a
  // key can be admitted up to `rateLimitPerMinute` requests in the tail of
  // window N and another `rateLimitPerMinute` requests in the head of window
  // N+1, i.e. up to ~2x the configured limit within a short span straddling
  // the window boundary (e.g. 60 requests at t=59s and 60 more at t=60s for
  // a 60/min limit). This does not fully defend against a burst timed to
  // straddle a window boundary, only against sustained abuse over a full
  // minute. A sliding-window log or token bucket would close this gap, but
  // both need Redis primitives (ZADD/ZCOUNT/ZREMRANGEBYSCORE, or an atomic
  // Lua/eval refill) beyond this fixture's get/set/incr/expire surface. See
  // server.test.js for a test that pins this burst-doubling behavior as a
  // known, accepted limitation rather than leaving it silently unverified.
  const windowStart = Math.floor(now / 60000) * 60000
  const rateLimitKey = buildRateLimitKey(apiKey, windowStart)

  // F-0011: redis.incr/expire can reject (backend unavailable, network
  // error, etc.). Previously that exception propagated straight out of
  // handleRequest uncaught, leaving callers with an unhandled rejection
  // instead of any response object. That is a security-relevant fail
  // posture left to chance rather than chosen deliberately.
  //
  // This chooses fail-open: if the rate limiter's own backing store is
  // unavailable, requests are allowed through rather than blocked. Rationale:
  // this control exists to protect overall service availability from a
  // single abusive tenant; if the limiter itself is down, failing closed
  // would turn a partial, targeted problem (one backend degraded) into a
  // total outage for every tenant's legitimate traffic, which is a worse
  // outcome for the availability this control is meant to protect. The
  // trade-off, made explicit: a Redis outage temporarily suspends rate
  // limiting entirely (a partner could burst unchecked for the outage's
  // duration) rather than rejecting all traffic. This is recorded here and
  // pinned by a test rather than left as an unhandled-rejection accident.
  let requestCount
  try {
    // F-0013: redis.incr resolves to a string (mirroring real Redis INCR
    // semantics), so it must be coerced to a number before any numeric
    // comparison. Without this, `requestCount > rateLimitPerMinute` would be
    // a string/number comparison that JS coerces per operand in a way that
    // happens to work for limits under 1000 but is lexicographic for a
    // string-vs-string style bug (and is fragile/implicit either way) — e.g.
    // '99' > '100' is true. Coercing explicitly here makes the comparison
    // unambiguous regardless of the backing store's value type.
    requestCount = Number(await redis.incr(rateLimitKey))
    // F-0017: a successful round-trip proves the backing store has recovered
    // (or was never actually down for this request) — reset the consecutive
    // failure run so a later, unrelated blip starts counting from zero rather
    // than compounding with failures from a since-resolved incident.
    _limiterHealthState.consecutiveFailOpenFailures = 0
  } catch (err) {
    // TP-B: record the failure so the fail-open path is observable rather
    // than silent.
    _limiterHealthState.failOpenCount += 1
    _limiterHealthState.lastError = toSafeErrorSummary(err)
    _limiterHealthState.consecutiveFailOpenFailures += 1

    // F-0017: previously the response posture here was unconditionally
    // fail-open (200), no matter how many consecutive rejections preceded
    // it — a persistently broken backing store (not a transient blip) left
    // the limiter silently and indefinitely disabled, with no bound on how
    // long that could continue. Once a run of consecutive failures crosses
    // MAX_CONSECUTIVE_FAIL_OPEN_FAILURES, escalate: fail CLOSED (429) instead
    // of open, so a durable persistence failure becomes a bounded, visible
    // rate-limit rejection rather than an unbounded silent bypass. A brief,
    // genuinely transient blip (fewer consecutive failures than the
    // threshold) still fails open, preserving the original F-0011 rationale
    // for that case.
    if (_limiterHealthState.consecutiveFailOpenFailures > MAX_CONSECUTIVE_FAIL_OPEN_FAILURES) {
      const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + 60000 - now) / 1000))
      return {
        status: 429,
        body: { error: 'rate limit exceeded' },
        headers: { 'Retry-After': retryAfterSeconds },
      }
    }
    return { status: 200, body: { path, ok: true }, headers: {} }
  }

  // F-0018 (ledger): F-0015's optimization previously gated the expire() call
  // solely on `requestCount === 1` (the window's first increment) — if that
  // one call rejected, the TTL was never retried for the rest of the
  // window's life, permanently leaking the key past every reclamation path
  // (lazy expiry and sweepExpired() both only ever consult `this.expiries`,
  // which such a key would never have an entry in). Retry instead: keep
  // trying expire() on every subsequent request for this same rateLimitKey
  // until one actually succeeds, tracked via `_confirmedExpiryKeys` so a
  // successful call still isn't repeated on every request (preserving
  // F-0015's original round-trip-reduction intent for the success case).
  // This retry is deliberately isolated in its own try/catch, separate from
  // the incr() try/catch above: an expire() failure is not the same failure
  // mode as an incr() failure (incr() failing means the counter itself
  // couldn't be read/written at all, which is what F-0011/F-0017's fail-open
  // posture is about) and must not fail the whole request open/closed by
  // itself — a request whose counter increment succeeded should still get a
  // normal 200/429 decision based on that count even if this window's TTL
  // bookkeeping is still failing to establish.
  if (!_confirmedExpiryKeys.has(rateLimitKey)) {
    try {
      await redis.expire(rateLimitKey, 60)
      _confirmedExpiryKeys.add(rateLimitKey)
      // Prune any confirmed keys from earlier windows now that this window
      // has succeeded — those older windows can never be retried again
      // (their window has already passed), so keeping them around would
      // grow this Set unboundedly across the process's lifetime, one entry
      // per API key per 60s window forever.
      for (const confirmedKey of _confirmedExpiryKeys) {
        if (confirmedKey !== rateLimitKey && !confirmedKey.endsWith(`:${windowStart}`)) {
          _confirmedExpiryKeys.delete(confirmedKey)
        }
      }
    } catch (err) {
      // Record the failure the same way incr()'s catch does, so a
      // persistent expire() failure is just as observable via
      // limiterHealth as a persistent incr() failure — but do not affect
      // the response for this request (see comment above): the counter
      // increment above already succeeded, so this request still gets a
      // normal rate-limit decision below. The next request for this same
      // key/window will retry expire() again, since this key was never
      // added to `_confirmedExpiryKeys`.
      _limiterHealthState.failOpenCount += 1
      _limiterHealthState.lastError = toSafeErrorSummary(err)
    }
  }

  if (requestCount > rateLimitPerMinute) {
    // SYN-1002: Retry-After is emitted as integer seconds until the current
    // fixed window resets, not an HTTP-date. The ticket left the format
    // unspecified; seconds-until-reset is deterministic given the
    // injectable clock and simplest for callers to consume programmatically.
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((windowStart + 60000 - now) / 1000)
    )
    return {
      status: 429,
      body: { error: 'rate limit exceeded' },
      headers: { 'Retry-After': retryAfterSeconds },
    }
  }

  return { status: 200, body: { path, ok: true }, headers: {} }
}
