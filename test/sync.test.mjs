import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const syncScript = fileURLToPath(new URL('../src/sync.mjs', import.meta.url))

/** Runs the sync on a temporary config file and returns what it wrote. */
function runSync(config, ...args) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sync-test-'))
  const file = path.join(dir, 'opencode.json')
  try {
    if (config) writeFileSync(file, JSON.stringify(config))
    const env = { ...process.env }
    delete env.VENICE_WEB_PORT
    delete env.VENICE_WEB_PROVIDER_ID
    const run = spawnSync(process.execPath, [syncScript, '--config', file, ...args], { encoding: 'utf8', env })
    assert.equal(run.status, 0, run.stderr)
    return JSON.parse(readFileSync(file, 'utf8'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const withBase = (baseURL) => ({ provider: { 'venice-web': { options: { baseURL }, models: {} }, other: { keep: true } } })
const baseOf = (config) => config.provider['venice-web'].options.baseURL

test('sync writes the local proxy address by default and keeps other providers', () => {
  assert.equal(baseOf(runSync(null)), 'http://127.0.0.1:3456/v1')
  const written = runSync(withBase('http://localhost:9999/v1'))
  assert.equal(baseOf(written), 'http://127.0.0.1:3456/v1')
  assert.deepEqual(written.provider.other, { keep: true })
})

test('sync keeps a base URL that points at another machine', () => {
  assert.equal(baseOf(runSync(withBase('http://192.168.1.20:3456/v1'))), 'http://192.168.1.20:3456/v1')
  assert.equal(baseOf(runSync(withBase('not a url'))), 'http://127.0.0.1:3456/v1')
})

test('sync --base-url replaces whatever was there', () => {
  assert.equal(baseOf(runSync(withBase('http://192.168.1.20:3456/v1'), '--base-url', 'http://10.0.0.5:4000/v1')), 'http://10.0.0.5:4000/v1')
  assert.equal(baseOf(runSync(null, '--base-url', 'http://10.0.0.5:4000/v1')), 'http://10.0.0.5:4000/v1')
})
