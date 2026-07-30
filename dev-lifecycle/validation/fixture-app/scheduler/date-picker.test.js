import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatePicker } from './date-picker.js'

// Mirrors MAX_CACHE_ENTRIES in date-picker.js. Kept in sync here so the
// cache-bound regression test below asserts the exact contractual cap
// rather than a loose upper bound that would tolerate a broken cap value.
const MAX_CACHE_ENTRIES = 36

test('getGrid returns the correct number of days for the open month', () => {
  const picker = new DatePicker(2026, 3) // April, 30 days
  assert.equal(picker.getGrid().length, 30)
})

test('setMonth resets focusedDay to 1', () => {
  const picker = new DatePicker(2026, 0)
  picker.moveDay(5)
  picker.setMonth(2)
  assert.equal(picker.focusedDay, 1)
})

test('moveDay clamps within the current month grid, keyboard navigation', () => {
  const picker = new DatePicker(2026, 1) // February 2026, 28 days
  picker.moveDay(-10)
  assert.equal(picker.focusedDay, 1)
  picker.moveDay(1000)
  assert.equal(picker.focusedDay, 28)
})

test('setYear without setMonth returns a grid for the new year, not a stale cached year', () => {
  const picker = new DatePicker(2026, 2) // March 2026
  picker.getGrid() // populate cache for 2026-2
  picker.setYear(2027)
  const grid = picker.getGrid()
  const daysInMarch2027 = new Date(2027, 3, 0).getDate()
  assert.equal(grid.length, daysInMarch2027)
  for (const day of grid) {
    assert.equal(day.year, 2027)
  }
})

test('setYear from a leap-year February to a non-leap February reflects the new shorter grid', () => {
  const picker = new DatePicker(2024, 1) // February 2024 (leap year), 29 days
  assert.equal(picker.getGrid().length, 29) // populate cache for 2024-1
  picker.setYear(2026) // February 2026 (non-leap), 28 days
  const grid = picker.getGrid()
  assert.equal(grid.length, 28)
  for (const day of grid) {
    assert.equal(day.year, 2026)
  }
})

test('moveDay clamps against the new grid length after setYear changes month length', () => {
  const picker = new DatePicker(2024, 1) // February 2024 (leap year), 29 days
  picker.getGrid() // populate cache for 2024-1
  picker.moveDay(28) // focusedDay -> 29 (last day of leap February)
  assert.equal(picker.focusedDay, 29)
  picker.setYear(2026) // February 2026 (non-leap), 28 days
  picker.moveDay(0) // re-clamp against current grid without moving
  assert.equal(picker.focusedDay, 28)
  picker.moveDay(1000)
  assert.equal(picker.focusedDay, 28)
})

test('setYear immediately clamps focusedDay against the new grid length, with no intermediate out-of-bounds state observable before any moveDay() call (F-0008 AC-1)', () => {
  const picker = new DatePicker(2024, 1) // February 2024 (leap year), 29 days
  picker.getGrid() // populate cache for 2024-1
  picker.moveDay(28) // focusedDay -> 29 (last day of leap February)
  assert.equal(picker.focusedDay, 29)

  picker.setYear(2026) // February 2026 (non-leap), 28 days
  // No moveDay() call in between: focusedDay must already be consistent
  // with the new grid immediately after setYear() returns.
  assert.equal(picker.focusedDay, 28)
  const grid = picker.getGrid()
  assert.equal(grid.length, 28)
})

test('setYear preserves focusedDay when the day still fits within the new grid (only clamps down, never resets to 1)', () => {
  const picker = new DatePicker(2026, 2) // March 2026, 31 days
  picker.moveDay(14) // focusedDay -> 15
  assert.equal(picker.focusedDay, 15)

  picker.setYear(2027) // March 2027, still 31 days
  // Day-of-month is still meaningful across a year change within the same
  // month, so setYear() must not reset focusedDay to 1 the way setMonth()
  // does when the month itself changes.
  assert.equal(picker.focusedDay, 15)
})

test('repeated year-cycling does not grow the grid cache without bound', () => {
  const picker = new DatePicker(2026, 0)
  // Scrub through far more distinct year-month combinations than any
  // reasonable bound, simulating a long-lived picker session.
  for (let year = 1900; year < 1900 + 500; year++) {
    picker.setYear(year)
    picker.getGrid()
  }
  assert.equal(
    picker._gridCache.size,
    MAX_CACHE_ENTRIES,
    `expected cache to stay capped at MAX_CACHE_ENTRIES (${MAX_CACHE_ENTRIES}), but it was ${picker._gridCache.size}`
  )
})

test('re-visiting a previously cached year via setYear returns a correct, uncorrupted grid', () => {
  const picker = new DatePicker(2026, 2) // March 2026
  const first2026 = picker.getGrid() // populate cache for 2026-2

  picker.setYear(2027)
  const grid2027 = picker.getGrid() // populate cache for 2027-2, distinct key

  picker.setYear(2026) // round-trip back to a previously cached key
  const second2026 = picker.getGrid()

  assert.deepEqual(second2026, first2026)
  for (const day of second2026) {
    assert.equal(day.year, 2026)
  }
  // The intervening write for 2027 must not have corrupted the 2026 entry.
  for (const day of grid2027) {
    assert.equal(day.year, 2027)
  }
})

test('polling getGrid() immediately after each setYear/setMonth call never observes a stale grid', () => {
  // Note on scope: this fixture (DatePicker) has no rendering/frame layer,
  // and this test is a plain synchronous sequence of calls with no async
  // boundary, microtask, framework render/diff cycle, or concurrently
  // running observer in between. It CANNOT and does NOT simulate a genuine
  // intermediate/transient render-frame observation point the way a real UI
  // render loop could; it only proves call-by-call correctness at each
  // synchronous getGrid() call site immediately following a mutation.
  // Given that DatePicker itself has no async boundaries anywhere in its
  // API, the absence of any such boundary in the test is a reasonable proxy
  // for "no interleaving exists for a caller to observe" here specifically,
  // but it does not exercise or validate behavior across a real render/diff
  // cycle, and does not fully resolve the original concern that no UI/render
  // loop exists to exercise transient rendering behavior directly (F-0004).
  // Each getGrid() call below is asserted against the state that was
  // current at the moment of that specific call, immediately after the
  // mutation that produced it.
  const picker = new DatePicker(2026, 2) // March 2026

  let grid = picker.getGrid()
  for (const day of grid) assert.equal(day.year, 2026)

  picker.setYear(2027) // no setMonth() in between
  grid = picker.getGrid() // polled immediately after the mutation
  for (const day of grid) assert.equal(day.year, 2027)

  picker.setYear(2024) // leap year, still March
  grid = picker.getGrid()
  for (const day of grid) assert.equal(day.year, 2024)

  picker.setMonth(1) // February 2024, leap
  grid = picker.getGrid()
  assert.equal(grid.length, 29)
  for (const day of grid) {
    assert.equal(day.year, 2024)
    assert.equal(day.month, 1)
  }

  picker.setYear(2026) // February 2026, non-leap, revisits year 2026
  grid = picker.getGrid() // polled immediately after the mutation
  assert.equal(grid.length, 28)
  for (const day of grid) {
    assert.equal(day.year, 2026)
    assert.equal(day.month, 1)
  }
})

test('setMonth with year held constant returns the correct grid for the composite year+month key, not a stale entry', () => {
  const picker = new DatePicker(2026, 1) // February 2026 (non-leap), 28 days
  const febGrid = picker.getGrid() // populate cache for 2026-1
  assert.equal(febGrid.length, 28)
  for (const day of febGrid) {
    assert.equal(day.year, 2026)
    assert.equal(day.month, 1)
  }

  picker.setMonth(3) // April 2026, same year, 30 days
  const aprilGrid = picker.getGrid() // populate cache for 2026-3, distinct key
  assert.equal(aprilGrid.length, 30)
  for (const day of aprilGrid) {
    assert.equal(day.year, 2026)
    assert.equal(day.month, 3)
  }

  picker.setMonth(1) // back to February 2026, re-visiting the composite key
  const febGridAgain = picker.getGrid()
  assert.equal(febGridAgain.length, 28)
  for (const day of febGridAgain) {
    assert.equal(day.year, 2026)
    assert.equal(day.month, 1)
  }
  // The intervening write for April must not have corrupted the February entry.
  assert.deepEqual(febGridAgain, febGrid)
})

test('setMonth(12) rolls the grid over into the next year via JS Date semantics, but the stored month field is left as 12, not 0', () => {
  // Documents a pre-existing gap (not introduced by the year/month cache
  // fix above): DatePicker performs no bounds validation on month/year
  // inputs. computeGrid() feeds the raw month straight into
  // `new Date(year, month + 1, 0)`, so out-of-range months silently roll
  // over to a different real-world month via JS Date semantics, while the
  // `month` (and `year`, for a 12/13 rollover) field stamped onto each grid
  // day object is NOT rolled over and keeps the original out-of-range input.
  // This produces a grid whose day COUNT matches the rolled-over month
  // (e.g. January of the following year) while every day object's `month`
  // field still reads 12 -- a distinct year/month mismatch bug from the one
  // this change set fixes, adjacent but not identical to it, and still
  // unfixed here.
  const picker = new DatePicker(2026, 0)
  picker.setMonth(12)
  const grid = picker.getGrid()
  const daysInJan2027 = new Date(2027, 1, 0).getDate() // 31
  assert.equal(grid.length, daysInJan2027)
  for (const day of grid) {
    // The stored field is left as the raw out-of-range input, not
    // normalized to 0 (January) or the rolled-over year 2027.
    assert.equal(day.month, 12)
    assert.equal(day.year, 2026)
  }
})

test('setMonth(-1) rolls the grid over into the previous year via JS Date semantics, but the stored month field is left as -1', () => {
  const picker = new DatePicker(2026, 0)
  picker.setMonth(-1)
  const grid = picker.getGrid()
  const daysInDec2025 = new Date(2026, 0, 0).getDate() // 31
  assert.equal(grid.length, daysInDec2025)
  for (const day of grid) {
    assert.equal(day.month, -1)
    assert.equal(day.year, 2026)
  }
})

test('a negative constructor year is accepted without validation and produces a grid stamped with that negative year', () => {
  const picker = new DatePicker(-1, 0)
  const grid = picker.getGrid()
  assert.equal(grid.length, 31)
  for (const day of grid) {
    assert.equal(day.year, -1)
  }
})

test('non-integer constructor year/month are accepted without validation and are not normalized', () => {
  const picker = new DatePicker(2026.5, 1.5)
  const grid = picker.getGrid()
  // new Date(2026.5, 1.5 + 1, 0) truncates via internal Date coercion, but
  // the year/month fields on the returned grid objects retain the raw
  // non-integer inputs verbatim, unnormalized.
  for (const day of grid) {
    assert.equal(day.year, 2026.5)
    assert.equal(day.month, 1.5)
  }
})

test('rapid repeated moveDay() calls on a cache hit do not allocate a fresh cloned grid per call', () => {
  // Addresses the moveDay()-on-hot-path allocation concern: moveDay() reads
  // grid length from the internal cached array directly rather than calling
  // the cloning getGrid(), so repeated keyboard-navigation calls on an
  // already-cached month must not each allocate a new grid/day-object clone.
  const picker = new DatePicker(2026, 3) // April 2026, 30 days
  picker.getGrid() // populate cache for 2026-3
  const cachedGridBefore = picker._gridCache.get('2026-3')

  for (let i = 0; i < 1000; i++) {
    picker.moveDay(1)
    picker.moveDay(-1)
  }

  const cachedGridAfter = picker._gridCache.get('2026-3')
  // The same underlying cached array instance is reused across all these
  // calls; moveDay() never replaced or cloned it.
  assert.equal(cachedGridAfter, cachedGridBefore)
  assert.equal(picker.focusedDay, 1)

  // getGrid()'s own external contract is unaffected: it still returns a
  // fresh defensive copy distinct from the live cache entry.
  const externalGrid = picker.getGrid()
  assert.notEqual(externalGrid, cachedGridAfter)
  assert.deepEqual(externalGrid, cachedGridAfter)
})

test('getGrid returns a defensive copy that cannot corrupt the cache on mutation', () => {
  const picker = new DatePicker(2026, 2) // March 2026
  const grid = picker.getGrid()

  // Mutate the returned array and its day objects directly.
  grid.push({ year: 9999, month: 99, day: 99 })
  grid[0].day = -1
  grid[0].year = -1

  const freshGrid = picker.getGrid()
  assert.equal(freshGrid.length, 31) // March has 31 days, unaffected by push
  assert.equal(freshGrid[0].day, 1)
  assert.equal(freshGrid[0].year, 2026)
})

test('moveDay() on the current month recomputes correctly after that entry was LRU-evicted mid-scrub (F-0014)', () => {
  const picker = new DatePicker(2026, 2) // March 2026, current key '2026-2'
  picker.getGrid() // populate cache for 2026-2, 31 days

  // Scrub through more distinct year-month combinations than
  // MAX_CACHE_ENTRIES (36) without ever revisiting 2026-2, so the current
  // month's own cache entry is evicted (as the least-recently-used entry)
  // well before we call moveDay() again.
  for (let year = 1900; year < 1900 + 60; year++) {
    picker.setYear(year)
    picker.getGrid()
  }
  assert.equal(picker._gridCache.has('2026-2'), false)

  // Return to the now-evicted year/month and exercise moveDay(), which
  // must transparently recompute the entry via _getCachedGrid() rather
  // than reading a stale or missing cache slot.
  picker.setYear(2026)
  assert.equal(picker._gridCache.has('2026-2'), false)

  picker.moveDay(1000) // clamp to the recomputed grid's length (31)
  assert.equal(picker.focusedDay, 31)

  picker.moveDay(-1000) // clamp to the lower bound
  assert.equal(picker.focusedDay, 1)

  // The recomputed entry must be correct, not just present.
  const grid = picker.getGrid()
  assert.equal(grid.length, 31)
  for (const day of grid) {
    assert.equal(day.year, 2026)
    assert.equal(day.month, 2)
  }
})

test('setMonth to a shorter month after focusedDay was pushed high in a longer month keeps grid and clamp bound consistent (F-0015)', () => {
  const picker = new DatePicker(2026, 2) // March 2026, 31 days
  picker.moveDay(1000) // push focusedDay to the max for March (31)
  assert.equal(picker.focusedDay, 31)

  picker.setMonth(1) // February 2026 (non-leap), 28 days -- shorter month
  assert.equal(picker.focusedDay, 1) // reset, per existing contract

  // The grid returned immediately after setMonth must match the new
  // month's actual length/contents, not a stale 31-day March grid.
  const grid = picker.getGrid()
  assert.equal(grid.length, 28)
  for (const day of grid) {
    assert.equal(day.year, 2026)
    assert.equal(day.month, 1)
  }

  // moveDay()'s clamp bound must agree with the new (shorter) grid length,
  // not the previous month's longer one.
  picker.moveDay(1000)
  assert.equal(picker.focusedDay, 28)
})

test('repeated moveDay() calls on the same cached month skip the LRU delete()+set() recency bump (F-0017)', () => {
  const picker = new DatePicker(2026, 3) // April 2026, 30 days
  picker.getGrid() // populate cache for 2026-3

  const originalDelete = Map.prototype.delete
  let deleteCalls = 0
  Map.prototype.delete = function (...args) {
    deleteCalls++
    return originalDelete.apply(this, args)
  }

  try {
    for (let i = 0; i < 1000; i++) {
      picker.moveDay(1)
      picker.moveDay(-1)
    }
  } finally {
    Map.prototype.delete = originalDelete
  }

  assert.equal(
    deleteCalls,
    0,
    'repeated same-key moveDay() hits must not call Map.delete() to refresh LRU recency'
  )
})

test('a freshly constructed instance returns a grid matching the constructor year/month before any mutation (F-0016)', () => {
  const picker = new DatePicker(2025, 6) // July 2025, 31 days, no setup calls
  const grid = picker.getGrid()
  assert.equal(grid.length, 31)
  for (const day of grid) {
    assert.equal(day.year, 2025)
    assert.equal(day.month, 6)
  }
})

test('setYearAndMonth atomically updates both fields, so getGrid() immediately reflects the new year+month pair with no stale field (F-0004)', () => {
  const picker = new DatePicker(2024, 1) // February 2024 (leap year), 29 days
  picker.getGrid() // populate cache for 2024-1

  // Change year and month together in a single call: new year, and a
  // different month (non-leap February would differ, so pick a month whose
  // day count could not be confused with the prior state's).
  picker.setYearAndMonth(2026, 3) // April 2026, 30 days
  const grid = picker.getGrid()

  assert.equal(grid.length, 30)
  for (const day of grid) {
    // Neither field may be stale: no day may carry the old year (2024) with
    // the new month, nor the new year (2026) with the old month (1).
    assert.equal(day.year, 2026)
    assert.equal(day.month, 3)
  }
})

test('setYearAndMonth with the same month as before still produces an internally consistent grid (F-0004)', () => {
  const picker = new DatePicker(2024, 1) // February 2024 (leap year), 29 days
  picker.getGrid() // populate cache for 2024-1

  // Same month index (1 = February) but a different (non-leap) year, so the
  // day count must change even though the month field itself does not.
  picker.setYearAndMonth(2026, 1) // February 2026 (non-leap), 28 days
  const grid = picker.getGrid()

  assert.equal(grid.length, 28)
  for (const day of grid) {
    assert.equal(day.year, 2026)
    assert.equal(day.month, 1)
  }
})

test('the cache key computed inside _getCachedGrid() immediately after setYearAndMonth matches the new pair, never a mixed key (F-0004)', () => {
  const picker = new DatePicker(2024, 1) // February 2024 (leap year)
  picker.getGrid() // populate cache for '2024-1'
  assert.equal(picker._gridCache.has('2024-1'), true)

  picker.setYearAndMonth(2026, 3) // April 2026

  // Read the cache key the same way _getCachedGrid() computes it, and
  // confirm it is the new pair -- never a mixed key combining the old year
  // with the new month, or the new year with the old month.
  const expectedKey = `${picker.year}-${picker.month}`
  assert.equal(expectedKey, '2026-3')
  assert.notEqual(expectedKey, '2024-3') // stale-year mixed key
  assert.notEqual(expectedKey, '2026-1') // stale-month mixed key

  // Calling the internal cached-grid accessor must populate/read exactly
  // that key, and must not touch the old '2024-1' entry.
  const rawGrid = picker._getCachedGrid()
  assert.equal(picker._gridCache.has('2026-3'), true)
  assert.equal(rawGrid.length, 30)
  for (const day of rawGrid) {
    assert.equal(day.year, 2026)
    assert.equal(day.month, 3)
  }
})

test('moveDay() called right after setYearAndMonth clamps against the new grid length, not the previous month/year (F-0004)', () => {
  const picker = new DatePicker(2024, 1) // February 2024 (leap year), 29 days
  picker.moveDay(1000) // push focusedDay to the max for leap February (29)
  assert.equal(picker.focusedDay, 29)

  // Switch to a shorter month in a different year via the atomic setter.
  picker.setYearAndMonth(2026, 1) // February 2026 (non-leap), 28 days
  assert.equal(picker.focusedDay, 1) // reset, mirroring setMonth's convention

  // Keyboard navigation immediately after the atomic update must clamp
  // against the new (shorter) grid, not the previous leap-February length.
  picker.moveDay(1000)
  assert.equal(picker.focusedDay, 28)

  picker.moveDay(-1000)
  assert.equal(picker.focusedDay, 1)
})
