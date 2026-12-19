import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { clientFromString, veniceAuthFromString } from '../src/lib/cookies.mjs'
import { captureRotatedCookies, clerkHasNoSession, isWalletSession, sessionCookie } from '../src/lib/venice.mjs'

const veniceModule = pathToFileURL(fileURLToPath(new URL('../src/lib/venice.mjs', import.meta.url))).href

test('veniceAuthFromString parses a cookie header and a JSON export', () => {
  assert.equal(veniceAuthFromString('__venice-auth.session-token=abc123'), 'abc123')
  assert.equal(veniceAuthFromString('other=1; __venice-auth.session-token=tok; x=2'), 'tok')
  assert.equal(veniceAuthFromString('cookie: __venice-auth.session-token=tok2'), 'tok2')
  assert.equal(
    veniceAuthFromString(JSON.stringify([{ name: '__venice-auth.session-token', value: 'json-tok' }])),
    'json-tok',
  )
  assert.throws(() => veniceAuthFromString('__client=only-clerk'), /no __venice-auth.session-token/)
})

test('clientFromString still parses the Clerk cookie next to a wallet one', () => {
  assert.equal(clientFromString('__client=clerk-tok; __venice-auth.session-token=wallet-tok'), 'clerk-tok')
})

test('only authType venice-auth counts as a wallet session', () => {
  assert.equal(isWalletSession({ authType: 'venice-auth' }), true)
  assert.equal(isWalletSession({ authType: 'clerk' }), false)
  assert.equal(isWalletSession({}), false)
})

test('clerkHasNoSession: only an answer about the session lets the wallet cookie stand in', () => {
  // no active session, or the cookie turned down: what a wallet sign-in looks like
  assert.equal(clerkHasNoSession({ noSession: true }), true)
  assert.equal(clerkHasNoSession({ status: 401 }), true)
  assert.equal(clerkHasNoSession({ status: 403 }), true)
  // says nothing about the session, so it must never switch the account
  assert.equal(clerkHasNoSession({ status: 403, challenged: true }), false)
  assert.equal(clerkHasNoSession({ status: 429 }), false)
  assert.equal(clerkHasNoSession({ status: 500 }), false)
  assert.equal(clerkHasNoSession({ status: 503 }), false)
  assert.equal(clerkHasNoSession(new TypeError('fetch failed')), false)
  // Clerk found an active session, then the mint failed: an account problem
  assert.equal(clerkHasNoSession(new Error('could not mint a session token (HTTP 401)')), false)
  assert.equal(clerkHasNoSession(null), false)
})

// readSession resolves the session file from config at import time, so each
// case runs in a subprocess with VENICE_WEB_SESSION pointing at a temp file.
function readSessionWith(state) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wallet-session-test-'))
  try {
    const file = path.join(dir, 'session.json')
    writeFileSync(file, JSON.stringify(state))
    const runner = path.join(dir, 'runner.mjs')
    writeFileSync(runner, `
      import { readSession } from ${JSON.stringify(veniceModule)}
      try {
        const s = await readSession()
        console.log(JSON.stringify({ ok: true, authType: s.authType ?? null, hasVeniceAuth: !!s.veniceAuth, hasClient: !!s.client }))
      } catch (error) {
        console.log(JSON.stringify({ ok: false, signIn: !!error.signIn }))
      }
    `)
    const run = spawnSync(process.execPath, [runner], {
      encoding: 'utf8',
      env: { ...process.env, VENICE_WEB_SESSION: file },
    })
    assert.equal(run.status, 0, run.stderr)
    return JSON.parse(run.stdout.trim())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a wallet session file is accepted without a Clerk client cookie', () => {
  const state = { version: 1, authType: 'venice-auth', userAgent: 'UA', veniceAuth: 'tok', uid: '0xabc', email: '' }
  assert.deepEqual(readSessionWith(state), { ok: true, authType: 'venice-auth', hasVeniceAuth: true, hasClient: false })
})

test('a Clerk session file still works, and an incomplete one is a sign-in error', () => {
  assert.deepEqual(
    readSessionWith({ userAgent: 'UA', client: 'tok' }),
    { ok: true, authType: null, hasVeniceAuth: false, hasClient: true },
  )
  assert.deepEqual(readSessionWith({ userAgent: 'UA' }), { ok: false, signIn: true })
})

test('sessionCookie sends exactly the session cookie(s), Clerk shape unchanged', () => {
  // byte-identical to the pre-wallet header for a Clerk session
  assert.equal(sessionCookie({ client: 'c' }), '__client=c')
  assert.equal(sessionCookie({ veniceAuth: 'w' }), '__venice-auth.session-token=w')
  assert.equal(sessionCookie({ client: 'c', veniceAuth: 'w' }), '__client=c; __venice-auth.session-token=w')
  assert.equal(sessionCookie({}), '')
})

test('captureRotatedCookies keeps rotated Clerk and wallet cookies and ignores the rest', () => {
  const headers = new Headers()
  headers.append('set-cookie', '__client=new-clerk; Path=/; HttpOnly')
  headers.append('set-cookie', '__venice-auth.session-token=new-wallet; Path=/')
  headers.append('set-cookie', '__cf_bm=cloudflare; Path=/')
  const session = { client: 'old-clerk', veniceAuth: 'old-wallet' }
  assert.equal(captureRotatedCookies(session, headers), true)
  assert.deepEqual(session, { client: 'new-clerk', veniceAuth: 'new-wallet' })
  // unchanged values are not a change (no session rewrite on every request)
  assert.equal(captureRotatedCookies(session, headers), false)
})

// Same subprocess pattern as readSessionWith: mintToken must not touch the
// network for a wallet session, because there is no Clerk JWT to mint (and
// inference must never send the opaque wallet token as a Bearer).
function mintWith(state) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wallet-mint-test-'))
  try {
    const file = path.join(dir, 'session.json')
    writeFileSync(file, JSON.stringify(state))
    const runner = path.join(dir, 'runner.mjs')
    writeFileSync(runner, `
      import { mintToken } from ${JSON.stringify(veniceModule)}
      const access = await mintToken()
      console.log(JSON.stringify({ isNull: access === null, type: typeof access }))
    `)
    const run = spawnSync(process.execPath, [runner], {
      encoding: 'utf8',
      env: { ...process.env, VENICE_WEB_SESSION: file },
    })
    assert.equal(run.status, 0, run.stderr)
    return JSON.parse(run.stdout.trim())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('mintToken returns null for a wallet session, so no Bearer header is sent', () => {
  const state = { version: 1, authType: 'venice-auth', userAgent: 'UA', veniceAuth: 'tok', uid: '0xabc', email: '' }
  assert.deepEqual(mintWith(state), { isNull: true, type: 'object' })
})
