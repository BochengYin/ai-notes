// Note scheduler's date picker grid logic (SYN-1001's target).
//
// Fixed: the grid cache is keyed by a composite `${year}-${month}` key, so
// changing the year (via setYear) can never return a grid computed under a
// stale, previous year for the same month.
//
// Bounded: the cache is capped at MAX_CACHE_ENTRIES. When the cap is
// exceeded, the least-recently-used entry is evicted (Map iteration order
// tracks insertion/access order, so re-`set`ting a key on cache hit moves it
// to the "most recently used" end). This keeps memory bounded for long-lived
// pickers that scrub through many distinct year-month combinations, while
// still returning correct cached grids for recently re-visited years.
//
// Defensive copies: getGrid() never hands out the cached array (or its day
// objects) by reference. Callers may freely mutate the returned grid without
// corrupting the cache for subsequent calls with the same key.
//
// Hot-path allocation: moveDay() runs on every keyboard navigation event, so
// it reads the cached grid's length via the internal _getCachedGrid() helper
// instead of calling getGrid(), avoiding a clone allocation per keystroke.
// getGrid()'s own external contract (always returns a defensive copy) is
// unchanged.
//
// Hot-path Map mutations: _getCachedGrid() tracks the most-recently-used
// cache key (`_mruKey`) and skips the LRU recency-bump (delete()+set())
// entirely when a hit is already the MRU entry. This is the common case for
// moveDay(), which re-hits the same currently-open month's cache entry on
// every arrow-key press with no other cache access in between, so repeated
// keyboard navigation now costs a single Map.get() plus a cheap key
// comparison instead of a Map.get() + Map.delete() + Map.set() on every
// press. LRU eviction order for genuinely alternating/scrubbing access
// patterns is unaffected: the delete()+set() bump still runs whenever the
// hit key differs from the current MRU key.

const MAX_CACHE_ENTRIES = 36

function daysInMonth(year, month) {
  return new Date(year, month + 1, 0).getDate()
}

function computeGrid(year, month) {
  const length = daysInMonth(year, month)
  return Array.from({ length }, (_, i) => ({ year, month, day: i + 1 }))
}

function cloneGrid(grid) {
  return grid.map((day) => ({ ...day }))
}

export class DatePicker {
  constructor(year = 2026, month = 0) {
    this.year = year
    this.month = month
    this.focusedDay = 1
    this._gridCache = new Map()
    // Tracks the cache key of the most-recently-used entry, so repeated
    // cache hits on the same key (e.g. rapid moveDay() calls while the
    // current month stays open) can skip the delete()+set() recency-bump
    // pair -- see _getCachedGrid().
    this._mruKey = null
  }

  setMonth(month) {
    this.month = month
    this.focusedDay = 1
  }

  setYear(year) {
    this.year = year
    // AC-1 fix: setMonth() has always reset/reclamped focusedDay when the
    // grid it points into changes shape, but setYear() previously left
    // focusedDay untouched even though changing the year can shrink the
    // current month's grid (e.g. a leap-year Feb 29 -> a non-leap Feb 28).
    // Without this, a caller (or renderer) that reads focusedDay/getGrid()
    // immediately after setYear() -- before ever calling moveDay() again --
    // could observe an out-of-bounds focusedDay for the now-current grid
    // (day 29 "selected" in a 28-day month). Clamp (not reset to 1, unlike
    // setMonth: the day-of-month is still meaningful across a year change
    // within the same month) against the new grid's length immediately, so
    // no caller can ever observe an inconsistent (year, focusedDay) pair.
    // Uses the lightweight daysInMonth() length check (not
    // _getCachedGrid()) so this clamp has no cache side effect: it must not
    // eagerly populate/evict the grid cache as a side effect of merely
    // updating the year, since callers (and tests) rely on cache population
    // staying tied to actual getGrid()/moveDay() calls.
    this.focusedDay = Math.min(this.focusedDay, daysInMonth(this.year, this.month))
  }

  // Assigns year and month together in a single synchronous call, followed
  // by resetting focusedDay to 1 (mirroring setMonth's existing reset
  // convention, since month is changing). Because JS execution is
  // single-threaded and there is no yield point between the two field
  // assignments, any subsequent getGrid()/_getCachedGrid()/moveDay() call
  // is guaranteed to observe a year+month pair that were set together,
  // eliminating the possibility of an intermediate (newYear, oldMonth) or
  // (oldYear, newMonth) observable state.
  setYearAndMonth(year, month) {
    this.year = year
    this.month = month
    this.focusedDay = 1
  }

  // Returns the raw, uncloned cached grid array for the current year+month,
  // computing and caching it first if necessary. Internal callers that only
  // need read-only structural info (e.g. grid.length) should use this
  // instead of getGrid(), to avoid paying the defensive-copy allocation cost
  // on every call. This array must never be exposed to external callers or
  // mutated in place, since it is the live cache entry.
  _getCachedGrid() {
    const cacheKey = `${this.year}-${this.month}`
    let grid = this._gridCache.get(cacheKey)
    if (grid) {
      // Refresh recency: delete + re-set moves this key to the end of the
      // Map's iteration order, marking it as most-recently-used (re-`set`ting
      // an *existing* key does NOT change its position per spec, only a
      // fresh insertion does, so delete()+set() is the correct way to bump
      // recency in the general case).
      //
      // Fast path: if this key is already the most-recently-used entry
      // (tracked separately below), it is already at the end of iteration
      // order, so the delete()+set() pair is skipped entirely -- this is
      // the dominant case on moveDay()'s hot path, where repeated arrow-key
      // presses re-hit the same currently-open month's cache entry over and
      // over with no other cache access in between.
      if (cacheKey !== this._mruKey) {
        this._gridCache.delete(cacheKey)
        this._gridCache.set(cacheKey, grid)
      }
    } else {
      grid = computeGrid(this.year, this.month)
      this._gridCache.set(cacheKey, grid)
      if (this._gridCache.size > MAX_CACHE_ENTRIES) {
        // Map iteration order is insertion order; the first key is the
        // least-recently-used entry.
        const lruKey = this._gridCache.keys().next().value
        this._gridCache.delete(lruKey)
      }
    }
    this._mruKey = cacheKey
    return grid
  }

  getGrid() {
    return cloneGrid(this._getCachedGrid())
  }

  moveDay(delta) {
    // Uses the raw cached grid's length directly rather than getGrid(),
    // since only grid.length is needed for clamping here. This avoids a
    // full array-map + object-spread clone on every keyboard navigation
    // event (moveDay() is on the hot path for arrow-key handling), while
    // getGrid() itself still always returns a defensive copy to external
    // callers.
    const { length } = this._getCachedGrid()
    this.focusedDay = Math.min(Math.max(this.focusedDay + delta, 1), length)
    return this.focusedDay
  }
}
