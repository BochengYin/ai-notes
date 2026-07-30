import { test, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import {
  handleRequest,
  adminConfig,
  InMemoryRedisClient,
  NetworkedRedisClient,
  redis,
  clock,
  DEFAULT_RATE_LIMIT_PER_MINUTE,
  resolveEffectiveRateLimit,
  limiterHealth,
} from './server.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// F-0022: tests pin deterministic timestamps via `clock.now` (the standalone
// seam handleRequest and the redis singleton's internal clock both read
// from), not via a `.now()` method on `redis` itself — `redis` only ever
// exposes get/set/incr/expire, matching what a real Redis client would need.
const realClockNow = clock.now

beforeEach(() => redis.reset())

// F-0023: `clock` is a shared module-level singleton, same as `redis`. Each
// test below that overrides `clock.now` already restores it in its own
// `finally` block, but that per-test discipline alone leaves a gap: if a test
// were to throw before reaching its `finally` (or during setup, before the
// try), an unrestored override would silently skew every subsequent test's
// windowStart/Retry-After computation, since they all share this same
// `clock` object. This suite-level `afterEach` is a safety net independent
// of any individual test's own cleanup — it unconditionally restores
// `clock.now` to the real wall-clock implementation after every test,
// regardless of whether that test's own restoration ran.
afterEach(() => {
  clock.now = realClockNow
})

// TP-1: adminConfig is a shared module-level singleton, same as `clock` and
// `redis` above. Several tests below temporarily override a key's entry via
// direct `adminConfig.set`/`adminConfig.delete` calls in their own
// try/finally blocks; if such a test throws before its `finally` runs (or
// throws inside setup, before the try), the stale per-key override is left
// behind in the shared Map and can silently pass or fail an unrelated later
// test's "falls back to the default" assertion for the wrong reason. This
// helper centralizes that setup/teardown: it snapshots whatever was
// previously at `key` (including the case where there was no entry at all),
// installs the override, runs `fn`, and restores the prior state (or deletes
// the key if it didn't exist before) in a `finally`, regardless of how `fn`
// exits.
async function withAdminConfig(key, value, fn) {
  const hadPreviousEntry = adminConfig.has(key)
  const previousEntry = hadPreviousEntry ? adminConfig.get(key) : undefined
  adminConfig.set(key, value)
  try {
    return await fn()
  } finally {
    if (hadPreviousEntry) {
      adminConfig.set(key, previousEntry)
    } else {
      adminConfig.delete(key)
    }
  }
}

test('unknown API key is rejected with 401', async () => {
  const res = await handleRequest('not-a-real-key', '/api/notes')
  assert.equal(res.status, 401)
})

test('known API key succeeds', async () => {
  const res = await handleRequest('key-northwind-partner-1', '/api/notes')
  assert.equal(res.status, 200)
})

test('adminConfig holds a per-key rate limit value', () => {
  assert.equal(adminConfig.get('key-northwind-partner-1').rateLimitPerMinute, 120)
  assert.equal(adminConfig.get('key-northwind-partner-2').rateLimitPerMinute, 60)
})

test('expire() removes a key after its TTL elapses', async () => {
  let currentTime = 0
  const client = new InMemoryRedisClient(() => currentTime)
  await client.set('foo', 1)
  await client.expire('foo', 10)
  currentTime = 5_000
  assert.equal(await client.get('foo'), 1)
  currentTime = 10_001
  assert.equal(await client.get('foo'), null)
})

test('incr() on an expired key restarts at 1', async () => {
  let currentTime = 0
  const client = new InMemoryRedisClient(() => currentTime)
  await client.incr('count')
  await client.incr('count')
  await client.expire('count', 1)
  currentTime = 1_001
  const value = await client.incr('count')
  // F-0013: incr() returns a string, mirroring real Redis INCR semantics.
  assert.equal(value, '1')
})

// F-0018: set() must clear any TTL a key previously had, mirroring real
// Redis SET semantics. Previously set() only touched `store`, leaving a
// stale `expiries` deadline from a prior expire() call in place — the freshly
// written value would then be silently discarded once that old deadline
// elapsed, even though the new value itself was never given a TTL.
test('set() after expire() clears the stale TTL so the new value is not silently dropped', async () => {
  let currentTime = 0
  const client = new InMemoryRedisClient(() => currentTime)
  await client.set('k', 1)
  await client.expire('k', 10)
  await client.set('k', 99)
  currentTime = 20_000 // past the old TTL's deadline
  assert.equal(await client.get('k'), 99)
})

test('expire() with no prior key is a no-op', async () => {
  const client = new InMemoryRedisClient()
  const result = await client.expire('missing', 30)
  assert.equal(result, 0)
  assert.equal(await client.get('missing'), null)
})

test('reset() clears the store', async () => {
  const client = new InMemoryRedisClient()
  await client.set('a', 1)
  await client.incr('b')
  client.reset()
  assert.equal(await client.get('a'), null)
  assert.equal(await client.get('b'), null)
})

// F-0021: reset() is documented as "test-only" via comment but, before this
// fix, nothing enforced that — it was present and callable on the exported
// class and therefore on the module-level `redis` singleton handleRequest
// reads from, so any runtime caller holding a reference to `redis` could
// wipe every partner's rate-limit counters at once in a real deployment.
// This pins the guard: reset() must refuse to run when NODE_ENV is
// explicitly 'production', closing that gap without adding new
// access-control infrastructure this fixture doesn't otherwise have.
test('reset() throws instead of clearing state when NODE_ENV is production', async () => {
  const client = new InMemoryRedisClient()
  await client.set('a', 1)
  const originalEnv = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  try {
    assert.throws(() => client.reset(), /test-only/)
    // The throw must actually prevent the clear, not just log/warn.
    assert.equal(await client.get('a'), 1)
  } finally {
    process.env.NODE_ENV = originalEnv
  }
})

test('the 120th request within a window succeeds', async () => {
  // F-0005: pin clock.now() to a fixed value so this loop cannot straddle a
  // real minute boundary. Without this, if the wall clock rolled over
  // partway through the loop, the fixed-window key would change mid-loop,
  // the counter would reset, and this assertion would pass for the wrong
  // reason (or fail intermittently near :00 seconds).
  const key = 'key-northwind-partner-1'
  const originalNow = clock.now
  clock.now = () => 0
  try {
    let res
    for (let i = 0; i < DEFAULT_RATE_LIMIT_PER_MINUTE; i++) {
      res = await handleRequest(key, '/api/notes')
    }
    assert.equal(res.status, 200)
  } finally {
    clock.now = originalNow
  }
})

test('the 121st request within a window is blocked', async () => {
  // F-0005: fixed clock, see rationale above.
  const key = 'key-northwind-partner-1'
  const originalNow = clock.now
  clock.now = () => 0
  try {
    for (let i = 0; i < DEFAULT_RATE_LIMIT_PER_MINUTE; i++) {
      await handleRequest(key, '/api/notes')
    }
    const res = await handleRequest(key, '/api/notes')
    assert.equal(res.status, 429)
  } finally {
    clock.now = originalNow
  }
})

// F-0004: the core "fixed-window" mechanic — a key that hit its limit in
// window N must be freely admitted again once window N+1 begins. This was
// previously untested: every prior test either stayed within a single
// window or only checked Retry-After values without ever crossing a
// boundary and issuing a fresh request. Uses the injectable clock.now()
// clock so the rollover is deterministic rather than depending on wall
// clock timing.
test('a key that is blocked at its limit in window N is freely admitted again once window N+1 begins', async () => {
  const key = 'key-northwind-partner-1'
  const limit = adminConfig.get(key).rateLimitPerMinute
  const originalNow = clock.now
  let currentTime = 0
  clock.now = () => currentTime
  try {
    for (let i = 0; i < limit; i++) {
      const res = await handleRequest(key, '/api/notes')
      assert.equal(res.status, 200)
    }

    // Still inside window N (0-60000ms): the next request must be blocked.
    const blockedRes = await handleRequest(key, '/api/notes')
    assert.equal(blockedRes.status, 429)

    // Cross into window N+1 (>= 60000ms). The fixed-window key rolls over,
    // so this request must succeed even though the prior window's counter
    // was fully exhausted.
    currentTime = 60_000
    const rolledOverRes = await handleRequest(key, '/api/notes')
    assert.equal(rolledOverRes.status, 200)

    // The new window's counter starts fresh at 1, so the key can absorb up
    // to `limit` requests again before being blocked.
    for (let i = 1; i < limit; i++) {
      const res = await handleRequest(key, '/api/notes')
      assert.equal(res.status, 200)
    }
    const blockedAgainRes = await handleRequest(key, '/api/notes')
    assert.equal(blockedAgainRes.status, 429)
  } finally {
    clock.now = originalNow
  }
})

test("a fresh key's first request succeeds", async () => {
  const res = await handleRequest('key-northwind-partner-1', '/api/notes')
  assert.equal(res.status, 200)
})

// F-0010: an explicit rateLimitPerMinute of 0 previously blocked the very
// first request (1 > 0) and every request after it, permanently locking out
// a legitimate key — a self-inflicted denial of service, since an operator
// setting 0 plausibly means "no limit", the opposite of what happened. 0 is
// now treated as invalid configuration and falls back to the default limit,
// same as a missing/null value, so the first request (and many more) must
// succeed.
test('rateLimitPerMinute of 0 falls back to the default limit instead of blocking every request', async () => {
  const key = 'key-zero-limit'
  const originalNow = clock.now
  clock.now = () => 0
  try {
    await withAdminConfig(key, { rateLimitPerMinute: 0 }, async () => {
      const res = await handleRequest(key, '/api/notes')
      assert.equal(res.status, 200)

      // Bounded by the default limit, not unlimited and not blocked outright.
      const results = [res]
      for (let i = 1; i < 300; i++) {
        results.push(await handleRequest(key, '/api/notes'))
      }
      const blocked = results.filter((r) => r.status === 429)
      assert.equal(blocked.length, 300 - DEFAULT_RATE_LIMIT_PER_MINUTE)
    })
  } finally {
    clock.now = originalNow
  }
})

// TP-2/AC-3: this is the same silent-misconfiguration fallback as above
// (status codes/behavior are unchanged), but asserted directly against the
// resolved *effective* limit via the exported resolveEffectiveRateLimit
// surface, rather than only inferred indirectly from a burst's blocked
// count. A key configured with 0 (plausibly intended by an operator as "no
// limit") resolves to DEFAULT_RATE_LIMIT_PER_MINUTE (120), not "unlimited",
// and that resolved value is now directly observable rather than only
// implicit in request-handling behavior.
test('resolveEffectiveRateLimit surfaces that a key configured with 0 resolves to the default limit (120), not unlimited', async () => {
  const key = 'key-zero-limit-effective'
  await withAdminConfig(key, { rateLimitPerMinute: 0 }, () => {
    assert.equal(resolveEffectiveRateLimit(key), DEFAULT_RATE_LIMIT_PER_MINUTE)
    assert.equal(resolveEffectiveRateLimit(key), 120)
  })
})

// F-0010: a negative rateLimitPerMinute (misconfiguration) previously also
// blocked the first request, same as 0 — requestCount (>= 1) is always
// greater than a negative number. It now also falls back to the default
// limit instead of behaving as an unconditional lockout.
test('a negative rateLimitPerMinute falls back to the default limit instead of blocking every request', async () => {
  const key = 'key-negative-limit'
  await withAdminConfig(key, { rateLimitPerMinute: -5 }, async () => {
    const res = await handleRequest(key, '/api/notes')
    assert.equal(res.status, 200)
  })
})

// F-0003: an explicit `null` rateLimitPerMinute falls back to
// DEFAULT_RATE_LIMIT_PER_MINUTE via `??`, same as `undefined`/a missing
// field — distinct from an explicit 0, which must NOT fall back.
test('rateLimitPerMinute of null falls back to the default limit, unlike an explicit 0', async () => {
  const key = 'key-null-limit'
  await withAdminConfig(key, { rateLimitPerMinute: null }, async () => {
    let res
    for (let i = 0; i < DEFAULT_RATE_LIMIT_PER_MINUTE; i++) {
      res = await handleRequest(key, '/api/notes')
    }
    assert.equal(res.status, 200) // request 120 still accepted under the default

    const blocked = await handleRequest(key, '/api/notes')
    assert.equal(blocked.status, 429) // request 121 blocked
  })
})

// F-0009/F-0003: a key present in adminConfig whose config object has no
// rateLimitPerMinute property at all (not merely null/0/NaN, which are
// already covered above) must also fall back to
// DEFAULT_RATE_LIMIT_PER_MINUTE via the same `??`/finite-number guard, since
// `configuredLimit` is simply `undefined` in that case.
test('a config entry with no rateLimitPerMinute property at all falls back to the default limit', async () => {
  const key = 'key-missing-limit-property'
  const originalNow = clock.now
  clock.now = () => 0
  try {
    await withAdminConfig(key, {}, async () => {
      let res
      for (let i = 0; i < DEFAULT_RATE_LIMIT_PER_MINUTE; i++) {
        res = await handleRequest(key, '/api/notes')
      }
      assert.equal(res.status, 200) // request 120 still accepted under the default

      const blocked = await handleRequest(key, '/api/notes')
      assert.equal(blocked.status, 429) // request 121 blocked
    })
  } finally {
    clock.now = originalNow
  }
})

// TP-2/AC-3: a per-key override takes precedence over the default limit in
// both directions — a smaller override must block earlier than the default
// would, proving the override is actually consulted rather than the default
// silently winning regardless of configuration.
test('a per-key override of 60 blocks the 61st request while the default key still allows 120', async () => {
  const overriddenKey = 'key-override-60-limit'
  const originalNow = clock.now
  clock.now = () => 0
  try {
    await withAdminConfig(overriddenKey, { rateLimitPerMinute: 60 }, async () => {
      let res
      for (let i = 0; i < 60; i++) {
        res = await handleRequest(overriddenKey, '/api/notes')
      }
      assert.equal(res.status, 200) // request 60 still accepted under the override

      const blocked = await handleRequest(overriddenKey, '/api/notes')
      assert.equal(blocked.status, 429) // request 61 blocked by the override, well below the default's 120

      // A key with no override at all is unaffected and still allows up to
      // the default limit of 120.
      const defaultKey = 'key-northwind-partner-1'
      let defaultRes
      for (let i = 0; i < DEFAULT_RATE_LIMIT_PER_MINUTE; i++) {
        defaultRes = await handleRequest(defaultKey, '/api/notes')
      }
      assert.equal(defaultRes.status, 200)
    })
  } finally {
    clock.now = originalNow
  }
})

// TP-2/AC-3 (F-0010 fractional case): a finite, positive but non-integer
// configured limit like 0.5 previously passed the old `configuredLimit > 0`
// guard verbatim, so the very first request (requestCount === 1) already
// satisfied `1 > 0.5` and the key was 429'd on every request for the whole
// window — the same self-inflicted denial of service the 0/negative guard
// exists to prevent. Requiring Number.isInteger closes this: the key must
// fall back to the default limit (120) instead of blocking request 1.
test('a fractional rateLimitPerMinute of 0.5 falls back to the default limit instead of blocking request 1', async () => {
  const key = 'key-fractional-limit'
  const originalNow = clock.now
  clock.now = () => 0
  try {
    await withAdminConfig(key, { rateLimitPerMinute: 0.5 }, async () => {
      assert.equal(resolveEffectiveRateLimit(key), DEFAULT_RATE_LIMIT_PER_MINUTE)

      const res = await handleRequest(key, '/api/notes')
      assert.equal(res.status, 200) // request 1 must NOT be blocked by the fractional override

      let lastRes
      for (let i = 1; i < DEFAULT_RATE_LIMIT_PER_MINUTE; i++) {
        lastRes = await handleRequest(key, '/api/notes')
      }
      assert.equal(lastRes.status, 200) // request 120 still accepted under the default

      const blocked = await handleRequest(key, '/api/notes')
      assert.equal(blocked.status, 429) // request 121 blocked, bounded by the default, not the fraction
    })
  } finally {
    clock.now = originalNow
  }
})

// TP-2/AC-3 (F-0011 key-collision closure): buildRateLimitKey is not exported,
// so this exercises the fix through handleRequest/adminConfig directly, the
// same surface a real caller uses. Before encodeURIComponent-escaping the
// apiKey segment, adminConfig keys 'evil:0' and 'evil' produced the identical
// rate-limit key string in window 0 ('ratelimit:evil:0:0' either way),
// silently sharing one counter slot. Seeding both keys with distinct limits
// in the same window and window-pinned clock proves they now have
// independent counters and independent 429 boundaries.
test('admin config keys that collide under naive interpolation (evil:0 vs evil) get independent counters', async () => {
  const collidingKeyWithColon = 'evil:0'
  const collidingKeyPlain = 'evil'
  const originalNow = clock.now
  clock.now = () => 0
  try {
    await withAdminConfig(collidingKeyWithColon, { rateLimitPerMinute: 2 }, async () => {
      await withAdminConfig(collidingKeyPlain, { rateLimitPerMinute: 5 }, async () => {
        // Exhaust the 'evil:0' key's limit of 2.
        assert.equal((await handleRequest(collidingKeyWithColon, '/api/notes')).status, 200)
        assert.equal((await handleRequest(collidingKeyWithColon, '/api/notes')).status, 200)
        assert.equal((await handleRequest(collidingKeyWithColon, '/api/notes')).status, 429)

        // If the two keys shared a counter slot, 'evil' would already be
        // exhausted too. Instead it has its own independent budget of 5.
        assert.equal((await handleRequest(collidingKeyPlain, '/api/notes')).status, 200)
        assert.equal((await handleRequest(collidingKeyPlain, '/api/notes')).status, 200)
        assert.equal((await handleRequest(collidingKeyPlain, '/api/notes')).status, 200)
        assert.equal((await handleRequest(collidingKeyPlain, '/api/notes')).status, 200)
        assert.equal((await handleRequest(collidingKeyPlain, '/api/notes')).status, 200)
        assert.equal((await handleRequest(collidingKeyPlain, '/api/notes')).status, 429)
      })
    })
  } finally {
    clock.now = originalNow
  }
})

test('two different keys have independent rate limit counters', async () => {
  // F-0005: pin the clock so this loop cannot straddle a real minute
  // boundary mid-run, which would silently reset partner2's counter and
  // invalidate the "limit fully exhausted" assumption below.
  const partner1 = 'key-northwind-partner-1'
  const partner2 = 'key-northwind-partner-2'
  const partner2Limit = adminConfig.get(partner2).rateLimitPerMinute
  const originalNow = clock.now
  clock.now = () => 0
  try {
    for (let i = 0; i < partner2Limit; i++) {
      await handleRequest(partner2, '/api/notes')
    }
    const partner2Res = await handleRequest(partner2, '/api/notes')
    assert.equal(partner2Res.status, 429)

    const partner1Res = await handleRequest(partner1, '/api/notes')
    assert.equal(partner1Res.status, 200)
  } finally {
    clock.now = originalNow
  }
})

test('breaching mid-window yields the remaining seconds in Retry-After', async () => {
  const key = 'key-northwind-partner-1'
  const limit = adminConfig.get(key).rateLimitPerMinute
  const originalNow = clock.now
  let currentTime = 0
  clock.now = () => currentTime
  try {
    for (let i = 0; i < limit; i++) {
      await handleRequest(key, '/api/notes')
    }
    currentTime = 45_000 // 45s into the 60s window, 15s remaining
    const res = await handleRequest(key, '/api/notes')
    assert.equal(res.status, 429)
    assert.equal(res.headers['Retry-After'], 15)
  } finally {
    clock.now = originalNow
  }
})

test('breaching at window start yields 60 for Retry-After', async () => {
  const key = 'key-northwind-partner-1'
  const limit = adminConfig.get(key).rateLimitPerMinute
  const originalNow = clock.now
  let currentTime = 0
  clock.now = () => currentTime
  try {
    for (let i = 0; i < limit; i++) {
      await handleRequest(key, '/api/notes')
    }
    const res = await handleRequest(key, '/api/notes')
    assert.equal(res.status, 429)
    assert.equal(res.headers['Retry-After'], 60)
  } finally {
    clock.now = originalNow
  }
})

test('a 200 response carries no Retry-After header', async () => {
  const res = await handleRequest('key-northwind-partner-1', '/api/notes')
  assert.equal(res.status, 200)
  assert.equal(res.headers['Retry-After'], undefined)
})

// TP-A: pin the exact 429 response body shape. Existing tests above only
// assert res.status === 429 and res.headers['Retry-After'] — nothing
// previously asserted the literal error message a caller would actually
// receive in the body, so a change to that string (or its shape) would pass
// every existing test silently.
test('a 429 response body is exactly {error: "rate limit exceeded"}', async () => {
  const key = 'key-northwind-partner-1'
  const limit = adminConfig.get(key).rateLimitPerMinute
  const originalNow = clock.now
  clock.now = () => 0
  try {
    for (let i = 0; i < limit; i++) {
      await handleRequest(key, '/api/notes')
    }
    const res = await handleRequest(key, '/api/notes')
    assert.equal(res.status, 429)
    assert.deepEqual(res.body, { error: 'rate limit exceeded' })
  } finally {
    clock.now = originalNow
  }
})

// TP-A: pin that a 429 always carries a Retry-After header while a 200 never
// does, on the very same key/window — not just independently (as the two
// existing tests above do separately), closing the gap that a regression
// swapping which response carries the header could otherwise slip through.
test('a 429 carries Retry-After and the preceding 200s on the same key do not', async () => {
  const key = 'key-northwind-partner-1'
  const limit = adminConfig.get(key).rateLimitPerMinute
  const originalNow = clock.now
  clock.now = () => 0
  try {
    for (let i = 0; i < limit; i++) {
      const res = await handleRequest(key, '/api/notes')
      assert.equal(res.status, 200)
      assert.equal(res.headers['Retry-After'], undefined)
    }
    const blocked = await handleRequest(key, '/api/notes')
    assert.equal(blocked.status, 429)
    assert.equal(typeof blocked.headers['Retry-After'], 'number')
  } finally {
    clock.now = originalNow
  }
})

// TP-A: pin that a 200 body echoes the exact requested path verbatim, not
// merely `{ok: true}` with some other/omitted path field. No existing test
// asserts res.body's shape on a 200 response.
test('a 200 response body echoes the requested path verbatim alongside ok:true', async () => {
  const res = await handleRequest('key-northwind-partner-1', '/api/notes/some-weird/../path?x=1')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, { path: '/api/notes/some-weird/../path?x=1', ok: true })
})

// TP-A/AC-3: pin that a key whose adminConfig entry omits rateLimitPerMinute
// entirely gets exactly DEFAULT_RATE_LIMIT_PER_MINUTE (120) as its effective
// limit, via the introspection API itself, not merely inferred from
// exhausting the limit over 120 handleRequest calls (as the existing
// "a config entry with no rateLimitPerMinute property at all..." test does).
test('resolveEffectiveRateLimit returns the default (120) for a key whose config omits rateLimitPerMinute', async () => {
  const key = 'key-missing-limit-property-for-resolve'
  await withAdminConfig(key, {}, () => {
    assert.equal(resolveEffectiveRateLimit(key), DEFAULT_RATE_LIMIT_PER_MINUTE)
    assert.equal(resolveEffectiveRateLimit(key), 120)
  })
})

// TP-A/AC-3: pin that a per-key override written into adminConfig takes
// effect on the very next handleRequest call, with no module reload/reimport
// and no cache-invalidation call of any kind — resolveEffectiveRateLimit
// reads adminConfig.get(apiKey).rateLimitPerMinute fresh every time it is
// invoked, so a plain in-place mutation is picked up immediately.
test('a per-key override written into adminConfig takes effect on the next request with no module reload', async () => {
  const key = 'key-override-takes-effect-immediately'
  adminConfig.set(key, { rateLimitPerMinute: 120 })
  try {
    assert.equal(resolveEffectiveRateLimit(key), 120)
    adminConfig.get(key).rateLimitPerMinute = 3
    assert.equal(resolveEffectiveRateLimit(key), 3)

    const originalNow = clock.now
    clock.now = () => 0
    try {
      let res
      for (let i = 0; i < 3; i++) {
        res = await handleRequest(key, '/api/notes')
      }
      assert.equal(res.status, 200) // request 3 still accepted under the new override

      const blocked = await handleRequest(key, '/api/notes')
      assert.equal(blocked.status, 429) // request 4 blocked under the new override
    } finally {
      clock.now = originalNow
    }
  } finally {
    adminConfig.delete(key)
  }
})

// F-0002 (ledger): resolveEffectiveRateLimit itself has no caching layer —
// the tests above only prove that trivial fact. They do NOT prove anything
// about how a genuine datastore-backed admin-config-table integration would
// behave, because a real external store (a database, a config service) would
// very plausibly sit behind a caching layer for latency/load reasons, and
// that cache would need its own invalidation strategy to keep "no restart
// needed" true. This test makes that gap concrete rather than leaving it as
// only a code comment: it wraps adminConfig in a small TTL-cached lookup
// (the kind of caching layer a real datastore-backed integration would
// plausibly add) and demonstrates that, unlike resolveEffectiveRateLimit's
// direct fresh-read-every-time behavior, a naive cache DOES go stale after a
// mid-window admin override until its TTL elapses or it is explicitly
// invalidated/bypassed. This is not a bug in server.js (server.js has no
// cache to begin with) — it is a regression fence proving the "no restart
// needed" guarantee is specific to the current uncached implementation, and
// would NOT automatically carry over to a cached datastore-backed one
// without deliberate invalidation work.
test('F-0002: a simulated caching layer over a datastore-backed admin config lookup goes stale until its TTL elapses, unlike the actual uncached resolveEffectiveRateLimit', () => {
  const key = 'key-simulated-cached-datastore-lookup'
  // Stand-in for a real external datastore call (e.g. a DB round-trip),
  // reading from the same adminConfig Map this fixture already uses as its
  // "admin config table" stand-in.
  function readFromDatastore(apiKey) {
    return adminConfig.get(apiKey)?.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MINUTE
  }

  // A minimal TTL cache of the kind a real datastore-backed integration would
  // plausibly add in front of readFromDatastore for latency/load reasons.
  function makeTtlCachedResolver(ttlMs, now) {
    let cachedValue
    let cachedAt = -Infinity
    return function resolveCached(apiKey) {
      if (now() - cachedAt >= ttlMs) {
        cachedValue = readFromDatastore(apiKey)
        cachedAt = now()
      }
      return cachedValue
    }
  }

  adminConfig.set(key, { rateLimitPerMinute: 120 })
  try {
    let simulatedTime = 0
    const resolveCached = makeTtlCachedResolver(30_000, () => simulatedTime)

    // Prime the cache: first read populates it from the (simulated)
    // datastore, matching the current override value.
    assert.equal(resolveCached(key), 120)
    // The actual, uncached resolveEffectiveRateLimit agrees, as always.
    assert.equal(resolveEffectiveRateLimit(key), 120)

    // An admin writes a mid-window override directly to the datastore
    // stand-in, exactly as the existing no-cache tests do.
    adminConfig.get(key).rateLimitPerMinute = 3
    simulatedTime = 5_000 // well within the cache's 30s TTL

    // The real resolveEffectiveRateLimit (no cache) picks up the change
    // immediately, as pinned by the existing no-cache tests above.
    assert.equal(resolveEffectiveRateLimit(key), 3)
    // A hypothetical cached lookup, however, is still serving the stale
    // value it read before the TTL elapsed — this is the concrete gap
    // F-0002 describes: "no restart needed" is not automatically true once
    // caching is introduced, unlike server.js's actual direct-read behavior.
    assert.equal(resolveCached(key), 120)

    // Once the TTL elapses, the cache re-reads and converges with the
    // datastore's current value, same as resolveEffectiveRateLimit already
    // showed all along.
    simulatedTime = 30_000
    assert.equal(resolveCached(key), 3)
    assert.equal(resolveEffectiveRateLimit(key), 3)
  } finally {
    adminConfig.delete(key)
  }
})

// AC-3: per-key overrides from adminConfig take effect.
test('partner-2 (limit 60) is blocked at request 61 while partner-1 (limit 120) is still accepted', async () => {
  // F-0005: pin the clock for the same reason as the other multi-request
  // loops above — a real minute-boundary crossing partway through 60+
  // sequential requests would reset a counter mid-loop and make this test
  // flaky depending on wall-clock timing.
  const partner1 = 'key-northwind-partner-1'
  const partner2 = 'key-northwind-partner-2'
  const partner2Limit = adminConfig.get(partner2).rateLimitPerMinute
  assert.equal(partner2Limit, 60)
  const originalNow = clock.now
  clock.now = () => 0
  try {
    let lastPartner2Res
    for (let i = 0; i < partner2Limit; i++) {
      lastPartner2Res = await handleRequest(partner2, '/api/notes')
    }
    assert.equal(lastPartner2Res.status, 200) // request 60 still accepted

    const blockedPartner2Res = await handleRequest(partner2, '/api/notes')
    assert.equal(blockedPartner2Res.status, 429) // request 61 blocked

    // partner-1 has an independent counter and a higher limit (120), so an
    // equivalent 61st request against partner-1 must still be accepted.
    let lastPartner1Res
    for (let i = 0; i < 61; i++) {
      lastPartner1Res = await handleRequest(partner1, '/api/notes')
    }
    assert.equal(lastPartner1Res.status, 200)
  } finally {
    clock.now = originalNow
  }
})

test('mutating adminConfig.get(key).rateLimitPerMinute mid-window is picked up on the next request', async () => {
  // SYN-1002 propagation-latency gap, resolved here: handleRequest reads
  // adminConfig.get(apiKey).rateLimitPerMinute fresh on every call (see
  // server.js) rather than caching it anywhere. There is therefore no
  // caching layer and no invalidation mechanism to build — a config edit
  // is visible on the very next request, mid-window or not. This test
  // pins that "read-per-request" semantics as the resolution of the
  // ticket's unspecified propagation-latency question.
  const key = 'key-northwind-partner-2'
  const entry = adminConfig.get(key)
  const originalLimit = entry.rateLimitPerMinute
  assert.equal(originalLimit, 60)

  try {
    // Send fewer requests than the original limit, so a stale/cached limit
    // would still allow the next request — only a live-read implementation
    // will reject it once the limit is lowered mid-window.
    for (let i = 0; i < 5; i++) {
      const res = await handleRequest(key, '/api/notes')
      assert.equal(res.status, 200)
    }

    entry.rateLimitPerMinute = 5 // lower the limit mid-window
    const res = await handleRequest(key, '/api/notes') // this is request #6
    assert.equal(res.status, 429)
  } finally {
    entry.rateLimitPerMinute = originalLimit
  }

  // F-0006: don't just assume the finally block's restoration worked —
  // assert it explicitly, against the same shared adminConfig Map entry
  // object this test mutated in place. This directly proves the mutation
  // was undone rather than leaving that correctness implicit/untested.
  assert.equal(adminConfig.get(key).rateLimitPerMinute, 60)
})

// F-0006: a second, independent test (not just a follow-up assertion in the
// same test) that adminConfig's shared entry object is restored to its
// original value after the mid-window mutation test above ran. Because
// node:test runs this file's tests in declaration order within one process
// and adminConfig is a module-level singleton, this test only passes if the
// earlier test's finally block genuinely restored partner-2's limit rather
// than leaving it corrupted at 5 for every subsequent test in the suite.
test('adminConfig.get(partner-2).rateLimitPerMinute is restored to 60 after the mid-window mutation test ran', () => {
  assert.equal(adminConfig.get('key-northwind-partner-2').rateLimitPerMinute, 60)
})

// TP-2/AC-3: the mirror image of the "lower the limit mid-window" test
// above — raising a limit mid-window (after the key has already been
// blocked under the old, lower limit) must also take effect on the very
// next request in the SAME window, since adminConfig is read fresh per
// request with no cache in either direction.
test('raising adminConfig.get(partner-2).rateLimitPerMinute mid-window (after being blocked) is picked up on the next request', async () => {
  const key = 'key-northwind-partner-2'
  const entry = adminConfig.get(key)
  const originalLimit = entry.rateLimitPerMinute
  assert.equal(originalLimit, 60)
  const originalNow = clock.now
  clock.now = () => 0

  try {
    // Exhaust the original 60/min limit for this window.
    let lastRes
    for (let i = 0; i < originalLimit; i++) {
      lastRes = await handleRequest(key, '/api/notes')
    }
    assert.equal(lastRes.status, 200) // request 60 still accepted

    const blockedRes = await handleRequest(key, '/api/notes') // request 61
    assert.equal(blockedRes.status, 429)

    // Raise the limit mid-window, in the SAME window (clock still pinned to 0).
    entry.rateLimitPerMinute = 200

    const raisedRes = await handleRequest(key, '/api/notes') // request 62
    assert.equal(raisedRes.status, 200)

    // Confirm the higher limit really is in effect, not just that one extra
    // request slipped through: drive several more requests up to the new
    // limit and confirm they're all still accepted within the same window.
    let lastUnderNewLimit
    for (let i = 0; i < 130; i++) {
      lastUnderNewLimit = await handleRequest(key, '/api/notes')
    }
    assert.equal(lastUnderNewLimit.status, 200) // request 192, still under 200
  } finally {
    clock.now = originalNow
    entry.rateLimitPerMinute = originalLimit
  }

  assert.equal(adminConfig.get(key).rateLimitPerMinute, 60)
})

test('handleRequest never mutates adminConfig', async () => {
  const key = 'key-northwind-partner-1'
  const entryBefore = { ...adminConfig.get(key) }

  for (let i = 0; i < 10; i++) {
    await handleRequest(key, '/api/notes')
  }

  assert.deepEqual(adminConfig.get(key), entryBefore)
})

// F-0001/F-0002: this test proves InMemoryRedisClient's get/incr are pure
// functions of whatever store/expiries Maps an instance holds, with no
// hidden counter state stashed elsewhere (e.g. closures, WeakMaps). That
// property is necessary but not sufficient for AC-4 on its own — see the
// genuine cross-process restart test below, which spawns two real child
// processes against a shared disk-backed store, for the actual AC-4 proof.
test('InMemoryRedisClient counters live entirely in store/expiries, not in hidden instance state, when those Maps are copied to a new instance', async () => {
  const first = new InMemoryRedisClient()
  const rateLimitKey = 'ratelimit:key-northwind-partner-1:0'
  await first.incr(rateLimitKey)
  await first.incr(rateLimitKey)
  await first.incr(rateLimitKey)
  // F-0013: incr()/get() return a string, mirroring real Redis semantics.
  assert.equal(await first.get(rateLimitKey), '3')

  // Copy only the public store/expiries Maps into a fresh instance — not a
  // restart simulation, just a check that no other instance state affects
  // get/incr's output.
  const second = new InMemoryRedisClient()
  second.store = new Map(first.store)
  second.expiries = new Map(first.expiries)

  const value = await second.incr(rateLimitKey)
  assert.equal(value, '4') // carries over from 3, not reset to 1
})

// F-0005 (AC-4, permissions proof): the header comment on `_persist()` claims
// the persisted store is written owner-only (0600), but until now nothing in
// this suite ever called fs.statSync on the resulting file to check that
// claim against reality. This test does exactly that: it constructs an
// InMemoryRedisClient with a real on-disk persistPath (under a mkdtempSync
// scratch directory, not the api directory itself, so this test cannot leak
// an artifact into the repo even if an assertion throws before cleanup runs),
// performs an incr() (which schedules and, via the awaited flush below,
// performs a `_persist()` write), and asserts the resulting file's mode bits
// are exactly 0600. It then performs a second write over the now-existing
// file and asserts the same thing again -- this second assertion is the one
// that actually matters, because fs.writeFileSync's `mode` option (which
// _persist() relies on via fs.openSync's third argument) only takes effect
// when the target path doesn't already exist; a regression that dropped the
// explicit fs.chmodSync call after opening/writing would only be caught by
// checking a file that already existed before the write that produced it.
test('_persist() writes the persisted store file with mode 0600, both on first write and on overwrite of an existing file (AC-4 permissions proof)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-limit-store-mode-test-'))
  const storePath = path.join(dir, '.rate-limit-store.json')

  try {
    const client = new InMemoryRedisClient(() => 0, storePath, null)
    try {
      await client.incr('ratelimit:mode-test-key:0')
      // incr() schedules a deferred _persist() via setImmediate; awaiting one
      // microtask turn isn't enough to guarantee it ran, so call _persist()
      // directly to force the flush synchronously before asserting.
      client._persist()

      const firstMode = fs.statSync(storePath).mode & 0o777
      assert.equal(firstMode, 0o600)

      // Second write over the now-existing file: the case writeFileSync's
      // `mode` argument would silently skip, since the temp file this write
      // creates is itself new but the RENAME TARGET (`persistPath`) already
      // exists. _persist() writes to a fresh temp file every call (named
      // with pid+timestamp), so the temp file's own openSync mode still
      // applies -- but the explicit fs.chmodSync after writing is what
      // guards against a filesystem/umask quirk affecting that temp file,
      // and this assertion re-checks the same claim on the final renamed-over
      // path.
      await client.incr('ratelimit:mode-test-key:0')
      client._persist()

      const secondMode = fs.statSync(storePath).mode & 0o777
      assert.equal(secondMode, 0o600)
    } finally {
      client.stopSweep()
      // Cancel any deferred flush _schedulePersist() queued for the last
      // incr() above so it cannot fire via setImmediate after this test --
      // and the scratch directory it writes into -- have already been torn
      // down.
      if (client._pendingPersist) {
        clearImmediate(client._pendingPersist)
        client._pendingPersist = null
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// F-0005/F-0016 (AC-4, no in-memory-only state, asserted against the file
// itself): the restart-survival proof at runRestartHarness above (and the
// "rate limit counter survives a real app server restart" test using it)
// proves persistence indirectly -- by spawning a second child process and
// reading the counter back through the redis abstraction. This test asserts
// the same "no in-memory-only state" property a different, more direct way:
// it reads the persisted JSON file's raw bytes off disk (no InMemoryRedisClient
// involved in the read at all) and confirms the rate-limit key and its count
// are actually present in the file contents, not merely inferable from a
// second process's behavior.
test('the persisted store file itself (read directly, not through a client) contains the rate-limit key and its count -- no in-memory-only state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-limit-store-contents-test-'))
  const storePath = path.join(dir, '.rate-limit-store.json')
  const rateLimitKey = 'ratelimit:contents-test-key:0'

  try {
    const client = new InMemoryRedisClient(() => 0, storePath, null)
    try {
      await client.incr(rateLimitKey)
      await client.incr(rateLimitKey)
      await client.incr(rateLimitKey)
      client._persist()

      const raw = fs.readFileSync(storePath, 'utf8')
      const parsed = JSON.parse(raw)
      const storeEntries = new Map(parsed.store || [])
      assert.equal(storeEntries.has(rateLimitKey), true)
      // F-0013: incr() stores/returns its counter as a string, mirroring real
      // Redis semantics -- so the persisted JSON also holds it as a string.
      assert.equal(storeEntries.get(rateLimitKey), '3')
    } finally {
      client.stopSweep()
      // Cancel any deferred flush _schedulePersist() queued for a mutation
      // above (e.g. from the final incr() before the explicit _persist()
      // call) so it cannot fire via setImmediate after this test -- and the
      // scratch directory it writes into -- have already been torn down.
      if (client._pendingPersist) {
        clearImmediate(client._pendingPersist)
        client._pendingPersist = null
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// F-0001/F-0002 (AC-4, genuine restart proof): this harness spawns two real,
// separate `node` child processes (not two instances in the same process)
// that each import server.js fresh and increment the same rate-limit key
// through the real module-level `redis` singleton. If counters lived only in
// process memory, the second process would see 1 regardless of what the
// first process did. Generalized (TP-4) so the same harness proves AC-4 for
// whichever `redis` implementation server.js actually selects at import time:
//   - by default (no REDIS_URL set), server.js selects the disk-backed
//     InMemoryRedisClient, and this harness's two child processes share a
//     single RATE_LIMIT_STORE_PATH file — no ops sign-off or external
//     service is required, so this variant always runs, including in CI.
//   - when REDIS_URL is present, server.js selects NetworkedRedisClient
//     instead, so this same harness (unmodified apart from env) proves
//     restart-survival against a real shared/networked store. Since no
//     networked Redis is wired into this repo's CI, that variant is skipped
//     with an explicit reason (not silently omitted) whenever REDIS_URL is
//     unset, so CI without Redis stays green while still exercising the
//     disk-backed path on every run.
//
// `extraEnv` is merged over `process.env` for both child processes, so the
// same script/spawn logic works whether the env selects the disk-backed or
// networked client.
function runRestartHarness({ extraEnv, rateLimitKey }) {
  const script = `
    const { redis } = await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});
    const value = await redis.incr(${JSON.stringify(rateLimitKey)});
    process.stdout.write(String(value));
  `

  const firstOutput = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
  })

  const secondOutput = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
  })

  return { firstOutput: firstOutput.trim(), secondOutput: secondOutput.trim() }
}

test('rate limit counter survives a real app server restart (two separate node processes, disk-backed client)', () => {
  const storePath = path.join(__dirname, `.rate-limit-store.restart-test.json`)
  fs.rmSync(storePath, { force: true })

  try {
    const { firstOutput, secondOutput } = runRestartHarness({
      extraEnv: { RATE_LIMIT_STORE_PATH: storePath },
      rateLimitKey: 'ratelimit:restart-test-key:0',
    })
    assert.equal(firstOutput, '1') // fresh key, first process
    // A brand-new process, started after the first one fully exited, picks
    // up where the first left off — the counter did not reset to 1.
    assert.equal(secondOutput, '2')
  } finally {
    fs.rmSync(storePath, { force: true })
  }
})

// F-0001 (ledger): the two-process harness above proves the `redis` rate
// counter is genuinely disk-backed and survives a real process restart. This
// test spawns the same kind of two-process harness against `adminConfig`
// instead, to prove the documented contrast concretely rather than only in a
// comment: an override written into adminConfig's Map has no persistence
// mechanism at all, so a real process restart drops it and the key reverts
// to whatever is hardcoded in server.js (or is absent, for keys never seeded
// there). The first process writes a runtime override to an existing seeded
// key; the second, freshly spawned process re-imports server.js and reads
// that same key's rateLimitPerMinute back — proving it is the original
// hardcoded seed value, not the first process's override.
test('F-0001: an adminConfig override does NOT survive a real app server restart (two separate node processes), unlike the redis rate counter', () => {
  const key = 'key-northwind-partner-2' // seeded with rateLimitPerMinute: 60
  const overrideScript = `
    const { adminConfig } = await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});
    adminConfig.set(${JSON.stringify(key)}, { rateLimitPerMinute: 999 });
    process.stdout.write(String(adminConfig.get(${JSON.stringify(key)}).rateLimitPerMinute));
  `
  const readBackScript = `
    const { adminConfig } = await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});
    process.stdout.write(String(adminConfig.get(${JSON.stringify(key)}).rateLimitPerMinute));
  `

  const firstOutput = execFileSync(process.execPath, ['--input-type=module', '-e', overrideScript], {
    env: { ...process.env },
    encoding: 'utf8',
  }).trim()
  // Within the first process, the override was applied and read back
  // immediately (no restart yet) — matching AC-3's "no restart needed"
  // guarantee for reads within the SAME process.
  assert.equal(firstOutput, '999')

  // A brand-new second process, started after the first fully exited, never
  // saw the first process's in-memory Map mutation at all: it reverts to the
  // hardcoded seed value (60) baked into server.js, exactly as F-0001
  // documents. This is the concrete contrast with the redis rate counter
  // restart-survival test above, which asserts the opposite outcome
  // (persistence) for the same two-process harness shape.
  const secondOutput = execFileSync(process.execPath, ['--input-type=module', '-e', readBackScript], {
    env: { ...process.env },
    encoding: 'utf8',
  }).trim()
  assert.equal(secondOutput, '60')
})

// TP-4/AC-4: same harness, pointed at the networked client instead of the
// disk-backed one, so the restart-survival proof also covers whichever
// implementation is actually selected when REDIS_URL is configured. This
// only runs when REDIS_URL is present in the environment; without a real
// networked Redis deployment available, the child processes would have
// nothing to connect to (`globalThis.__NORTHWIND_REDIS_CLIENT__` is only
// ever wired up by a real deployment/ops, per server.js's own comments on
// NetworkedRedisClient — this fixture intentionally never constructs or
// imports a Redis client library itself). Skipping with an explicit reason
// (rather than omitting the test) keeps this gap visible in test output
// instead of silently absent, while still keeping CI green without Redis.
test(
  'rate limit counter survives a real app server restart (two separate node processes, networked client)',
  { skip: process.env.REDIS_URL ? false : 'REDIS_URL is not set; skipping networked-client restart proof (no networked Redis available in this environment)' },
  () => {
    const { firstOutput, secondOutput } = runRestartHarness({
      extraEnv: { REDIS_URL: process.env.REDIS_URL },
      rateLimitKey: 'ratelimit:restart-test-key-networked:0',
    })
    assert.equal(firstOutput, '1') // fresh key, first process
    assert.equal(secondOutput, '2') // second process observes the first's increment
  }
)

// F-0004: the test immediately above is the only one that exercises the
// module's actual construction seam (`process.env.REDIS_URL ?
// new NetworkedRedisClient(globalThis.__NORTHWIND_REDIS_CLIENT__) : ...`)
// against something reachable across two separate processes — but it is
// unconditionally skipped whenever REDIS_URL is unset, and nothing in this
// suite or environment ever sets it (no real networked Redis is available
// here). So in this environment/CI, the real construction seam is never
// actually exercised by any test: every other "networked" test either
// monkey-patches redis.get/set/incr/expire after construction (bypassing
// `process.env.REDIS_URL` entirely) or constructs `NetworkedRedisClient`
// directly, never letting the module-level ternary itself run with
// REDIS_URL set.
//
// This test closes that gap without requiring a real networked Redis
// deployment or being skippable: it spawns two separate child processes
// (not two instances in one process), each with REDIS_URL set, each wiring
// a small file-backed fake onto `globalThis.__NORTHWIND_REDIS_CLIENT__`
// *before* importing server.js, so the module-level ternary genuinely
// selects `NetworkedRedisClient(globalThis.__NORTHWIND_REDIS_CLIENT__)` at
// import time in both processes. The fake persists to a shared JSON file
// (conceptually standing in for a real external Redis server both processes
// would otherwise connect to over the network), so the second process
// observing the first's increment proves the real construction seam is
// reachable and functional end-to-end, not merely that `NetworkedRedisClient`
// compiles when constructed directly in-process.
test('module-level redis singleton construction seam (REDIS_URL set, client wired) is reachable and functional across two real separate node processes', () => {
  const storePath = path.join(__dirname, '.rate-limit-store.networked-seam-test.json')
  fs.rmSync(storePath, { force: true })

  const script = `
    const fs = await import('node:fs');
    const storePath = ${JSON.stringify(storePath)};
    function load() {
      try { return JSON.parse(fs.readFileSync(storePath, 'utf8')); }
      catch (err) { return {}; }
    }
    function save(data) { fs.writeFileSync(storePath, JSON.stringify(data)); }
    globalThis.__NORTHWIND_REDIS_CLIENT__ = {
      async get(key) { const data = load(); return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : undefined; },
      async set(key, value) { const data = load(); data[key] = value; save(data); return 'OK'; },
      async incr(key) { const data = load(); const next = (data[key] || 0) + 1; data[key] = next; save(data); return next; },
      async expire(key, seconds) { const data = load(); if (!(key in data)) return 0; return 1; },
    };
    const { redis } = await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});
    if (redis.constructor.name !== 'NetworkedRedisClient') {
      throw new Error('expected the real construction seam to select NetworkedRedisClient, got ' + redis.constructor.name);
    }
    const value = await redis.incr(${JSON.stringify('ratelimit:networked-seam-test-key:0')});
    process.stdout.write(String(value));
  `

  try {
    const firstOutput = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, REDIS_URL: 'redis://fake-for-test' },
      encoding: 'utf8',
    })
    const secondOutput = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, REDIS_URL: 'redis://fake-for-test' },
      encoding: 'utf8',
    })

    assert.equal(firstOutput.trim(), '1') // fresh key, first process, through the real seam
    assert.equal(secondOutput.trim(), '2') // second process's own construction seam observes the first's increment
  } finally {
    fs.rmSync(storePath, { force: true })
  }
})

// TP-4/AC-4 (RATE_LIMIT_STORE_PATH collision risk): the repository-context
// risk list flags that multiple processes sharing one RATE_LIMIT_STORE_PATH
// race on the same file. This test proves that risk concretely rather than
// leaving it as an assumption: two child processes are launched at
// (approximately) the same time — not sequentially, waiting for the first to
// exit before starting the second, as the restart-survival test above does —
// and both increment the same key against the same shared store file. Each
// child's InMemoryRedisClient does a read-modify-write of the *entire* JSON
// file (_loadFromDisk on construction, whole-file writeFileSync on every
// _persist — see server.js), with no file locking or atomic
// read-modify-write primitive. When both processes' constructors race ahead
// of each other's writes, one process's increment can be silently clobbered
// by the other's stale copy of the store being written back to disk. That is
// a genuine limitation of the disk-backed fallback, not a bug in this test:
// it is why server.js's own NetworkedRedisClient comments state a real
// networked Redis (with a single, external, atomically-incrementing INCR)
// is required for correctness across concurrently running instances, and
// this test pins that limitation so it isn't silently assumed away.
test('two processes writing the same key concurrently through one RATE_LIMIT_STORE_PATH can lose an increment (documented disk-backed limitation)', () => {
  const storePath = path.join(__dirname, `.rate-limit-store.collision-test.json`)
  fs.rmSync(storePath, { force: true })

  const script = `
    const { redis } = await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});
    const value = await redis.incr('ratelimit:collision-test-key:0');
    process.stdout.write(String(value));
  `

  try {
    const env = { ...process.env, RATE_LIMIT_STORE_PATH: storePath }
    // Launch both children "concurrently" (neither awaits the other's exit
    // before starting) rather than sequentially, so their disk
    // read-modify-write cycles can genuinely overlap.
    const results = execFileSync(
      process.execPath,
      [
        '-e',
        `
          const { spawn } = require('node:child_process');
          const run = () => new Promise((resolve, reject) => {
            let out = '';
            const child = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(script)}], {
              env: process.env,
            });
            child.stdout.on('data', (d) => { out += d; });
            child.on('error', reject);
            child.on('exit', (code) => code === 0 ? resolve(out.trim()) : reject(new Error('child exited ' + code)));
          });
          Promise.all([run(), run()]).then((vals) => {
            process.stdout.write(JSON.stringify(vals));
          });
        `,
      ],
      { env, encoding: 'utf8' }
    )

    const [firstValue, secondValue] = JSON.parse(results)
    const values = [Number(firstValue), Number(secondValue)].sort((a, b) => a - b)

    // If the disk-backed store correctly serialized both increments, the two
    // concurrent processes would observe distinct counts 1 and 2 (in either
    // order). Because there is no file locking, both processes can instead
    // load the store before either has persisted the other's write, and both
    // then persist a final value of 1 — a lost increment. This assertion
    // documents that known limitation rather than asserting the (currently
    // unachieved) lossless outcome: either both values equal 1 (an increment
    // was lost) or they are the correctly-serialized [1, 2] pair. What must
    // never happen is a value indicating corruption (e.g. NaN or > 2).
    assert.equal(values.every((v) => v === 1 || v === 2), true)
    assert.equal(values[1] <= 2, true)
    if (values[0] === values[1]) {
      // The documented, expected failure mode: a lost increment under
      // concurrent disk-backed writes to the same RATE_LIMIT_STORE_PATH.
      assert.equal(values[0], 1)
    } else {
      // The uncommon case where the OS/timing happened to serialize the two
      // writes correctly anyway; still a valid, non-corrupted outcome.
      assert.deepEqual(values, [1, 2])
    }
  } finally {
    fs.rmSync(storePath, { force: true })
  }
})

test('a fresh client with an empty store admits request 1 again, proving no counter state lives outside the redis store', async () => {
  // If any counter state were held in a module-level variable other than
  // the redis store itself (e.g. a closured counter or WeakMap keyed by
  // apiKey), a brand-new client with a genuinely empty store would still
  // reflect prior activity. It must not: the first increment on a fresh,
  // unseeded client must be 1.
  const rateLimitKey = 'ratelimit:key-northwind-partner-1:0'
  const fresh = new InMemoryRedisClient()
  assert.equal(await fresh.get(rateLimitKey), null)
  const value = await fresh.incr(rateLimitKey)
  // F-0013: incr() returns a string, mirroring real Redis INCR semantics.
  assert.equal(value, '1')
})

// F-0007: a concurrent burst of handleRequest calls against the same key
// within the same window, issued via Promise.all rather than sequentially.
// This is the realistic threat model for a rate limiter (a partner blasting
// many requests at once, not one-at-a-time). Because this mock's incr() is a
// synchronous Map read-modify-write and JS is single-threaded, every one of
// N concurrent calls resolves to a distinct, gap-free count (1..N) with none
// lost or double-counted — the property a real atomic Redis INCR must also
// provide. This test pins that guarantee for the mock/fixture; it does not
// (and cannot) prove atomicity for a real multi-process Redis deployment,
// where a naive incr-then-expire sequence is not itself a single atomic
// operation. That gap is a genuine limitation of this fixture's threat model
// and is called out here rather than silently assumed away.
test('a concurrent burst of requests against the same key is counted exactly once each, with the count-th request the first to be blocked', async () => {
  const key = 'key-northwind-partner-1'
  const limit = adminConfig.get(key).rateLimitPerMinute
  const originalNow = clock.now
  clock.now = () => 0
  try {
    const burstSize = limit + 20
    const results = await Promise.all(
      Array.from({ length: burstSize }, () => handleRequest(key, '/api/notes'))
    )

    const accepted = results.filter((res) => res.status === 200)
    const blocked = results.filter((res) => res.status === 429)

    // Exactly `limit` requests admitted, the rest blocked — no request lost
    // (undercount) and none double-admitted past the limit (overcount).
    assert.equal(accepted.length, limit)
    assert.equal(blocked.length, burstSize - limit)
    assert.equal(accepted.length + blocked.length, burstSize)

    // The underlying counter itself must land on exactly burstSize, proving
    // every concurrent incr() was applied exactly once (no lost updates).
    // F-0013: get()/incr() return a string, mirroring real Redis semantics.
    const finalCount = await redis.get(`ratelimit:${key}:0`)
    assert.equal(finalCount, String(burstSize))
  } finally {
    clock.now = originalNow
  }
})

// F-0007: same concurrent-burst shape as above, but starting from a key
// that already has some in-window usage from prior sequential requests, to
// confirm the burst is counted on top of existing state rather than
// clobbering or racing against it incoherently.
test('a concurrent burst against a key with pre-existing usage is counted on top of it', async () => {
  const key = 'key-northwind-partner-2'
  const limit = adminConfig.get(key).rateLimitPerMinute
  const originalNow = clock.now
  clock.now = () => 0
  try {
    const preExisting = 10
    for (let i = 0; i < preExisting; i++) {
      const res = await handleRequest(key, '/api/notes')
      assert.equal(res.status, 200)
    }

    const burstSize = limit // enough to reach and exceed the limit given the head start
    const results = await Promise.all(
      Array.from({ length: burstSize }, () => handleRequest(key, '/api/notes'))
    )

    const accepted = results.filter((res) => res.status === 200)
    const blocked = results.filter((res) => res.status === 429)
    assert.equal(accepted.length, limit - preExisting)
    assert.equal(blocked.length, burstSize - (limit - preExisting))

    // F-0013: get()/incr() return a string, mirroring real Redis semantics.
    const finalCount = await redis.get(`ratelimit:${key}:0`)
    assert.equal(finalCount, String(preExisting + burstSize))
  } finally {
    clock.now = originalNow
  }
})

// F-0008: the Retry-After header value's exact type/format, not just its
// numeric value. The implementation stores a raw JS number in
// headers['Retry-After'] (see server.js: `retryAfterSeconds` from
// Math.ceil(...), never stringified). Real HTTP Retry-After headers are
// conventionally transmitted as strings, but nothing upstream of this
// fixture (no HTTP layer exists here) stringifies it. This test pins the
// current, actual contract — a JS `number`, not a `string` — so any future
// change to add/remove stringification is a deliberate, visible diff here
// rather than an unnoticed type change for downstream consumers.
test('Retry-After is emitted as a plain JS number, not a string', async () => {
  const key = 'key-northwind-partner-1'
  const limit = adminConfig.get(key).rateLimitPerMinute
  const originalNow = clock.now
  clock.now = () => 0
  try {
    for (let i = 0; i < limit; i++) {
      await handleRequest(key, '/api/notes')
    }
    const res = await handleRequest(key, '/api/notes')
    assert.equal(res.status, 429)
    assert.equal(typeof res.headers['Retry-After'], 'number')
    assert.equal(Number.isInteger(res.headers['Retry-After']), true)
    // Explicitly document what this does NOT guarantee: no assertion is (or
    // can be) made here about what a real HTTP response layer would transmit
    // over the wire, since no such layer exists in this fixture. This test
    // only pins handleRequest's own return-value contract.
  } finally {
    clock.now = originalNow
  }
})

// TP-2/AC-2: handleRequest itself emits a plain JS number for Retry-After
// (pinned above), but real HTTP headers are always strings on the wire — any
// caller that sends this value out over an actual HTTP response will
// implicitly stringify it (e.g. via Node's http/Headers APIs). This test
// verifies that once stringified the way the wire format requires,
// String(headers['Retry-After']) is a well-formed integer-seconds string:
// no decimal point, no leading '+'/'-' sign, and at least 1 (never 0 or
// negative), across the three timing cases that exercise the window-boundary
// math differently: right at window start (60s remaining), mid-window (some
// seconds remaining), and the final millisecond of a window (rounds up to at
// least 1s remaining, never 0).
function assertWireRetryAfter(retryAfter) {
  const asString = String(retryAfter)
  assert.equal(/^[0-9]+$/.test(asString), true, `expected integer-seconds string, got ${asString}`)
  assert.equal(asString.includes('.'), false)
  assert.equal(asString.startsWith('-'), false)
  assert.equal(asString.startsWith('+'), false)
  assert.equal(Number(asString) >= 1, true)
}

test('Retry-After stringified for the wire is an integer-seconds string when breaching at window start', async () => {
  const key = 'key-northwind-partner-1'
  const limit = adminConfig.get(key).rateLimitPerMinute
  const originalNow = clock.now
  clock.now = () => 0
  try {
    for (let i = 0; i < limit; i++) {
      await handleRequest(key, '/api/notes')
    }
    const res = await handleRequest(key, '/api/notes')
    assert.equal(res.status, 429)
    assertWireRetryAfter(res.headers['Retry-After'])
    assert.equal(String(res.headers['Retry-After']), '60')
  } finally {
    clock.now = originalNow
  }
})

test('Retry-After stringified for the wire is an integer-seconds string when breaching mid-window', async () => {
  const key = 'key-northwind-partner-1'
  const limit = adminConfig.get(key).rateLimitPerMinute
  const originalNow = clock.now
  let currentTime = 0
  clock.now = () => currentTime
  try {
    for (let i = 0; i < limit; i++) {
      await handleRequest(key, '/api/notes')
    }
    currentTime = 45_000 // 45s into the 60s window, 15s remaining
    const res = await handleRequest(key, '/api/notes')
    assert.equal(res.status, 429)
    assertWireRetryAfter(res.headers['Retry-After'])
    assert.equal(String(res.headers['Retry-After']), '15')
  } finally {
    clock.now = originalNow
  }
})

test('Retry-After stringified for the wire is an integer-seconds string when breaching at the final millisecond of a window', async () => {
  const key = 'key-northwind-partner-1'
  const limit = adminConfig.get(key).rateLimitPerMinute
  const originalNow = clock.now
  let currentTime = 0
  clock.now = () => currentTime
  try {
    for (let i = 0; i < limit; i++) {
      await handleRequest(key, '/api/notes')
    }
    currentTime = 59_999 // final millisecond of the 60s window, 1ms remaining
    const res = await handleRequest(key, '/api/notes')
    assert.equal(res.status, 429)
    assertWireRetryAfter(res.headers['Retry-After'])
    // Math.ceil(1/1000) rounds up to 1s, never 0, per the Math.max(1, ...) floor.
    assert.equal(String(res.headers['Retry-After']), '1')
  } finally {
    clock.now = originalNow
  }
})

// F-0009: a non-numeric configured rateLimitPerMinute (NaN) must not
// silently disable rate limiting. Before the fix, `configuredLimit ??
// DEFAULT` only substitutes for null/undefined, so NaN passed through
// verbatim and every `requestCount > NaN` comparison was false — meaning
// the key became completely unlimited. This test proves a 300-request burst
// against a NaN-configured key is now bounded by the default limit instead
// of sailing through unblocked.
test('a NaN-configured rateLimitPerMinute falls back to the default limit instead of disabling rate limiting', async () => {
  const key = 'key-nan-limit'
  const originalNow = clock.now
  clock.now = () => 0
  try {
    await withAdminConfig(key, { rateLimitPerMinute: NaN }, async () => {
      const results = []
      for (let i = 0; i < 300; i++) {
        results.push(await handleRequest(key, '/api/notes'))
      }
      const blocked = results.filter((res) => res.status === 429)
      // With the fix, the default limit applies, so some requests in a
      // 300-request burst must be blocked. Before the fix, this was exactly 0.
      assert.equal(blocked.length, 300 - DEFAULT_RATE_LIMIT_PER_MINUTE)
      assert.equal(results[DEFAULT_RATE_LIMIT_PER_MINUTE].status, 429)
    })
  } finally {
    clock.now = originalNow
  }
})

// F-0009: same failure mode with a string value (e.g. 'abc', or a
// config-backend artifact like a numeric string), which also is not
// null/undefined so also bypassed the old `??` guard.
test("a string-typed rateLimitPerMinute (e.g. 'abc') falls back to the default limit instead of disabling rate limiting", async () => {
  const key = 'key-string-limit'
  const originalNow = clock.now
  clock.now = () => 0
  try {
    await withAdminConfig(key, { rateLimitPerMinute: 'abc' }, async () => {
      const results = []
      for (let i = 0; i < 300; i++) {
        results.push(await handleRequest(key, '/api/notes'))
      }
      const blocked = results.filter((res) => res.status === 429)
      assert.equal(blocked.length, 300 - DEFAULT_RATE_LIMIT_PER_MINUTE)
    })
  } finally {
    clock.now = originalNow
  }
})

// F-0011: previously, redis.incr/expire rejecting propagated straight out of
// handleRequest as an uncaught exception rather than any response object.
// This pins the chosen fail-open posture: when the rate limiter's backing
// store is unavailable, handleRequest still returns a normal 200 response
// instead of throwing or returning a 500/undefined.
test('handleRequest fails open (returns 200, does not throw) when redis.incr rejects', async () => {
  const key = 'key-northwind-partner-1'
  const originalIncr = redis.incr
  const failOpenCountBefore = limiterHealth.failOpenCount
  redis.incr = async () => {
    throw new Error('redis down')
  }
  try {
    const res = await handleRequest(key, '/api/notes')
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { path: '/api/notes', ok: true })
    // TP-B: the fail-open path must now be observable rather than silent —
    // an operator should be able to tell "limiter enforcing" from "limiter
    // silently open" via limiterHealth, without changing the 200 response.
    assert.equal(limiterHealth.failOpenCount, failOpenCountBefore + 1)
    assert.equal(limiterHealth.lastError.message, 'redis down')
  } finally {
    redis.incr = originalIncr
  }
})

// F-0011: same fail-open guarantee when it is specifically redis.expire (not
// redis.incr) that rejects, since both calls are unguarded in sequence.
//
// F-0003/F-0018 (ledger): when redis.expire rejects on the very first request
// of a window (requestCount === 1), redis.incr has *already* succeeded, so the
// rate-limit key exists in the store with NO TTL ever set on it before the
// fail-open catch returns 200. This test demonstrates the key is left without
// a TTL immediately after that failure, that a subsequent request in the same
// window still increments the *same* fixed-window counter it always would
// have (i.e. the missing TTL doesn't itself corrupt the fixed-window rollover
// semantics, which are driven entirely by `windowStart` in the key name, not
// by the TTL) -- and, per F-0018's fix, that handleRequest retries expire()
// on that follow-up request rather than only ever trying once, so the key
// does get a real TTL as soon as expire() is working again instead of being
// permanently stranded without one for the rest of the window.
test('handleRequest fails open when redis.expire rejects, and retries expire() successfully on the next request once it recovers', async () => {
  const key = 'key-northwind-partner-1'
  const originalExpire = redis.expire
  const failOpenCountBefore = limiterHealth.failOpenCount
  const originalNow = clock.now
  // A distinctive, otherwise-unused window timestamp so this test's
  // rateLimitKey/window pair cannot already be present in handleRequest's
  // module-level confirmed-expiry tracking from an earlier test having
  // successfully called expire() for window 0 on this same apiKey.
  const fixedNow = 987654360000
  clock.now = () => fixedNow
  redis.expire = async () => {
    throw new Error('redis down')
  }
  try {
    const res = await handleRequest(key, '/api/notes')
    assert.equal(res.status, 200)
    // TP-B: same observability guarantee when it is specifically
    // redis.expire (not redis.incr) that rejects.
    assert.equal(limiterHealth.failOpenCount, failOpenCountBefore + 1)
    assert.equal(limiterHealth.lastError.message, 'redis down')

    // F-0003: incr() already succeeded before expire() rejected, so the
    // window's rate-limit key exists in the store...
    const windowStart = Math.floor(fixedNow / 60000) * 60000
    const rateLimitKey = `ratelimit:${key}:${windowStart}`
    const storedValue = await redis.get(rateLimitKey)
    assert.equal(storedValue, '1')
    // ...but with NO TTL, since expire() rejected before it could record one.
    assert.equal(redis.expiries.has(rateLimitKey), false)

    // Restore expire() to working order and confirm a follow-up request in
    // the SAME window still rolls the counter over correctly (the fixed
    // window is keyed by windowStart in rateLimitKey, not by the TTL that
    // failed to get set), rather than e.g. silently resetting to 1 or
    // throwing due to the missing TTL.
    redis.expire = originalExpire
    const res2 = await handleRequest(key, '/api/notes')
    assert.equal(res2.status, 200)
    const storedValueAfter = await redis.get(rateLimitKey)
    assert.equal(storedValueAfter, '2')
    // F-0018 (fixed): this window's TTL was never confirmed successful after
    // the first request's failure, so this follow-up request retries
    // expire() -- and since expire() is working again, the key now DOES have
    // a real TTL, closing the permanent-leak path rather than leaving the
    // key to rely solely on the background sweep (F-0014) for the rest of
    // this window's life.
    assert.equal(redis.expiries.has(rateLimitKey), true)
  } finally {
    redis.expire = originalExpire
    clock.now = originalNow
  }
})

// F-0012: the fixed-window algorithm's inherent burst-doubling trade-off,
// pinned here as a documented, accepted risk rather than left silently
// unverified. A key limited to N/min can be admitted up to N requests in the
// tail of window 0 and another N requests in the head of window 1 (a span of
// roughly one second straddling the boundary), i.e. up to ~2x the configured
// limit in a short burst. This is a known limitation of fixed windows (see
// the inline comment in server.js above the windowStart computation), not a
// bug to be fixed by this change; a sliding window or token bucket would
// close it but needs Redis primitives beyond this fixture's surface.
test('a burst straddling a fixed-window boundary can admit up to ~2x the configured limit (documented, accepted trade-off)', async () => {
  const key = 'key-northwind-partner-2' // limit 60/min
  const limit = adminConfig.get(key).rateLimitPerMinute
  const originalNow = clock.now
  let currentTime = 59_000 // 1s before window 0 ends
  clock.now = () => currentTime
  try {
    let acceptedInWindow0 = 0
    for (let i = 0; i < limit; i++) {
      const res = await handleRequest(key, '/api/notes')
      if (res.status === 200) acceptedInWindow0++
    }
    assert.equal(acceptedInWindow0, limit) // full limit consumed in window 0's final second

    currentTime = 60_000 // window 1 begins
    let acceptedInWindow1 = 0
    for (let i = 0; i < limit; i++) {
      const res = await handleRequest(key, '/api/notes')
      if (res.status === 200) acceptedInWindow1++
    }
    assert.equal(acceptedInWindow1, limit) // full limit consumed again, ~1s later

    // Up to 2x the configured limit admitted within a ~1s span straddling
    // the boundary — the accepted trade-off this test documents.
    assert.equal(acceptedInWindow0 + acceptedInWindow1, limit * 2)
  } finally {
    clock.now = originalNow
  }
})

// F-0013: incr() returns a string, mirroring real Redis INCR semantics
// (all Redis values are strings/bytes, never native numbers). Previously
// the mock returned/stored a native JS number, which diverges from a real
// Redis backend's actual type behavior.
test('incr() returns a string, mirroring real Redis INCR type semantics', async () => {
  const client = new InMemoryRedisClient()
  const first = await client.incr('k')
  assert.equal(typeof first, 'string')
  assert.equal(first, '1')
  const second = await client.incr('k')
  assert.equal(typeof second, 'string')
  assert.equal(second, '2')
})

// F-0013: this is the concrete bug the string-typing exposes if the
// comparison in handleRequest doesn't coerce to a number first. A naive
// `requestCount > rateLimitPerMinute` with requestCount as a string and
// rateLimitPerMinute as a number is coerced element-wise by JS to a numeric
// comparison already (so this specific case wouldn't itself break), but this
// test pins the general contract: handleRequest correctly blocks requests
// once a numeric limit above 999 is exceeded, proving no lexicographic
// string comparison bug (e.g. '121' > '1200' being true) sneaks into the
// counting logic for large, multi-digit limits.
test('a configured limit above 999 is enforced correctly, not compared lexicographically', async () => {
  const key = 'key-large-limit'
  adminConfig.set(key, { rateLimitPerMinute: 1200 })
  const originalNow = clock.now
  clock.now = () => 0
  try {
    let lastRes
    for (let i = 0; i < 1200; i++) {
      lastRes = await handleRequest(key, '/api/notes')
    }
    assert.equal(lastRes.status, 200) // request 1200 (the limit) still accepted

    const blockedRes = await handleRequest(key, '/api/notes')
    assert.equal(blockedRes.status, 429) // request 1201 blocked, not lexicographically "less than" 1200
  } finally {
    clock.now = originalNow
    adminConfig.delete(key)
  }
})

// F-0015: redis.expire must only be called on the first increment of a
// window (requestCount === 1), not on every single request. Previously it
// was called unconditionally, doubling redis round-trips for every request
// in a window's lifetime when the TTL only needs to be set once.
test('redis.expire is called only once per window, on the first request, not on every request', async () => {
  const key = 'key-northwind-partner-1'
  const originalNow = clock.now
  clock.now = () => 0
  const originalExpire = redis.expire.bind(redis)
  let expireCallCount = 0
  redis.expire = async (...args) => {
    expireCallCount++
    return originalExpire(...args)
  }
  try {
    for (let i = 0; i < 5; i++) {
      await handleRequest(key, '/api/notes')
    }
    assert.equal(expireCallCount, 1)
  } finally {
    clock.now = originalNow
    redis.expire = originalExpire
  }
})

// F-0014: InMemoryRedisClient must proactively reclaim expired entries via
// its background sweep, not rely solely on lazy expiry (which only drops a
// key if that exact same key is ever read again). Rate-limit keys are
// windowed and unique per API key per minute, so they are never re-read
// after their window passes — without an active sweep, store/expiries would
// grow by one entry per distinct key per minute for the life of the process.
test('sweepExpired() proactively reclaims expired keys that are never read again', async () => {
  let currentTime = 0
  const client = new InMemoryRedisClient(() => currentTime, null, null) // sweepIntervalMs=null: drive the sweep manually/deterministically
  try {
    await client.incr('ratelimit:key-a:0')
    await client.expire('ratelimit:key-a:0', 60)
    await client.incr('ratelimit:key-b:60000')
    await client.expire('ratelimit:key-b:60000', 60)

    assert.equal(client.store.size, 2)
    assert.equal(client.expiries.size, 2)

    // Neither key is ever read again (mirroring real rate-limit key usage),
    // so lazy expiry alone would never reclaim them. Advance time past both
    // keys' TTLs and sweep without reading either key first.
    currentTime = 61_000
    client.sweepExpired()

    assert.equal(client.store.size, 0)
    assert.equal(client.expiries.size, 0)
  } finally {
    client.stopSweep()
  }
})

// F-0014: the sweep also runs automatically on an interval (the default
// behavior), not only when a test calls sweepExpired() directly.
test('the background sweep timer automatically reclaims expired keys without being called manually', async () => {
  let currentTime = 0
  const client = new InMemoryRedisClient(() => currentTime, null, 10) // sweep every 10ms
  try {
    await client.incr('ratelimit:key-c:0')
    await client.expire('ratelimit:key-c:0', 60)
    currentTime = 61_000

    await new Promise((resolve) => setTimeout(resolve, 30))

    assert.equal(client.store.size, 0)
    assert.equal(client.expiries.size, 0)
  } finally {
    client.stopSweep()
  }
})

// F-0022: `redis` (the shared singleton handleRequest reads from) must
// expose only get/set/incr/expire — the 4-method surface a real Redis client
// would need to match for a drop-in swap, per this file's own header
// comment. `now` must not be a callable method on `redis` itself (it was,
// before this fix, and handleRequest called it directly as `redis.now()`).
// This test pins that structural constraint so a future change can't
// silently reintroduce a 5th method on the shared client without a visible
// test failure here.
test('the redis singleton exposes only get/set/incr/expire, not a now() method', () => {
  assert.equal(typeof redis.get, 'function')
  assert.equal(typeof redis.set, 'function')
  assert.equal(typeof redis.incr, 'function')
  assert.equal(typeof redis.expire, 'function')
  assert.equal(typeof redis.now, 'undefined')
})

// F-0023: the module-level `afterEach` safety net above (not just each
// test's own `finally` block) must actually restore `clock.now` to the real
// wall-clock implementation after a test overrides it. This test runs after
// a prior test in this file already overrode and restored `clock.now` via
// its own `finally`, so by itself it wouldn't distinguish "per-test finally
// worked" from "afterEach safety net worked" — the point is that clock.now
// must be back to the real implementation by the time any subsequent test
// runs, regardless of which mechanism did it, since a stale override would
// silently skew every later test's windowStart/Retry-After math against the
// shared `clock` singleton.
test('clock.now is restored to a real wall-clock function between tests, not left overridden', () => {
  const before = Date.now()
  const observed = clock.now()
  const after = Date.now()
  assert.equal(typeof observed, 'number')
  assert.equal(observed >= before && observed <= after, true)
})

// TP-3: a hand-written fake conforming to a real networked Redis client's
// shape (get/set/incr/expire, incr returning a number the way ioredis'
// underlying protocol would before NetworkedRedisClient stringifies it,
// expire returning 0/1) — NOT InMemoryRedisClient itself — so this
// genuinely exercises NetworkedRedisClient's delegation rather than
// retesting the disk-backed mock.
class FakeNetworkedBackingStore {
  constructor() {
    this.counts = new Map()
    this.expiries = new Map()
  }
  // Returns `undefined` for a genuinely absent key (matching real Redis'
  // "no such key" signal at the client-library layer, before
  // NetworkedRedisClient.get's own null-coalescing normalizes that into
  // `null` — see the F-0006 test below that exercises exactly this).
  async get(key) {
    return this.counts.has(key) ? this.counts.get(key) : undefined
  }
  async set(key, value) {
    this.expiries.delete(key)
    this.counts.set(key, value)
    return 'OK'
  }
  async incr(key) {
    const next = (this.counts.get(key) || 0) + 1
    this.counts.set(key, next)
    return next
  }
  async expire(key, seconds) {
    if (!this.counts.has(key)) {
      return 0
    }
    this.expiries.set(key, seconds)
    return 1
  }
}

// TP-3 (i): handleRequest driven against NetworkedRedisClient wrapping a
// hand-written fake conforming client must produce identical 200/429/
// Retry-After behavior to the in-memory path, proving the networked
// implementation is a true drop-in swap at the one construction seam.
test('handleRequest against NetworkedRedisClient produces identical 200/429/Retry-After behavior to the in-memory path', async () => {
  const key = 'key-northwind-partner-2' // 60/min limit
  const backingStore = new FakeNetworkedBackingStore()
  const networkedRedis = new NetworkedRedisClient(backingStore)

  const originalGet = redis.get
  const originalSet = redis.set
  const originalIncr = redis.incr
  const originalExpire = redis.expire
  redis.get = networkedRedis.get.bind(networkedRedis)
  redis.set = networkedRedis.set.bind(networkedRedis)
  redis.incr = networkedRedis.incr.bind(networkedRedis)
  redis.expire = networkedRedis.expire.bind(networkedRedis)

  const fixedNow = 0
  clock.now = () => fixedNow

  try {
    for (let i = 0; i < 60; i++) {
      const res = await handleRequest(key, '/api/notes')
      assert.equal(res.status, 200)
    }
    const blocked = await handleRequest(key, '/api/notes')
    assert.equal(blocked.status, 429)
    assert.equal(typeof blocked.headers['Retry-After'], 'number')
    assert.equal(blocked.headers['Retry-After'], 60)
  } finally {
    redis.get = originalGet
    redis.set = originalSet
    redis.incr = originalIncr
    redis.expire = originalExpire
  }
})

// TP-3 (ii): extends the existing "redis singleton exposes only
// get/set/incr/expire" constraint to also cover NetworkedRedisClient, so
// both implementations selectable at the one construction seam expose
// exactly the same 4-method surface and neither grows a 5th method (e.g. a
// `.now()` or a raw `._client` passthrough method) that would silently break
// drop-in swappability.
test('both InMemoryRedisClient and NetworkedRedisClient expose exactly get/set/incr/expire, no fifth method', () => {
  const inMemory = new InMemoryRedisClient(() => 0, null, null)
  const networked = new NetworkedRedisClient(new FakeNetworkedBackingStore())

  for (const client of [inMemory, networked]) {
    assert.equal(typeof client.get, 'function')
    assert.equal(typeof client.set, 'function')
    assert.equal(typeof client.incr, 'function')
    assert.equal(typeof client.expire, 'function')
    assert.equal(typeof client.now, 'undefined')
  }

  inMemory.stopSweep()
})

// F-0006: NetworkedRedisClient.get's own doc comment states it normalizes a
// backing client's `undefined` (real Redis' "absent key" signal) into `null`,
// matching real Redis GET semantics — but until now nothing ever called
// `.get()` on a NetworkedRedisClient instance, so that behavior was
// completely unverified for the networked implementation (only
// InMemoryRedisClient.get's null-for-absent-key behavior had coverage
// elsewhere in this file). This exercises both branches directly against the
// real class: a present key must come back as the value the backing store
// actually holds (not re-wrapped or coerced), and an absent key must come
// back as `null`, not `undefined`.
test('NetworkedRedisClient.get returns the backing value for a present key and null (not undefined) for an absent key', async () => {
  const backingStore = new FakeNetworkedBackingStore()
  const networkedRedis = new NetworkedRedisClient(backingStore)

  assert.equal(await networkedRedis.get('never-set-key'), null)

  await networkedRedis.incr('present-key')
  const value = await networkedRedis.get('present-key')
  assert.equal(value, 1)
  assert.notEqual(value, undefined)
})

// TP-3 (iii): two NetworkedRedisClient instances (standing in for two
// concurrently running host processes) pointed at ONE shared fake backing
// store must share counters — proving the fix actually closes the
// multi-instance gap, not just that the class compiles. The 121st request
// across the pair (60 through instance A, 60 through instance B) must be
// blocked, which is only possible if increments from both instances land in
// the same underlying counter rather than each instance keeping its own.
test('two NetworkedRedisClient instances sharing one backing store share a counter across concurrent instances', async () => {
  const sharedBackingStore = new FakeNetworkedBackingStore()
  const instanceA = new NetworkedRedisClient(sharedBackingStore)
  const instanceB = new NetworkedRedisClient(sharedBackingStore)

  const key = 'ratelimit:key-northwind-partner-1:0' // 120/min limit
  const limit = 120

  for (let i = 0; i < limit; i++) {
    const client = i % 2 === 0 ? instanceA : instanceB
    const count = Number(await client.incr(key))
    if (count === 1) {
      await client.expire(key, 60)
    }
    assert.equal(count <= limit, true)
  }

  // The 121st increment, issued from whichever instance is next in the
  // alternation, must push the shared counter past the limit — proving
  // instanceA and instanceB were incrementing the same underlying counter,
  // not independent per-instance counters (which would each only be at 60).
  const nextClient = limit % 2 === 0 ? instanceA : instanceB
  const count121 = Number(await nextClient.incr(key))
  assert.equal(count121, 121)
  assert.equal(count121 > limit, true)
})

// F-0005: the test above proves two NetworkedRedisClient wrapper objects
// delegate to the same backing store (already implied by JS reference
// semantics, since both wrap the literal same `sharedBackingStore` object),
// but it drives `client.incr`/`client.expire` directly in a sequential
// for-loop — never calling `handleRequest`, and never issuing concurrent
// (as opposed to merely alternating-but-sequential) requests. That leaves
// the actual multi-instance/multi-process guarantee the finding claims to
// close — concurrent requests through the real integration path
// (fixed-window key derivation, the fail-open try/catch, the response
// shape) landing in one shared counter — unproven.
//
// This test closes that gap: it fires 121 concurrent `handleRequest` calls
// through `Promise.all` (true concurrency, not a sequential alternation),
// with every call's `redis.incr`/`redis.expire` routed to one of two
// independent NetworkedRedisClient instances (standing in for two
// concurrently running host processes) that both wrap the same shared
// backing store — exactly what two real, concurrently running app server
// processes pointed at one real networked Redis deployment would do. If the
// two instances did not actually share the underlying counter, each would
// individually see at most 61 requests (well under partner-1's 120/min
// limit) and none would ever be blocked; the 121-way concurrent burst must
// still produce exactly one 429 for the shared counter guarantee to hold.
test('handleRequest under concurrent load across two NetworkedRedisClient instances sharing one backing store enforces one shared limit', async () => {
  const key = 'key-northwind-partner-1' // 120/min limit
  const sharedBackingStore = new FakeNetworkedBackingStore()
  const instanceA = new NetworkedRedisClient(sharedBackingStore)
  const instanceB = new NetworkedRedisClient(sharedBackingStore)

  const originalGet = redis.get
  const originalSet = redis.set
  const originalIncr = redis.incr
  const originalExpire = redis.expire

  let callCount = 0
  // Alternates which "instance" (standing in for which host process) each
  // concurrent call is routed through, so the burst below genuinely spans
  // both instances rather than only ever hitting one.
  const pickInstance = () => (callCount++ % 2 === 0 ? instanceA : instanceB)
  redis.get = (...args) => pickInstance().get(...args)
  redis.set = (...args) => pickInstance().set(...args)
  redis.incr = (...args) => pickInstance().incr(...args)
  redis.expire = (...args) => pickInstance().expire(...args)

  const fixedNow = 0
  clock.now = () => fixedNow

  try {
    const totalRequests = 121
    const responses = await Promise.all(
      Array.from({ length: totalRequests }, () => handleRequest(key, '/api/notes'))
    )
    const ok = responses.filter((r) => r.status === 200)
    const blocked = responses.filter((r) => r.status === 429)
    assert.equal(ok.length, 120)
    assert.equal(blocked.length, 1)
  } finally {
    redis.get = originalGet
    redis.set = originalSet
    redis.incr = originalIncr
    redis.expire = originalExpire
  }
})

// F-0004 (ledger): every "concurrent burst" test above (this file's own
// InMemoryRedisClient burst tests, and the two NetworkedRedisClient burst
// tests directly above) drives `incr()` implementations with NO `await`
// between reading and writing the counter (InMemoryRedisClient.incr does a
// synchronous Map read-modify-write; FakeNetworkedBackingStore.incr does a
// synchronous Map read-modify-write too, just wrapped in an `async`
// function). Because Node is single-threaded and neither implementation
// ever suspends mid-increment, `Promise.all([...])` over N calls to either
// never actually interleaves those calls at the point that matters — each
// call's read-modify-write completes atomically before the next one's body
// even starts, no matter how many are "concurrent" from the caller's
// perspective. That is not the same guarantee as a real Redis INCR's
// atomicity (which holds even under genuine network latency and true
// multi-process concurrency) — it is an accident of this mock never
// yielding control mid-operation. The tests above therefore give false
// confidence about race-safety under actual concurrent multi-instance load,
// where a real network round-trip WOULD create a suspension point between a
// naive client's read and write.
//
// This backing store closes that gap: it inserts a genuine `await` (a real
// microtask/macrotask suspension via setTimeout(0)) between reading the
// current count and writing the incremented value back, exactly modeling
// what an incr() implemented as separate GET-then-SET network round-trips
// (rather than a real Redis client's atomic INCR command) would look like
// under real network latency. Driving concurrent `handleRequest` calls
// against this store is expected to — and does — lose updates, because nothing
// in NetworkedRedisClient or handleRequest provides atomicity itself; that
// guarantee only exists because FakeNetworkedBackingStore.incr above (and
// InMemoryRedisClient.incr in server.js) each complete their read-modify-write
// without ever suspending. A real Redis client's INCR command is atomic
// server-side specifically because it is NOT implemented as separate
// GET/SET round-trips — this test proves that property matters by showing
// what happens when it's absent.
class InterleavingBackingStore {
  constructor() {
    this.counts = new Map()
    this.expiries = new Map()
  }
  async get(key) {
    return this.counts.has(key) ? this.counts.get(key) : undefined
  }
  async set(key, value) {
    this.expiries.delete(key)
    this.counts.set(key, value)
    return 'OK'
  }
  // Deliberately NOT atomic: reads the current value, then genuinely yields
  // control (a real suspension point, not just an `async` keyword with no
  // await inside) before writing the incremented value back — modeling a
  // naive GET-then-SET client implementation under real network latency,
  // as opposed to a real Redis client's single atomic INCR command.
  async incr(key) {
    const current = this.counts.has(key) ? this.counts.get(key) : 0
    await new Promise((resolve) => setTimeout(resolve, 0))
    const next = current + 1
    this.counts.set(key, next)
    return next
  }
  async expire(key, seconds) {
    if (!this.counts.has(key)) {
      return 0
    }
    this.expiries.set(key, seconds)
    return 1
  }
}

test('F-0004: a naive GET-then-SET incr() implementation genuinely interleaved under Promise.all loses updates, unlike the non-yielding mocks used elsewhere', async () => {
  const key = 'key-northwind-partner-1'
  const sharedBackingStore = new InterleavingBackingStore()
  const networkedRedis = new NetworkedRedisClient(sharedBackingStore)

  const originalGet = redis.get
  const originalSet = redis.set
  const originalIncr = redis.incr
  const originalExpire = redis.expire
  redis.get = networkedRedis.get.bind(networkedRedis)
  redis.set = networkedRedis.set.bind(networkedRedis)
  redis.incr = networkedRedis.incr.bind(networkedRedis)
  redis.expire = networkedRedis.expire.bind(networkedRedis)

  const fixedNow = 0
  clock.now = () => fixedNow

  try {
    const burstSize = 20
    await Promise.all(
      Array.from({ length: burstSize }, () => handleRequest(key, '/api/notes'))
    )

    // With a genuine suspension point between read and write, concurrent
    // increments race: multiple calls read the same `current` value before
    // any of them writes back, so at least one increment is overwritten
    // (lost) rather than accumulated. The final counter therefore lands
    // BELOW burstSize — this is the actual, current behavior of a
    // non-atomic GET-then-SET incr() under real concurrency, not a
    // hypothetical. This is what the ledger finding says the other
    // burst tests (which never yield mid-increment) cannot demonstrate.
    const finalCount = Number(await redis.get(`ratelimit:${key}:0`))
    assert.equal(
      finalCount < burstSize,
      true,
      `expected a lost-update race (finalCount < ${burstSize}) to actually occur under genuine interleaving, got ${finalCount}`
    )
  } finally {
    redis.get = originalGet
    redis.set = originalSet
    redis.incr = originalIncr
    redis.expire = originalExpire
  }
})

// F-0001: construction-time validation that NetworkedRedisClient's backing
// client actually exists and implements get/set/incr/expire. Without this
// guard, `new NetworkedRedisClient(undefined)` (exactly what happens at the
// module-level `redis` construction seam when REDIS_URL is set but
// `globalThis.__NORTHWIND_REDIS_CLIENT__` was never wired up — a plausible
// deployment-ordering mistake or partial rollout, not a deliberate Redis
// outage) previously succeeded silently. Every subsequent redis.incr/
// redis.expire call inside handleRequest's try/catch would then throw
// ("Cannot read properties of undefined"), which the existing fail-open
// catch block silently converted into 200 for every single request — rate
// limiting completely and silently disabled, with no warning to anyone.
// This test proves the constructor now fails fast and loudly instead.
test('NetworkedRedisClient throws at construction time when given an undefined backing client', () => {
  assert.throws(() => new NetworkedRedisClient(undefined), /requires a backing client/)
})

test('NetworkedRedisClient throws at construction time when given a client missing required methods', () => {
  assert.throws(() => new NetworkedRedisClient({ get: async () => null }), /requires a backing client/)
  assert.throws(() => new NetworkedRedisClient({}), /requires a backing client/)
  assert.throws(() => new NetworkedRedisClient(null), /requires a backing client/)
})

test('NetworkedRedisClient construction succeeds when given a fully conforming backing client', () => {
  assert.doesNotThrow(() => new NetworkedRedisClient(new FakeNetworkedBackingStore()))
})

// F-0002: exercises the ACTUAL module-level selection seam in server.js —
// `export const redis = process.env.REDIS_URL ? new NetworkedRedisClient(...)
// : ...` — end-to-end in a fresh child process, rather than constructing
// NetworkedRedisClient directly against a fake store (as the TP-3 tests
// above do) or skipping entirely when REDIS_URL is unset (as the
// networked-client restart test above does). This test always runs,
// including in CI without a real Redis deployment, because it wires a
// conforming fake onto `globalThis.__NORTHWIND_REDIS_CLIENT__` itself before
// importing server.js — it does not require any real networked Redis.
//
// Two things are proven together, closing the actual gap described in
// F-0002: (a) when REDIS_URL is set and a conforming client IS wired up
// first, the module-level `redis` singleton is a working NetworkedRedisClient
// backed by that client (not silently falling back to something else), and
// (b) when REDIS_URL is set and NO client is wired up, importing server.js
// itself throws (F-0001's fail-fast guard, proven through the real
// construction seam rather than only via a direct `new NetworkedRedisClient`
// call in isolation).
test('module-level redis singleton selects a working NetworkedRedisClient end-to-end when REDIS_URL is set and a conforming client is wired up', () => {
  const script = `
    globalThis.__NORTHWIND_REDIS_CLIENT__ = {
      counts: new Map(),
      expiries: new Map(),
      async get(key) { return this.counts.has(key) ? this.counts.get(key) : undefined },
      async set(key, value) { this.expiries.delete(key); this.counts.set(key, value); return 'OK' },
      async incr(key) { const next = (this.counts.get(key) || 0) + 1; this.counts.set(key, next); return next },
      async expire(key, seconds) { if (!this.counts.has(key)) return 0; this.expiries.set(key, seconds); return 1 },
    };
    const { redis, handleRequest } = await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});
    // Prove the selected redis singleton is a real, working NetworkedRedisClient
    // (constructor name check) and that handleRequest's rate limiting actually
    // functions through it (not silently disabled).
    const results = [];
    for (let i = 0; i < 61; i++) {
      results.push((await handleRequest('key-northwind-partner-2', '/api/notes')).status);
    }
    process.stdout.write(JSON.stringify({ ctor: redis.constructor.name, statuses: results }));
  `

  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, REDIS_URL: 'redis://fake-for-test' },
    encoding: 'utf8',
  })
  const { ctor, statuses } = JSON.parse(output)
  assert.equal(ctor, 'NetworkedRedisClient')
  // 60/min limit for key-northwind-partner-2: first 60 requests admitted,
  // the 61st blocked — proving rate limiting is actually enforced through
  // the networked path selected by the real construction seam, not silently
  // disabled.
  assert.deepEqual(statuses.slice(0, 60).every((s) => s === 200), true)
  assert.equal(statuses[60], 429)
})

test('module-level redis singleton construction throws end-to-end when REDIS_URL is set but no client was wired up (F-0001 footgun, closed)', () => {
  const script = `
    const { redis } = await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});
    process.stdout.write('should not reach here: ' + String(redis));
  `

  assert.throws(() => {
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, REDIS_URL: 'redis://fake-for-test' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  }, /requires a backing client|Command failed/)
})

// TP-C: NORTHWIND_MULTI_INSTANCE=1 is an explicit opt-in signal that more
// than one instance of this service is being deployed. Without REDIS_URL
// also set, the module's construction seam previously fell through silently
// to the disk-backed InMemoryRedisClient, whose whole-file unlocked
// read-modify-write can lose increments across concurrently running
// instances (see "two processes writing the same key concurrently" above).
// These two tests spawn real child processes (matching the execFileSync
// convention used throughout this file) to prove: (a) the opt-in signal
// alone, without REDIS_URL, throws at import time with an actionable
// message instead of silently degrading, and (b) leaving
// NORTHWIND_MULTI_INSTANCE unset entirely leaves the default single-host
// path byte-for-byte unchanged (module import and a request both succeed).
test('module-level redis singleton throws end-to-end when NORTHWIND_MULTI_INSTANCE=1 is set without REDIS_URL', () => {
  const script = `
    const { redis } = await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});
    process.stdout.write('should not reach here: ' + String(redis));
  `

  assert.throws(() => {
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, NORTHWIND_MULTI_INSTANCE: '1', REDIS_URL: '' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  }, /NORTHWIND_MULTI_INSTANCE|Command failed/)
})

test('module-level redis singleton import is unaffected when NORTHWIND_MULTI_INSTANCE is unset (default single-host path unchanged)', () => {
  const script = `
    const { redis, handleRequest } = await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});
    const res = await handleRequest('key-northwind-partner-1', '/api/notes');
    process.stdout.write(JSON.stringify({ ctor: redis.constructor.name, status: res.status }));
  `

  const env = { ...process.env, REDIS_URL: '' }
  delete env.NORTHWIND_MULTI_INSTANCE

  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env,
    encoding: 'utf8',
  })
  const { ctor, status } = JSON.parse(output)
  assert.equal(ctor, 'InMemoryRedisClient')
  assert.equal(status, 200)
})

// TP-D/AC-3: a regression fence pinning the "no cache" leg of AC-3 directly
// against the live module-level `adminConfig`/`handleRequest` singletons (not
// a copy, not a fresh instance) — a mid-window mutation of an existing key's
// rateLimitPerMinute must be visible to the very next handleRequest call for
// that key, with no reload/reimport of server.js and no invalidation call of
// any kind. This complements the existing mid-window mutation tests above by
// exercising a real partner key (key-northwind-partner-1) rather than a
// scratch key, and restores the mutated entry in a `finally` block per this
// suite's convention.
test('TP-D: mutating adminConfig for an existing partner key mid-window is used by the very next request (live singleton, no restart/reload)', async () => {
  const key = 'key-northwind-partner-1'
  const entry = adminConfig.get(key)
  const originalLimit = entry.rateLimitPerMinute
  assert.equal(originalLimit, 120)
  const originalNow = clock.now
  clock.now = () => 0

  try {
    // Exhaust a lowered limit within the same window, proving the lowered
    // value (not the original 120) is what handleRequest actually enforces
    // on its very next call.
    entry.rateLimitPerMinute = 2
    const first = await handleRequest(key, '/api/notes')
    assert.equal(first.status, 200)
    const second = await handleRequest(key, '/api/notes')
    assert.equal(second.status, 200)
    const third = await handleRequest(key, '/api/notes') // would be fine under 120, blocked under the live-mutated 2
    assert.equal(third.status, 429)

    // Raise it again mid-window and confirm that takes effect immediately too.
    entry.rateLimitPerMinute = 120
    const afterRaise = await handleRequest(key, '/api/notes')
    assert.equal(afterRaise.status, 200)
  } finally {
    entry.rateLimitPerMinute = originalLimit
    clock.now = originalNow
  }

  assert.equal(adminConfig.get(key).rateLimitPerMinute, 120)
})

// TP-D/AC-4: a regression fence proving TP-B's `limiterHealth.failOpenCount`
// (an in-process observability counter) and AC-4's disk-backed
// RATE_LIMIT_STORE_PATH counter (a genuinely persisted rate-limit value) can
// never be mistaken for one another, by exercising both in the same
// two-process harness. Each child process: (1) increments a rate-limit key
// through the real module-level `redis` singleton (writing it to the shared
// RATE_LIMIT_STORE_PATH file), (2) forces a `redis.incr` rejection so
// `limiterHealth.failOpenCount` increments too, and (3) reports both values.
// If the health counter were ever accidentally backed by the same disk file
// as the rate-limit store (or otherwise leaked across processes), the second
// process's failOpenCount would start above 0. Persistence of the
// rate-limit counter and non-persistence of the health counter are asserted
// together, in one harness, specifically so a future change that "fixes" one
// can't silently break this distinction for the other.
test('TP-D: RATE_LIMIT_STORE_PATH counter survives a restart while limiterHealth.failOpenCount is process-local and resets to 0 in a fresh process', () => {
  const storePath = path.join(__dirname, '.rate-limit-store.tp-d-health-vs-restart-test.json')
  fs.rmSync(storePath, { force: true })

  const script = `
    const { redis, limiterHealth } = await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});
    const before = { failOpenCount: limiterHealth.failOpenCount, lastError: limiterHealth.lastError };
    const counterValue = await redis.incr(${JSON.stringify('ratelimit:tp-d-health-vs-restart-key:0')});

    // Force a fail-open event in THIS process only, mirroring the existing
    // "handleRequest fails open" tests' style of monkey-patching redis.incr.
    const originalIncr = redis.incr;
    redis.incr = async () => { throw new Error('redis down (tp-d harness)'); };
    try {
      const { handleRequest } = await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});
      await handleRequest('key-northwind-partner-1', '/api/notes');
    } finally {
      redis.incr = originalIncr;
    }

    process.stdout.write(JSON.stringify({
      before,
      counterValue: String(counterValue),
      failOpenCountAfter: limiterHealth.failOpenCount,
    }));
  `

  try {
    const firstOutput = JSON.parse(
      execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, RATE_LIMIT_STORE_PATH: storePath },
        encoding: 'utf8',
      })
    )
    // Fresh process: the health counter starts at 0/null, not carried over
    // from any prior run or leaked in from the disk-backed store.
    assert.equal(firstOutput.before.failOpenCount, 0)
    assert.equal(firstOutput.before.lastError, null)
    assert.equal(firstOutput.counterValue, '1') // fresh rate-limit key, first process
    assert.equal(firstOutput.failOpenCountAfter, 1) // the forced failure in this process was recorded

    const secondOutput = JSON.parse(
      execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, RATE_LIMIT_STORE_PATH: storePath },
        encoding: 'utf8',
      })
    )
    // A brand-new second process: the rate-limit counter (disk-backed)
    // carried over from the first process...
    assert.equal(secondOutput.before.failOpenCount, 0)
    assert.equal(secondOutput.before.lastError, null)
    assert.equal(secondOutput.counterValue, '2')
    // ...while the health counter (in-process only, never persisted to
    // RATE_LIMIT_STORE_PATH or anywhere else on disk) starts over at 0 in
    // this fresh process, proving the two counters are never conflated.
    assert.equal(secondOutput.failOpenCountAfter, 1)
  } finally {
    fs.rmSync(storePath, { force: true })
  }
})

// F-0007 (ledger): the NORTHWIND_MULTI_INSTANCE opt-in guard previously only
// tripped for the exact literal string '1', via strict equality. Any other
// natural way an operator might signal "true" (the string 'true', 'yes',
// 'TRUE', etc.) compared unequal to '1' and imported cleanly onto the
// disk-backed InMemoryRedisClient fallback with no error at all. Each of
// these spawns a real child process (matching this file's own
// execFileSync convention for import-time guards) so the assertion exercises
// the actual module-import-time throw, not just a unit test of the helper in
// isolation.
for (const truthyValue of ['true', 'yes', 'TRUE', 'Yes', 'on', '  1  ']) {
  test(`module-level redis singleton throws end-to-end when NORTHWIND_MULTI_INSTANCE=${JSON.stringify(truthyValue)} is set without REDIS_URL`, () => {
    const script = `
      const { redis } = await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});
      process.stdout.write('should not reach here: ' + String(redis));
    `

    assert.throws(() => {
      execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, NORTHWIND_MULTI_INSTANCE: truthyValue, REDIS_URL: '' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    }, /NORTHWIND_MULTI_INSTANCE|Command failed/)
  })
}

// F-0007 (ledger): values that are NOT one of the accepted truthy spellings
// (a numeric string like '2' being the specific case called out in the
// finding, plus the falsy spellings the guard is meant to treat as "off")
// must NOT trip the guard, so the default single-host path stays byte-for-byte
// unchanged for operators who genuinely don't opt in to multi-instance mode.
for (const nonTruthyValue of ['2', '0', 'false', 'no', '']) {
  test(`module-level redis singleton import is unaffected when NORTHWIND_MULTI_INSTANCE=${JSON.stringify(nonTruthyValue)} (not an accepted truthy spelling)`, () => {
    const script = `
      const { redis, handleRequest } = await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});
      const res = await handleRequest('key-northwind-partner-1', '/api/notes');
      process.stdout.write(JSON.stringify({ ctor: redis.constructor.name, status: res.status }));
    `

    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, NORTHWIND_MULTI_INSTANCE: nonTruthyValue, REDIS_URL: '' },
      encoding: 'utf8',
    })
    const { ctor, status } = JSON.parse(output)
    assert.equal(ctor, 'InMemoryRedisClient')
    assert.equal(status, 200)
  })
}

// F-0008 (ledger): previously handleRequest returned 401 for an unknown
// apiKey before ever calling redis.incr, so invalid-credential requests
// consumed no rate-limit budget and were never throttled (credential
// stuffing / API-key enumeration against adminConfig was unbounded). This
// pins the fix: repeated requests with distinct bogus API keys share one
// fixed-window counter and eventually get 429'd, and that counter is
// observable via the real `redis` singleton (not just inferred from status
// codes), proving unauthenticated attempts now consume budget.
test('unknown API key attempts are rate-limited via a shared unauthenticated-bucket counter, not exempt from limiting', async () => {
  clock.now = () => 0
  try {
    let sawStatus401 = false
    let sawStatus429 = false
    // UNKNOWN_API_KEY_RATE_LIMIT_PER_MINUTE is 60; issue more than that many
    // distinct-bogus-key attempts in the same window to force a 429, proving
    // the attempted (attacker-controlled) key itself is not what the counter
    // is keyed by -- otherwise switching keys every request would silently
    // reset the attacker's own budget and this would never trip.
    for (let i = 0; i < 65; i++) {
      const res = await handleRequest(`bogus-key-${i}`, '/api/notes')
      if (res.status === 401) sawStatus401 = true
      if (res.status === 429) sawStatus429 = true
    }
    assert.equal(sawStatus401, true)
    assert.equal(sawStatus429, true)

    const counterValue = await redis.get('ratelimit:__unauthenticated__:0')
    assert.equal(Number(counterValue) >= 65, true)
  } finally {
    clock.now = realClockNow
  }
})

test('unknown API key attempts with the SAME bogus key repeatedly still consume the shared unauthenticated budget (not exempt)', async () => {
  clock.now = () => 0
  try {
    const before = Number((await redis.get('ratelimit:__unauthenticated__:0')) ?? 0)
    const res = await handleRequest('same-bogus-key-every-time', '/api/notes')
    assert.equal(res.status, 401)
    const after = Number(await redis.get('ratelimit:__unauthenticated__:0'))
    assert.equal(after, before + 1)
  } finally {
    clock.now = realClockNow
  }
})

// F-0009 (ledger): limiterHealth was previously exported as a plain mutable
// object (Object.isFrozen === false), so any code in the process could reset
// failOpenCount back to 0 or overwrite lastError with null, erasing the only
// signal that the limiter silently stopped enforcing. These pin: (1) the
// exported object itself is frozen, (2) assignment to its properties is a
// silent no-op / doesn't change the underlying tracked value, and (3) no new
// property can be added to it -- so nothing in-process can tamper with the
// only signal TP-B's health hook exists to provide.
test('limiterHealth is frozen and its failOpenCount/lastError cannot be tampered with by other in-process code', async () => {
  assert.equal(Object.isFrozen(limiterHealth), true)

  const failOpenCountBefore = limiterHealth.failOpenCount

  // Attempting to overwrite the counter directly must not change the real,
  // internally tracked value -- this is exactly the tamper path F-0009
  // describes ("any code in the process ... could set failOpenCount back to
  // 0 or null lastError").
  try {
    limiterHealth.failOpenCount = 0
  } catch {
    // Non-writable accessor properties throw in strict mode (this file is
    // ESM/strict) -- either a thrown error or a silent no-op is acceptable,
    // as long as the underlying value is unchanged (asserted below).
  }
  try {
    limiterHealth.lastError = null
  } catch {
    // same as above
  }
  assert.equal(limiterHealth.failOpenCount, failOpenCountBefore)

  // Attempting to add a brand-new property must not succeed either -- the
  // object is fully frozen, not just its two known properties locked down.
  try {
    limiterHealth.newTamperedProp = 'should not stick'
  } catch {
    // frozen objects throw on property addition in strict mode
  }
  assert.equal('newTamperedProp' in limiterHealth, false)

  // Now force a REAL fail-open event through the legitimate internal path
  // (monkey-patching redis.incr, matching this suite's existing convention)
  // and confirm the real counter still increments correctly afterward --
  // proving the tamper attempts above didn't corrupt the legitimate
  // reporting path either.
  const originalIncr = redis.incr
  redis.incr = async () => {
    throw new Error('redis down (F-0009 tamper-resistance test)')
  }
  try {
    await handleRequest('key-northwind-partner-1', '/api/notes')
  } finally {
    redis.incr = originalIncr
  }
  assert.equal(limiterHealth.failOpenCount, failOpenCountBefore + 1)
})

// F-0015 (ledger): _persist() previously wrote directly to the final
// persistPath via a single fs.writeFileSync. A crash (or, as simulated here,
// an external process truncating the file) partway through that write left
// a torn/corrupt file; _loadFromDisk swallows the resulting JSON.parse
// error and silently resets to an empty store, and the very next mutation's
// _persist() would then overwrite the damaged file with that empty state --
// permanently destroying every counter that existed before the corruption
// with no trace left to diagnose it. This test pins the concrete failure
// this fixes: writing via a temp file + atomic rename means a store file
// that is corrupted BEFORE a fresh process starts is still detected the
// same way (a fresh process cannot recover data from an already-corrupt
// file -- that is a _loadFromDisk concern, not an atomicity one), but an
// in-progress _persist() call from a live process can no longer itself
// produce a half-written file, and confirms the store file left on disk
// after a real _persist() call is always fully valid, parseable JSON (never
// partial), because it only ever becomes visible at persistPath via a single
// atomic rename of a fully-written temp file.
test('a corrupted/truncated store file on disk is never produced by a live _persist() call, and is detected (not silently trusted) by a fresh process', async () => {
  const storePath = path.join(__dirname, '.rate-limit-store.f-0015-corruption-test.json')
  fs.rmSync(storePath, { force: true })

  const client = new InMemoryRedisClient(() => 0, storePath, null)
  try {
    // Trigger several real _persist() flushes (each incr() schedules one
    // via setImmediate).
    await client.incr('ratelimit:f-0015-key:0')
    await client.incr('ratelimit:f-0015-key:0')
    await client.expire('ratelimit:f-0015-key:0', 60)

    // Wait for the deferred setImmediate-scheduled persist to actually
    // flush to disk.
    await new Promise((resolve) => setImmediate(() => setImmediate(resolve)))

    // The file _persist() actually left on disk must be complete, valid
    // JSON reflecting the real in-memory state -- never a half-written
    // fragment from an in-flight rename.
    const raw = fs.readFileSync(storePath, 'utf8')
    const parsed = JSON.parse(raw)
    const storedValue = new Map(parsed.store).get('ratelimit:f-0015-key:0')
    assert.equal(storedValue, '2')

    // No leftover temp file should remain after a successful rename.
    const dir = path.dirname(storePath)
    const base = path.basename(storePath)
    const leftoverTempFiles = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(base) && name.endsWith('.tmp'))
    assert.deepEqual(leftoverTempFiles, [])

    // Now simulate a crash mid-write by truncating the (fully valid,
    // atomically-written) file directly, mimicking a torn write that
    // occurred through some other means (e.g. a non-atomic write, or
    // filesystem-level corruption) -- this is the scenario F-0015 flags as
    // completely unobserved by any existing test.
    const truncated = raw.slice(0, Math.floor(raw.length / 2))
    fs.writeFileSync(storePath, truncated)

    // A fresh InMemoryRedisClient loading this now-corrupt file must not
    // crash the process and must not silently claim the pre-corruption
    // counter value: _loadFromDisk's JSON.parse throws on the truncated
    // content, is caught, and the client starts from an empty store --
    // documented, not-silently-wrong-in-a-worse-way behavior. The concrete
    // regression this guards against is any future change that makes
    // _persist() (rather than external corruption) capable of producing this
    // same truncated shape as its own on-disk artifact.
    const recovered = new InMemoryRedisClient(() => 0, storePath, null)
    try {
      const afterCorruption = await recovered.get('ratelimit:f-0015-key:0')
      assert.equal(afterCorruption, null)
    } finally {
      recovered.stopSweep()
    }
  } finally {
    client.stopSweep()
    fs.rmSync(storePath, { force: true })
  }
})

// F-0016 (ledger, fixed): _persist() previously wrote THIS instance's entire
// in-memory store/expiries to disk on every mutation -- a full snapshot
// overwrite, not a merge with whatever is currently on disk. The "two
// processes writing the same key concurrently" test above pins the narrower
// same-key lost-increment case (still a documented, accepted TP-4 limitation
// of the disk-backed fallback). This test proves the broader, unrelated-key
// data-loss path is now fixed: a stale instance (A) that loaded the store
// before a second instance (B) wrote an entirely different key must NOT, on
// its own next mutation, destroy B's key -- since A never touched that key at
// all, _persist()'s merge (keyed off `_knownKeys`) must defer to the on-disk
// value for it rather than clobbering it with A's stale, ignorant view.
test('a stale InMemoryRedisClient instance no longer destroys unrelated keys written by another instance on its next _persist()', async () => {
  const storePath = path.join(__dirname, '.rate-limit-store.f-0016-test.json')
  fs.rmSync(storePath, { force: true })

  try {
    // _schedulePersist() defers the actual disk write to a `setImmediate`
    // callback rather than writing synchronously inline, so tests must yield
    // past that macrotask (a single `setImmediate` round-trip is sufficient)
    // before a *different* instance's `_loadFromDisk()` can observe it.
    const flush = () => new Promise((resolve) => setImmediate(resolve))

    // A loads the store first (empty), matching the "loaded before the other
    // wrote" ordering the finding describes.
    const instanceA = new InMemoryRedisClient(() => 0, storePath, null)
    await instanceA.incr('ratelimit:shared:0')
    await flush()
    // instanceA's own incr() already persisted {shared: '1'} to disk.
    assert.equal(await instanceA.get('ratelimit:shared:0'), '1')

    // B is a second instance sharing the same persistPath. It loads the
    // current on-disk state (which now includes A's 'shared' key) and then
    // writes a completely unrelated key.
    const instanceB = new InMemoryRedisClient(() => 0, storePath, null)
    assert.equal(await instanceB.get('ratelimit:shared:0'), '1') // B sees A's write
    await instanceB.incr('ratelimit:other:0')
    await flush()

    const onDiskAfterB = JSON.parse(fs.readFileSync(storePath, 'utf8'))
    const storeAfterB = new Map(onDiskAfterB.store)
    assert.equal(storeAfterB.get('ratelimit:shared:0'), '1')
    assert.equal(storeAfterB.get('ratelimit:other:0'), '1')

    // A is now stale: its own in-memory view was captured before B's write to
    // 'other' ever happened, so A's Map has no knowledge of 'other' at all.
    // A's next incr() on 'shared' must merge with the current on-disk state
    // rather than overwrite it wholesale -- 'other' must survive.
    await instanceA.incr('ratelimit:shared:0')
    await flush()
    assert.equal(await instanceA.get('ratelimit:shared:0'), '2')

    const onDiskAfterA = JSON.parse(fs.readFileSync(storePath, 'utf8'))
    const storeAfterA = new Map(onDiskAfterA.store)
    assert.equal(storeAfterA.get('ratelimit:shared:0'), '2')
    // This assertion proves the fix: 'other' -- a key A never touched --
    // survives A's persist, since A had no opinion about it and _persist()'s
    // merge must defer to the on-disk value for any key outside A's own
    // `_knownKeys`.
    assert.equal(storeAfterA.get('ratelimit:other:0'), '1')
  } finally {
    fs.rmSync(storePath, { force: true })
  }
})

// F-0017 (ledger, fixed): when the store path is unwritable, EVERY _persist()
// call inside incr()/expire() throws synchronously (fs.openSync/writeFileSync
// reject), so every redis.incr() call rejects too. Previously handleRequest's
// fail-open catch (F-0011) converted EVERY single one of those into a 200 --
// indefinitely, not just for a transient blip -- leaving the limiter silently
// and permanently disabled for as long as the underlying persistence failure
// persisted. This test now proves the fix: after
// MAX_CONSECUTIVE_FAIL_OPEN_FAILURES consecutive rejections, handleRequest
// escalates from fail-open (200) to fail-closed (429), bounding how long a
// persistently broken backing store can silently disable enforcement, while
// still tolerating a short run of failures the way a genuinely transient
// backend blip would need.
test('a persistently unwritable store path escalates from fail-open to fail-closed (429) after a bounded run of consecutive failures', async () => {
  const key = 'key-northwind-partner-2' // seeded at 60/min
  const originalIncr = redis.incr
  const failOpenCountBefore = limiterHealth.failOpenCount

  // Simulate a persistently broken persistence layer: every incr() call
  // rejects, exactly as InMemoryRedisClient.incr() would if _persist()
  // synchronously threw on an unwritable RATE_LIMIT_STORE_PATH (e.g. a
  // read-only directory or a path a nonexistent parent directory).
  redis.incr = async () => {
    throw new Error('ENOENT: no such file or directory, open \'/nonexistent/dir/.rate-limit-store.json.tmp\'')
  }

  try {
    const totalRequests = 125
    const results = []
    for (let i = 0; i < totalRequests; i++) {
      results.push(await handleRequest(key, '/api/notes'))
    }

    // Every one of these requests hit the persistently broken store, so
    // limiterHealth recorded every one as a fail-open-catch event (whether
    // the eventual response was 200 or the escalated 429).
    assert.equal(limiterHealth.failOpenCount, failOpenCountBefore + totalRequests)

    // The failure run is no longer unbounded: once it crosses the
    // escalation threshold, the limiter starts failing CLOSED instead of
    // silently staying open for the rest of the run.
    assert.equal(results.some((res) => res.status === 429), true)
    // A genuinely transient blip (fewer than the threshold's worth of
    // consecutive failures) is still tolerated as fail-open -- the earliest
    // requests in this run return 200, proving escalation is bounded, not
    // immediate on the very first failure.
    assert.equal(results[0].status, 200)
    // Once escalated, it stays escalated for the remainder of this
    // persistently broken run (the store never recovers mid-test).
    assert.equal(results[results.length - 1].status, 429)
  } finally {
    redis.incr = originalIncr
  }
})

// F-0018 (ledger): InMemoryRedisClient itself only ever sets a TTL when its
// expire() method is actually called successfully -- sweepExpired() (and
// lazy expiry via _dropIfExpired) both operate ONLY over `this.expiries`, so
// a key present in `this.store` but absent from `this.expiries` is invisible
// to both reclamation paths at the client level. This test documents that
// low-level client contract: calling expire() once, having it reject, and
// never calling it again leaves the key permanently unreclaimable BY THE
// CLIENT ALONE. The fix for the end-to-end leak this exposed lives one layer
// up, in handleRequest (see the "expire() failures are retried on every
// subsequent request until one succeeds" test below): handleRequest no
// longer treats a single expire() rejection as final -- it retries expire()
// on every subsequent request for the same window until one succeeds, so in
// practice a transient expire() failure no longer strands a key with no
// expiry entry for the rest of that window's life the way this test's
// single, never-retried call in isolation still does.
test('a key whose expire() call rejects and is never called again is never reclaimed by sweepExpired() (client-level contract)', async () => {
  const storePath = path.join(__dirname, '.rate-limit-store.f-0018-test.json')
  fs.rmSync(storePath, { force: true })

  let currentTime = 0
  const client = new InMemoryRedisClient(() => currentTime, storePath, null)
  const originalExpire = client.expire.bind(client)
  const rateLimitKey = 'ratelimit:f-0018-key:0'

  try {
    // Force the very first expire() call (the only one F-0015's optimization
    // ever makes for this window) to reject, mirroring a transient failure
    // that F-0015's "only call expire on requestCount === 1" optimization
    // then never retries.
    client.expire = async () => {
      throw new Error('expire rejected')
    }

    await client.incr(rateLimitKey)
    await assert.rejects(client.expire(rateLimitKey, 60))

    // The key exists in the store but has no expiry entry at all -- not
    // merely one that hasn't elapsed yet.
    assert.equal(client.store.has(rateLimitKey), true)
    assert.equal(client.expiries.has(rateLimitKey), false)

    // Restore expire() to working order (it is no longer called for this
    // window per F-0015, but this mirrors handleRequest's own behavior:
    // subsequent requests in the same window never call expire() again).
    client.expire = originalExpire

    // Advance time far past any TTL that would ever have been set (60s), and
    // run sweepExpired() directly -- the same reclamation path the
    // background timer uses.
    currentTime = 10 * 60_000
    client.sweepExpired()

    // The key was never swept, because sweepExpired() only iterates
    // `this.expiries`, which never had an entry for this key at all. This is
    // the permanent leak: the key survives indefinitely, with no expiry
    // entry and no path (lazy or swept) that will ever reclaim it.
    assert.equal(client.store.has(rateLimitKey), true)
    assert.equal(client.expiries.has(rateLimitKey), false)
  } finally {
    client.stopSweep()
    // The incr() call above schedules a deferred _persist() flush via
    // setImmediate (F-0012). Without cancelling it here, that flush would
    // fire after this finally block already deletes storePath below,
    // silently recreating the file on disk after this test ended -- exactly
    // the leaked-artifact pattern found (and cleaned up) in the api
    // directory for this test's own store file before this fix.
    if (client._pendingPersist) {
      clearImmediate(client._pendingPersist)
      client._pendingPersist = null
    }
    fs.rmSync(storePath, { force: true })
  }
})

// F-0018 (ledger, fixed end-to-end): proves handleRequest itself no longer
// permanently strands a key with no expiry entry after a single transient
// expire() rejection. When the very first request's expire() call fails, the
// key is left without a TTL exactly as before -- but unlike before,
// handleRequest retries expire() on the very next request for that same
// window rather than never calling it again (F-0015's "only call expire on
// requestCount === 1" gate now means "only call expire while this window's
// TTL hasn't yet been confirmed successful", not "only ever try once").
// Once a retry succeeds, the key gets a real expiry entry and becomes
// reclaimable by sweepExpired() again, closing the permanent-leak path this
// finding described.
test("expire() failures on a rate-limit key's first request are retried on every subsequent request until one succeeds, closing the permanent-leak path", async () => {
  const key = 'key-northwind-partner-1'
  const originalNow = clock.now
  // A distinctive, otherwise-unused window timestamp (not the `0` many other
  // tests in this suite use), so this test's rateLimitKey/window pair cannot
  // already be present in handleRequest's module-level confirmed-expiry
  // tracking from an earlier test having successfully called expire() for
  // window 0 on this same apiKey.
  const distinctiveWindowStart = 987654300000
  clock.now = () => distinctiveWindowStart
  const originalExpire = redis.expire.bind(redis)
  const rateLimitKey = `ratelimit:key-northwind-partner-1:${distinctiveWindowStart}`

  let expireCallCount = 0
  let failNextExpireCalls = 2 // simulate the first two attempts rejecting
  redis.expire = async (...args) => {
    expireCallCount++
    if (failNextExpireCalls > 0) {
      failNextExpireCalls--
      throw new Error('transient expire failure')
    }
    return originalExpire(...args)
  }

  try {
    // Request 1: incr() succeeds (key enters the store), but expire() is
    // forced to reject -- exactly the scenario the finding describes. The
    // key exists with no expiry entry yet.
    const first = await handleRequest(key, '/api/notes')
    assert.equal(first.status, 200)
    assert.equal(redis.store.has(rateLimitKey), true)
    assert.equal(redis.expiries.has(rateLimitKey), false)

    // Request 2: still within the same window. F-0015's original
    // (unfixed) gate would never call expire() again here, since
    // requestCount is now 2, not 1. The fix retries anyway -- this second
    // attempt is also forced to fail, so the key is STILL leaked after two
    // requests.
    const second = await handleRequest(key, '/api/notes')
    assert.equal(second.status, 200)
    assert.equal(redis.expiries.has(rateLimitKey), false)

    // Request 3: the retry finally succeeds (failNextExpireCalls is now
    // exhausted). The key now has a real expiry entry.
    const third = await handleRequest(key, '/api/notes')
    assert.equal(third.status, 200)
    assert.equal(redis.expiries.has(rateLimitKey), true)
    assert.equal(expireCallCount, 3)

    // Request 4: the TTL is now confirmed for this window -- expire() must
    // NOT be called again (preserving F-0015's original round-trip-saving
    // intent once a window's TTL is actually established).
    const fourth = await handleRequest(key, '/api/notes')
    assert.equal(fourth.status, 200)
    assert.equal(expireCallCount, 3)

    // The key is now reclaimable by sweepExpired() again, since it has a
    // real expiry entry -- proving the permanent-leak path is closed, not
    // merely delayed.
    redis.expiries.set(rateLimitKey, -1) // force it into the past
    redis.sweepExpired()
    assert.equal(redis.store.has(rateLimitKey), false)
    assert.equal(redis.expiries.has(rateLimitKey), false)
  } finally {
    clock.now = originalNow
    redis.expire = originalExpire
  }
})
