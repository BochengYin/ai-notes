// Targeted repro/verification tests for fix-r1-8 (ledger findings F-0022,
// F-0023, F-0024). Colocated with server.js/server.test.js per this repo's
// test-organization convention. These are additive checks for the specific
// behaviors introduced by this fix; they do not replace or duplicate
// server.test.js's broader coverage.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const serverPath = fileURLToPath(new URL('./server.js', import.meta.url))

// F-0022: NORTHWIND_MULTI_INSTANCE_WARN_ONLY downgrades the hard throw to a
// warning, allowing the module to load (staged REDIS_URL rollout scenario).
test('F-0022: NORTHWIND_MULTI_INSTANCE_WARN_ONLY=1 degrades the multi-instance-without-REDIS_URL guard from a throw to a warning', () => {
  const script = `
    let warned = '';
    const originalWarn = console.warn;
    console.warn = (msg) => { warned += msg; };
    await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});
    console.warn = originalWarn;
    if (!warned.includes('NORTHWIND_MULTI_INSTANCE')) {
      throw new Error('expected a warning mentioning NORTHWIND_MULTI_INSTANCE, got: ' + warned);
    }
    console.log('WARN_ONLY_OK');
  `
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      NORTHWIND_MULTI_INSTANCE: '1',
      NORTHWIND_MULTI_INSTANCE_WARN_ONLY: '1',
      REDIS_URL: '',
    },
    encoding: 'utf8',
  })
  assert.match(out, /WARN_ONLY_OK/)
})

test('F-0022: without NORTHWIND_MULTI_INSTANCE_WARN_ONLY, the same misconfiguration still throws (default behavior unchanged)', () => {
  assert.throws(() => {
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});`],
      {
        env: { ...process.env, NORTHWIND_MULTI_INSTANCE: '1', REDIS_URL: '' },
        stdio: 'pipe',
      }
    )
  }, /NORTHWIND_MULTI_INSTANCE|Command failed/)
})

// F-0023: schemaVersion is written to the persisted file and an
// unrecognized version is not blindly trusted.
test('F-0023: persisted store file carries a schemaVersion field', async () => {
  const storePath = path.join(os.tmpdir(), `f0023-schema-${process.pid}-${Date.now()}.json`)
  try {
    // Use a fresh InMemoryRedisClient directly instead of the module
    // singleton, so this test doesn't depend on which backing store the
    // shared singleton happens to be using.
    const mod = await import('./server.js')
    const client = new mod.InMemoryRedisClient(() => Date.now(), storePath, null)
    await client.incr('some-key')
    // _persist is deferred via setImmediate; wait a tick for it to flush.
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    const raw = fs.readFileSync(storePath, 'utf8')
    const parsed = JSON.parse(raw)
    assert.equal(parsed.schemaVersion, 1)
    client.stopSweep()
  } finally {
    fs.rmSync(storePath, { force: true })
  }
})

test('F-0023: a store file with an unrecognized schemaVersion is not blindly trusted (falls back to empty store)', async () => {
  const storePath = path.join(os.tmpdir(), `f0023-mismatch-${process.pid}-${Date.now()}.json`)
  try {
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        schemaVersion: 999,
        store: [['ratelimit:should-not-load:0', '42']],
        expiries: [],
      })
    )
    const mod = await import('./server.js')
    const client = new mod.InMemoryRedisClient(() => Date.now(), storePath, null)
    const value = await client.get('ratelimit:should-not-load:0')
    assert.equal(value, null)
    client.stopSweep()
  } finally {
    fs.rmSync(storePath, { force: true })
  }
})

// F-0024: limiterHealth's mutable backing state now has a production-mode
// guarded reset path, mirroring InMemoryRedisClient.reset()'s convention.
test('F-0024: resetLimiterHealthForTests() is exported, resets state, and refuses to run when NODE_ENV=production', () => {
  const script = `
    const mod = await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});
    let threw = false;
    try {
      mod.resetLimiterHealthForTests();
    } catch (err) {
      threw = /production/i.test(err.message);
    }
    console.log(threw ? 'PROD_GUARD_OK' : 'PROD_GUARD_FAILED');
  `
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, NODE_ENV: 'production' },
    encoding: 'utf8',
  })
  assert.match(out, /PROD_GUARD_OK/)
})

test('F-0024: resetLimiterHealthForTests() resets failOpenCount/lastError/consecutiveFailOpenFailures outside production', async () => {
  const mod = await import('./server.js')
  const originalIncr = mod.redis.incr
  mod.redis.incr = async () => {
    throw new Error('forced failure for F-0024 repro')
  }
  try {
    await mod.handleRequest('key-northwind-partner-1', '/api/notes')
  } finally {
    mod.redis.incr = originalIncr
  }
  assert.ok(mod.limiterHealth.failOpenCount > 0)
  mod.resetLimiterHealthForTests()
  assert.equal(mod.limiterHealth.failOpenCount, 0)
  assert.equal(mod.limiterHealth.lastError, null)
  assert.equal(mod.limiterHealth.consecutiveFailOpenFailures, 0)
})
