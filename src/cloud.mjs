#!/usr/bin/env node
/**
 * cloud.mjs - public-host wrapper around the venice-web proxy.
 *
 * Adds what a server on the internet needs and a local checkout does not:
 *   - binds 0.0.0.0:$PORT (Render, Railway, any PaaS)
 *   - Bearer API key gate on every data route (VENICE_API_KEY)
 *   - session can be injected at boot (VENICE_SESSION_JSON) or later through
 *     POST /admin/session, so a new cookie never needs a redeploy
 *   - permissive CORS so browser clients can call it
 *
 * Everything else is the upstream proxy in src/lib/server.mjs.
 */
import { createServer as createHttpServer } from 'node:http'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { timingSafeEqual } from 'node:crypto'
import path from 'node:path'
import { createServer } from './lib/server.mjs'
import { sessionFile, requestTimeoutMs, providerID } from './lib/config.mjs'
import { log, warn } from './lib/log.mjs'
import { loadSession, resetSessionCache, mintToken } from './lib/venice.mjs'
import { modelIds } from './lib/models.mjs'

const API_KEY = process.env.VENICE_API_KEY || ''
const LISTEN_HOST = process.env.HOST || '0.0.0.0'
const LISTEN_PORT = Number(process.env.PORT || process.env.VENICE_WEB_PORT || 10000)

function safeEqual(a, b) {
  const ab = Buffer.from(String(a))
  const bb = Buffer.from(String(b))
  if (ab.length !== bb.length) return false
  return timingSafeEqual(ab, bb)
}

function givenKey(req) {
  const header = String(req.headers.authorization || '')
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (match) return match[1].trim()
  const alt = req.headers['x-api-key']
  return typeof alt === 'string' ? alt.trim() : ''
}

function authorized(req) {
  if (!API_KEY) return false
  return safeEqual(givenKey(req), API_KEY)
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  })
  res.end(payload)
}

function cors(res) {
  res.setHeader('access-control-allow-origin', '*')
  res.setHeader('access-control-allow-headers', 'authorization,content-type,x-api-key')
  res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS')
  res.setHeader('access-control-max-age', '86400')
}

async function readBody(req, limit = 1_000_000) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function writeSession(raw) {
  let client = ''
  let userAgent = ''
  let email = ''
  let veniceAuth = ''
  let data = null
  try {
    data = JSON.parse(raw)
  } catch {
    data = null
  }
  if (data && typeof data === 'object') {
    client = data.client || ''
    userAgent = data.userAgent || data.ua || ''
    email = data.email || ''
    veniceAuth = data.veniceAuth || ''
  } else {
    // a raw cookie header, e.g. "__client=eyJ..."
    const cookie = String(raw)
    const clientMatch = /__client=([^;\s]+)/.exec(cookie)
    const walletMatch = /__venice-auth\.session-token=([^;\s]+)/.exec(cookie)
    if (clientMatch) client = decodeURIComponent(clientMatch[1])
    if (walletMatch) veniceAuth = decodeURIComponent(walletMatch[1])
    const uaMatch = /user-agent:\s*(.+)/i.exec(cookie)
    if (uaMatch) userAgent = uaMatch[1].trim()
  }
  if (!client && !veniceAuth) throw new Error('no __client or __venice-auth.session-token found in the payload')
  if (!userAgent) {
    userAgent =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  }
  const session = { client, userAgent, email, savedAt: new Date().toISOString() }
  if (veniceAuth) session.veniceAuth = veniceAuth
  await mkdir(path.dirname(sessionFile), { recursive: true })
  await writeFile(sessionFile, JSON.stringify(session, null, 1), { mode: 0o600 })
  resetSessionCache()
  return { email, hasClient: !!client, hasWallet: !!veniceAuth }
}

async function bootstrapSession() {
  const raw = process.env.VENICE_SESSION_JSON
  if (!raw || !raw.trim()) {
    log('no VENICE_SESSION_JSON at boot; waiting for POST /admin/session')
    return
  }
  try {
    const info = await writeSession(raw)
    log(`session written from env (client=${info.hasClient} wallet=${info.hasWallet})`)
  } catch (error) {
    warn('could not use VENICE_SESSION_JSON:', error.message)
  }
}

const http = createHttpServer({ requestTimeout: 0, headersTimeout: 0 })
const handler = createServer()

http.on('request', (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost')
  cors(res)

  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    return res.end()
  }

  // Public liveness probe: no account details, nothing to leak.
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/healthz')) {
    return sendJson(res, 200, {
      ok: true,
      service: 'venice-web',
      models: modelIds.length,
      uptimeSeconds: Math.round(process.uptime()),
    })
  }

  if (!API_KEY) {
    return sendJson(res, 503, { error: { message: 'server has no VENICE_API_KEY configured', type: 'config_error' } })
  }
  if (!authorized(req)) {
    return sendJson(res, 401, { error: { message: 'invalid API key', type: 'invalid_request_error' } })
  }

  if (req.method === 'GET' && url.pathname === '/admin/status') {
    return loadSession()
      .then((session) =>
        sendJson(res, 200, {
          session: !!session,
          account: session?.email || (session?.veniceAuth ? 'wallet' : null),
          savedAt: session?.savedAt ?? null,
          models: modelIds.length,
          provider: providerID,
        }),
      )
      .catch(() => sendJson(res, 200, { session: false, models: modelIds.length, provider: providerID }))
  }

  if (req.method === 'POST' && url.pathname === '/admin/session') {
    return readBody(req)
      .then(async (body) => {
        const info = await writeSession(body)
        mintToken()
          .then((token) => log(token ? 'Clerk token minted after session update' : 'wallet session: no token to mint'))
          .catch((error) => warn('token mint failed after session update:', error.message))
        return sendJson(res, 200, { saved: true, ...info })
      })
      .catch((error) => sendJson(res, 400, { error: { message: error.message } }))
  }

  handler(req, res).catch((error) => {
    warn('unhandled error:', error.stack ?? error.message)
    if (!res.headersSent) sendJson(res, 500, { error: { message: error.message } })
    else res.end()
  })
})

await bootstrapSession()

http.listen(LISTEN_PORT, LISTEN_HOST, async () => {
  log(`venice-web cloud proxy on http://${LISTEN_HOST}:${LISTEN_PORT}/v1 - ${modelIds.length} free web models`)
  log(`session file: ${sessionFile}`)
  const session = await loadSession().catch((error) => {
    warn('could not read the session:', error.message)
    return null
  })
  if (!session) {
    warn('no usable session yet - POST /admin/session with the cookie to add one')
    return
  }
  log(`account: ${session.email || session.uid || 'unknown'}`)
  mintToken()
    .then((token) => log(token ? 'Clerk session token ready' : 'wallet session: requests carry the session cookie, no token to mint'))
    .catch((error) => warn('token mint failed:', error.message))
})

http.keepAliveTimeout = 65_000
http.requestTimeout = 0
http.setTimeout?.(Math.max(requestTimeoutMs, 0))

// A free Render instance spins down after 15 minutes without traffic. A request
// to our own public URL counts as traffic, so the process pings itself well
// inside that window and never goes idle.
const keepaliveUrl = (process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '')
if (keepaliveUrl) {
  const ping = () => {
    fetch(`${keepaliveUrl}/healthz`, { signal: AbortSignal.timeout(20000) }).catch(() => {})
  }
  setInterval(ping, 10 * 60 * 1000).unref()
  log(`self-ping every 10 min: ${keepaliveUrl}/healthz`)
}

const shutdown = () => http.close(() => process.exit(0))
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
