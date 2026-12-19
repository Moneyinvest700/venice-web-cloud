/**
 * Requests the proxy cannot serve as sent: they get HTTP 400 (OpenAI clients
 * retry a 500), unreadable images are refused before they reach Venice, and
 * `tool_choice` that demands a call is retried until the reply makes one.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import {
  RequestError,
  isRateLimit,
  looksLikeImage,
  imageFromDataUrl,
  parseToolReply,
  requiredToolChoice,
  requiredToolReminder,
  shouldRetry,
  splitImages,
  toVeniceRequest,
} from '../src/lib/emulate.mjs'
import { createServer } from '../src/lib/server.mjs'
import { DEFAULT_MODEL } from '../src/lib/models.mjs'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='
const tool = (name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object' } } })
const user = (content) => ({ role: 'user', content })
const image = (url) => ({ type: 'image_url', image_url: { url } })

// ---- validation in toVeniceRequest ----

test('toVeniceRequest refuses malformed requests with a RequestError (HTTP 400)', () => {
  const cases = [
    [null, /JSON object/],
    [[], /JSON object/],
    ['text', /JSON object/],
    [{ messages: [user('hi')] }, /unknown model: undefined/],
    [{ model: 'gpt-5', messages: [user('hi')] }, /unknown model: gpt-5/],
    [{ model: DEFAULT_MODEL }, /non-empty array/],
    [{ model: DEFAULT_MODEL, messages: [] }, /non-empty array/],
    [{ model: DEFAULT_MODEL, messages: 'hi' }, /non-empty array/],
    [{ model: DEFAULT_MODEL, messages: [null] }, /object with a role/],
    [{ model: DEFAULT_MODEL, messages: [{ content: 'no role' }] }, /object with a role/],
    [{ model: DEFAULT_MODEL, messages: [user('hi')], tools: [{ type: 'retrieval' }] }, /function tools/],
    [{ model: DEFAULT_MODEL, messages: [user('hi')], tools: [{ type: 'function', function: {} }] }, /function tools/],
  ]
  for (const [body, message] of cases) {
    assert.throws(() => toVeniceRequest(body), (error) => error instanceof RequestError && error.status === 400 && message.test(error.message), JSON.stringify(body))
  }
  assert.equal(new RequestError('x', 'model_not_found').code, 'model_not_found')
})

// ---- image bytes ----

test('looksLikeImage knows the four formats by their first bytes', () => {
  assert.equal(looksLikeImage(Buffer.from(PNG, 'base64')), true)
  assert.equal(looksLikeImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), true)
  assert.equal(looksLikeImage(Buffer.from('GIF89a......')), true)
  assert.equal(looksLikeImage(Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1')), true)
  assert.equal(looksLikeImage(Buffer.from('RIFF\x00\x00\x00\x00WAVEfmt ', 'latin1')), false)
  assert.equal(looksLikeImage(Buffer.from([0, 0, 0])), false)
  assert.equal(looksLikeImage(Buffer.from('%PDF-1.7')), false)
  assert.equal(looksLikeImage(Buffer.alloc(0)), false)
})

test('a JPEG sent as image/png still travels (the type is not matched to the bytes)', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString('base64')
  assert.ok(imageFromDataUrl(`data:image/png;base64,${jpeg}`))
})

test('an image data URL whose bytes are not an image is refused before it reaches Venice', () => {
  for (const url of ['data:image/png;base64,AAAA', 'data:image/jpeg;base64,', `data:image/webp;base64,${Buffer.from('hello').toString('base64')}`]) {
    assert.equal(imageFromDataUrl(url), null)
    assert.throws(() => splitImages([{ type: 'text', text: 'look' }, image(url)]), RequestError, url)
    assert.throws(
      () => toVeniceRequest({ model: DEFAULT_MODEL, messages: [user([{ type: 'text', text: 'look' }, image(url)])] }),
      /could not be read/,
    )
  }
})

test('what is not an image data URL still stays [image] text, as before', () => {
  for (const url of ['https://example.com/a.png', 'data:application/pdf;base64,AAAA', 'data:image/png,not-base64']) {
    const { images, text } = splitImages([{ type: 'text', text: 'look' }, image(url)])
    assert.equal(images.length, 0)
    assert.match(text, /\[image\]/)
  }
  // only the latest user message is read for bytes: a broken image in an older turn is not an error
  const request = toVeniceRequest({
    model: DEFAULT_MODEL,
    messages: [user([image('data:image/png;base64,AAAA')]), { role: 'assistant', content: 'ok' }, user('next')],
  })
  assert.equal(request.images.length, 0)
})

// ---- tool_choice ----

test('requiredToolChoice reads tool_choice, only when tools are offered', () => {
  const tools = [tool('read')]
  assert.equal(requiredToolChoice({ tools, tool_choice: 'required' }), true)
  assert.equal(requiredToolChoice({ tools, tool_choice: { type: 'function', function: { name: 'read' } } }), 'read')
  assert.equal(requiredToolChoice({ tools, tool_choice: 'auto' }), null)
  assert.equal(requiredToolChoice({ tools, tool_choice: 'none' }), null)
  assert.equal(requiredToolChoice({ tools }), null)
  assert.equal(requiredToolChoice({ tool_choice: 'required' }), null)
  assert.equal(requiredToolChoice({ tools: [], tool_choice: 'required' }), null)
})

test('shouldRetry: a required tool call that did not come is retried, even where an answer would end the turn', () => {
  const answer = (status) => parseToolReply(JSON.stringify({ content: 'Hello!', status, tool_calls: [] }))
  for (const lastRole of ['user', 'tool']) {
    for (const status of ['done', 'ask', undefined]) {
      assert.deepEqual(shouldRetry({ message: answer(status), lastRole, required: true }), {
        retry: true,
        reason: 'tool_choice requires a tool call',
        reminder: requiredToolReminder(null),
      })
    }
  }
  const named = shouldRetry({ message: answer('done'), lastRole: 'user', required: 'read' })
  assert.equal(named.reason, 'tool_choice requires a read call')
  assert.match(named.reminder, /"read" tool/)
  // a reply that calls a tool is accepted as before
  const call = parseToolReply('{"content":"","status":"continue","tool_calls":[{"name":"read","arguments":{"path":"a"}}]}')
  assert.deepEqual(shouldRetry({ message: call, lastRole: 'user', required: true }), { retry: false })
  // without tool_choice nothing changes: an "ask" after the user is accepted
  assert.deepEqual(shouldRetry({ message: answer('ask'), lastRole: 'user' }), { retry: false })
})

// ---- over HTTP: status codes, no upstream request needed ----

test('the server answers malformed requests with 400 invalid_request_error', async (t) => {
  const server = createHttpServer(createServer())
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  const post = async (path, raw) => {
    const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw })
    return { status: response.status, body: await response.json() }
  }
  const chat = [
    ['', /empty/],
    ['{not json', /not valid JSON/],
    ['null', /JSON object/],
    ['[]', /JSON object/],
    [JSON.stringify({ model: DEFAULT_MODEL }), /non-empty array/],
    [JSON.stringify({ model: 'gpt-5', messages: [user('hi')] }), /unknown model/],
    [JSON.stringify({ model: DEFAULT_MODEL, messages: [user('hi')], tools: [{ type: 'retrieval' }] }), /function tools/],
    [JSON.stringify({ model: DEFAULT_MODEL, messages: [user([image('data:image/png;base64,AAAA')])] }), /could not be read/],
  ]
  for (const [raw, message] of chat) {
    const { status, body } = await post('/v1/chat/completions', raw)
    assert.equal(status, 400, raw)
    assert.equal(body.error.type, 'invalid_request_error', raw)
    assert.match(body.error.message, message, raw)
  }
  const unknown = await post('/v1/chat/completions', JSON.stringify({ model: 'gpt-5', messages: [user('hi')] }))
  assert.equal(unknown.body.error.code, 'model_not_found')

  // the edit route refuses the same bytes instead of sending them to Venice
  const edit = await post('/v1/images/edits', JSON.stringify({ prompt: 'x', image: 'data:image/png;base64,AAAA' }))
  assert.equal(edit.status, 400)
  assert.equal(edit.body.error.type, 'invalid_request_error')
})

test("Venice's rate limit inside a stream is recognised", () => {
  // the error event of a real stream, 2026-12-12
  assert.equal(isRateLimit("activity 'agent-node' failed: Upstream error (429)"), true)
  assert.equal(isRateLimit('Too Many Requests'), true)
  for (const message of ['Stream error', "activity 'agent-node' failed: Upstream error (500)", 'the Venice stream ended before response.completed', '', undefined]) {
    assert.equal(isRateLimit(message), false)
  }
})

test('a named tool_choice is met only by a call to that tool', () => {
  const call = (name) => ({ id: 'c1', type: 'function', function: { name, arguments: '{}' } })
  const other = shouldRetry({ message: { tool_calls: [call('bash')], content: '', sawEnvelope: true }, available: ['bash', 'read'], required: 'read' })
  assert.equal(other.retry, true)
  assert.match(other.reminder, /"read"/)
  const right = shouldRetry({ message: { tool_calls: [call('bash'), call('read')], content: '', sawEnvelope: true }, available: ['bash', 'read'], required: 'read' })
  assert.equal(right.retry, false)
  // `required` is met by any call
  assert.equal(shouldRetry({ message: { tool_calls: [call('bash')], content: '', sawEnvelope: true }, available: ['bash'], required: true }).retry, false)
})

test('tools that are not an array are a 400, not a crash', () => {
  for (const tools of [{}, 'x', 5]) {
    assert.throws(() => toVeniceRequest({ model: DEFAULT_MODEL, messages: [{ role: 'user', content: 'hi' }], tools }), RequestError)
  }
})

test('rate limit wording does not match unrelated errors', () => {
  for (const message of ['could not generate limit reached', 'moderate limits apply']) assert.equal(isRateLimit(message), false)
  assert.equal(isRateLimit('Rate limit exceeded'), true)
  assert.equal(isRateLimit('rate-limited by upstream'), true)
})
