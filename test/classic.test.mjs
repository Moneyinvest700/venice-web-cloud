import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CLASSIC_PATH,
  answerStarted,
  classicReader,
  hasRewrittenCaret,
  decodeTextDocument,
  documentExtractionRequest,
  documentMessage,
  mergeRuns,
  isTextDocument,
  parsedDocument,
  samplingOptions,
  toClassicRequest,
} from '../src/lib/classic.mjs'
import { toVeniceRequest, withRetryReminder } from '../src/lib/emulate.mjs'
import { DEFAULT_MODEL, DEFAULT_SMALL_MODEL, MODELS, openCodeLimit, routeFor } from '../src/lib/models.mjs'
import { collectStream } from '../src/lib/server.mjs'

const enc = new TextEncoder()
const feedAll = (reader, text, split = 7) => {
  const out = []
  const bytes = enc.encode(text)
  for (let i = 0; i < bytes.length; i += split) out.push(...reader.feed(bytes.slice(i, i + split), false))
  out.push(...reader.feed(new Uint8Array(), true))
  return out
}

/** A real classic stream (qwen3-5-35b-a3b, "Reply with exactly: PONG", 2026-11-25). */
const PONG = [
  '{"kind":"meta","references":[],"servingModelId":"qwen3-5-35b-a3b","servingModelName":"Qwen 3.5 35B A3B"}',
  '{"kind":"meta","augmented":false,"references":[],"completion_id":"chatcmpl-b0352168a16fd5311737cafb81db835c"}',
  '{"kind":"meta","augmented":false,"references":[],"thinking":true}',
  '{"content":"P","kind":"content"}',
  '{"content":"ONG","kind":"content"}',
  '{"kind":"meta","references":[],"servingModelId":"qwen3-5-35b-a3b","servingModelName":"Qwen 3.5 35B A3B"}',
  '',
].join('\n')

test('classicReader: content deltas, serving model, completion at a clean end', () => {
  const events = feedAll(classicReader(), PONG)
  assert.deepEqual(
    events.filter((event) => event.type === 'response.output_text.delta').map((event) => event.delta),
    ['P', 'ONG'],
  )
  assert.equal(events.find((event) => event.type === 'veniceai:serving_model').model, 'qwen3-5-35b-a3b')
  assert.equal(events.at(-1).type, 'response.completed')
})

test('classicReader: reasoning_content becomes reasoning, status lines and junk are ignored', () => {
  const events = feedAll(
    classicReader(),
    '{"content":"","kind":"content","reasoning_content":"think"}\n{"kind":"status","content":"processing"}\nnot json\n{"content":"391","kind":"content","reasoning_content":""}',
  )
  assert.deepEqual(
    events.map((event) => [event.type, event.delta]),
    [
      ['response.reasoning_text.delta', 'think'],
      ['response.output_text.delta', '391'],
      ['response.completed', undefined],
    ],
  )
})

test('classicReader: an error line is an error event and no completion', () => {
  const events = feedAll(classicReader(), '{"error":"Internal server error"}\n')
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'error')
  assert.match(events[0].message, /Internal server error/)
})

test('toClassicRequest: system prompt string, roles, settings that keep the route honest', () => {
  const { request } = toVeniceRequest({
    model: 'venice-uncensored-1-2',
    messages: [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'My name is Rafael.' },
      { role: 'assistant', content: 'Hi Rafael.' },
      { role: 'user', content: 'What is my name?' },
    ],
  })
  const body = toClassicRequest(request, { sampling: { temperature: 0.2 } })
  assert.equal(body.modelId, 'venice-uncensored-1-2')
  assert.equal(body.systemPrompt, 'Be brief.')
  assert.equal(body.includeVeniceSystemPrompt, false)
  assert.equal(body.enableLargeContextChat, true)
  assert.equal(body.webEnabled, false)
  assert.equal(body.conversationType, 'text')
  assert.equal(body.isCharacter, false)
  assert.equal(body.reasoning, false)
  assert.equal(body.temperature, 0.2)
  assert.equal(typeof body.requestId, 'string')
  assert.deepEqual(
    body.prompt.map((message) => message.role),
    ['user', 'assistant', 'user'],
  )
  assert.equal(body.prompt[0].content, 'My name is Rafael.')
  assert.match(body.prompt[1].content, /"content":"Hi Rafael\."/) // envelope form, as on the agent route
})

test('toClassicRequest: reasoning follows reasoning_effort', () => {
  const { request } = toVeniceRequest({ model: 'qwen3-5-35b-a3b', reasoning_effort: 'high', messages: [{ role: 'user', content: 'x' }] })
  assert.equal(toClassicRequest(request).reasoning, true)
})

test('toClassicRequest: tool emulation and retry reminders survive the conversion', () => {
  const mapping = toVeniceRequest({
    model: 'qwen3-5-35b-a3b',
    messages: [{ role: 'user', content: 'list files' }],
    tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
  })
  const body = toClassicRequest(withRetryReminder(mapping.request))
  assert.match(body.systemPrompt, /Available tools/)
  // the route keeps only the last of several user messages in a row, so the
  // request and both reminders travel as one message, in order
  assert.equal(body.prompt.length, 1)
  assert.match(body.prompt[0].content, /^list files\n\n\(format reminder\)[\s\S]*\n\n\(act reminder\)/)
})

test('mergeRuns: consecutive same-role messages join, documents stay apart', () => {
  const doc = documentMessage('a.txt', 'A')
  const merged = mergeRuns([
    { role: 'user', content: 'one', imagePath: ['data:a'] },
    { role: 'user', content: 'two', imagePath: ['data:b'] },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'three' },
    doc,
    { role: 'user', content: 'four' },
    { role: 'user', content: '' },
  ])
  assert.deepEqual(merged, [
    { role: 'user', content: 'one\n\ntwo', imagePath: ['data:a', 'data:b'] },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'three' },
    doc,
    { role: 'user', content: 'four' },
  ])
})

test('toClassicRequest: images become data URLs on the message that carries them', () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const mapping = toVeniceRequest({
    model: 'e2ee-qwen3-vl-30b-a3b-p',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is this?' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
        ],
      },
    ],
  })
  const body = toClassicRequest(mapping.request, { images: mapping.images })
  const withImage = body.prompt.filter((message) => message.imagePath)
  assert.equal(withImage.length, 1)
  assert.deepEqual(withImage[0].imagePath, [`data:image/png;base64,${png.toString('base64')}`])
  assert.match(withImage[0].content, /What is this\?/)
})

test('samplingOptions: clamps to what the route accepts and the model can give', () => {
  assert.deepEqual(samplingOptions({}, MODELS['qwen3-5-35b-a3b']), {})
  assert.deepEqual(samplingOptions({ temperature: 9, top_p: 0.5, max_tokens: 99999 }, { output: 16384 }), {
    temperature: 2,
    topP: 0.5,
    maxResponseTokens: 16384,
  })
  assert.deepEqual(samplingOptions({ temperature: -1, max_completion_tokens: 20, max_tokens: 50 }, { output: 100 }), {
    temperature: 0,
    maxResponseTokens: 20,
  })
  assert.deepEqual(samplingOptions({ temperature: 'hot', max_tokens: 0 }), {})
})

test('text documents are decoded locally, others are not', () => {
  assert.equal(isTextDocument('text/markdown'), true)
  assert.equal(isTextDocument('application/json'), true)
  assert.equal(isTextDocument('application/pdf'), false)
  assert.equal(decodeTextDocument(Buffer.from('﻿hello', 'utf8')), 'hello')
})

test('parsedDocument / answerStarted read the agent route document items', () => {
  const done = {
    type: 'response.output_item.done',
    item: { type: 'veniceai:document_parsing', source_media_id: 'm1', status: 'completed', filename: 'report.pdf', extracted_text: 'QUOKKA-2210' },
  }
  assert.deepEqual(parsedDocument(done), { mediaId: 'm1', filename: 'report.pdf', status: 'completed', text: 'QUOKKA-2210' })
  assert.equal(parsedDocument({ type: 'response.output_item.added', item: done.item }), null)
  assert.equal(answerStarted({ type: 'response.output_item.added', item: { type: 'message' } }), true)
  assert.equal(answerStarted({ type: 'response.output_item.added', item: { type: 'veniceai:document_parsing' } }), false)
  const request = documentExtractionRequest([{ mediaId: 'm1', filename: 'report.pdf' }], 'deepseek-v4-1-flash-uncensored')
  assert.deepEqual(request.messages[0].content[0], { type: 'input_file', media_id: 'm1', filename: 'report.pdf' })
})

const streamOf = (text) =>
  new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(text))
      controller.close()
    },
  })

async function drain(generator) {
  const live = []
  for (;;) {
    const step = await generator.next()
    if (step.done) return { state: step.value, live }
    live.push(step.value)
  }
}

test('collectStream reads the classic stream: live content, serving model, terminal', async () => {
  const { state, live } = await drain(collectStream(streamOf(PONG), { route: 'classic', emulatedTools: false, request: {} }, (delta) => delta))
  assert.equal(state.answer, 'PONG')
  assert.equal(state.terminal, true)
  assert.equal(state.servedModel, 'qwen3-5-35b-a3b')
  assert.deepEqual(live, [{ content: 'P' }, { content: 'ONG' }])
})

test('collectStream reports the model the agent route really used', async () => {
  const sse = [
    'event: response.output_item.added',
    'data: {"output_index":1,"item":{"type":"message","id":"agent-node:llm:0"}}',
    '',
    'event: response.output_text.delta',
    'data: {"output_index":1,"delta":"PONG"}',
    '',
    'event: response.output_item.done',
    'data: {"output_index":1,"item":{"type":"message","id":"agent-node:llm:0","status":"completed","model_id":"deepseek-v4-1-flash-uncensored"}}',
    '',
    'event: response.completed',
    'data: {"response":{"status":"completed"}}',
    '',
    '',
  ].join('\n')
  const { state } = await drain(collectStream(streamOf(sse), { emulatedTools: true, request: {} }, () => null))
  assert.equal(state.text, 'PONG')
  assert.equal(state.servedModel, 'deepseek-v4-1-flash-uncensored')
})

test('collectStream notices an agent-route compaction and keeps its summary out of the answer', async () => {
  // shape of a real stream (deepseek-v4-1-flash-uncensored, a 1.5M-character
  // prompt, 2026-11-25), summary shortened
  const sse = [
    'event: veniceai:context_compaction.in_progress',
    'data: {"item_id":"compact_1","message_count":1,"output_index":0}',
    '',
    'event: response.output_item.added',
    'data: {"output_index":0,"item":{"type":"veniceai:compaction","id":"compact_1","status":"completed","summary":"## Summary\\nUser provided content.","original_token_count":469383,"message_count":1}}',
    '',
    'event: response.output_item.done',
    'data: {"output_index":0,"item":{"type":"veniceai:compaction","id":"compact_1","status":"completed","summary":"## Summary\\nUser provided content.","original_token_count":469383,"message_count":1}}',
    '',
    'event: veniceai:context_compaction.done',
    'data: {"item_id":"compact_1","messages_compacted":1,"media_count":0,"output_index":0}',
    '',
    'event: response.output_item.added',
    'data: {"output_index":2,"item":{"type":"message","id":"agent-node:llm:0"}}',
    '',
    'event: response.output_text.delta',
    'data: {"output_index":2,"delta":"CODE=UNKNOWN"}',
    '',
    'event: response.output_item.done',
    'data: {"output_index":2,"item":{"type":"message","id":"agent-node:llm:0","status":"completed","model_id":"deepseek-v4-1-flash-uncensored"}}',
    '',
    'event: response.completed',
    'data: {"response":{"status":"completed"}}',
    '',
    '',
  ].join('\n')
  const { state } = await drain(collectStream(streamOf(sse), { emulatedTools: false, request: {} }, (delta) => delta))
  assert.equal(state.answer, 'CODE=UNKNOWN')
  assert.deepEqual(state.compacted, { originalTokens: 469383, summaryChars: 33 })
})

test('classicReader: the 900-second wall-clock cut is an error, not a finished answer', () => {
  // the last lines of a real classic stream (z-ai-glm-5-3-flash, maxResponseTokens 200000, 2026-11-25)
  const text = [
    '{"content":"46996\n","kind":"content"}',
    '{"kind":"error","code":"stream_over_activity_timeout","error":"Streaming request exceeded the 900 second wall-clock limit."}',
    '',
  ].join('\n')
  const events = feedAll(classicReader(), text)
  assert.equal(events.at(-1).type, 'error')
  assert.match(events.at(-1).message, /900 second/)
  assert.ok(!events.some((event) => event.type === 'response.completed'))
})


test('each model takes the route that really serves it', () => {
  // the agent route answers every id it does not run itself with DeepSeek
  assert.equal(routeFor(DEFAULT_MODEL), 'agent')
  assert.equal(routeFor('qwen3-5-35b-a3b'), 'classic')
  assert.equal(routeFor('zai-org-glm-5.2'), 'classic')
  const agent = Object.keys(MODELS).filter((id) => routeFor(id) === 'agent')
  assert.deepEqual(agent, ['deepseek-v4-1-flash-free', 'deepseek-v4-1-flash', 'z-ai-glm-5-3-flash'])
})

test('VENICE_WEB_CHAT_ROUTE sends every model down one route', () => {
  assert.equal(routeFor(DEFAULT_MODEL, 'classic'), 'classic')
  assert.equal(routeFor('qwen3-5-35b-a3b', 'agent'), 'agent')
  // anything else is not an override
  assert.equal(routeFor('qwen3-5-35b-a3b', 'auto'), 'classic')
  assert.equal(routeFor(DEFAULT_MODEL, ''), 'agent')
})

test('the default models are still in the catalogue', () => {
  assert.ok(MODELS[DEFAULT_MODEL])
  assert.ok(MODELS[DEFAULT_SMALL_MODEL])
})

test('OpenCode is told the window a route really reads, not the catalogue context', () => {
  // measured 2026-12-12: the classic route read the last ~136k characters for this model
  assert.deepEqual(openCodeLimit(MODELS['qwen3-5-35b-a3b']), { context: 32000, output: 6400 })
  // an output limit below a fifth of the window is kept
  assert.deepEqual(openCodeLimit(MODELS['e2ee-qwen3-vl-30b-a3b-p']), { context: 22000, output: 4096 })
  // no measured window: the catalogue limits
  assert.deepEqual(openCodeLimit({ context: 524288, output: 32768 }), { context: 524288, output: 32768 })
})

test('every model has a measured window no larger than its catalogue context', () => {
  const bad = Object.entries(MODELS)
    .filter(([, model]) => !(model.window > 0 && model.window <= model.context))
    .map(([id]) => id)
  assert.deepEqual(bad, [])
})

test('a caret pattern the classic route rewrote is recognised', () => {
  // real replies, 2026-12-12: the model was asked to repeat /^4[0-9][0-9]$/ and ^4 [a]
  assert.equal(hasRewrittenCaret("awk '$9 ~ /^1^[0-9][0-9]$/ {c++}'"), true)
  assert.equal(hasRewrittenCaret('E ^1^ [a]'), true)
  // patterns the route leaves alone
  for (const text of ['/^4[0-9]/', 'x^4[a]', '^4(a)', '[4] [^4] ^4^', '^a[0-9]', '', undefined]) assert.equal(hasRewrittenCaret(text), false)
})

test("the output limit sync wrote for a windowed model is not sent upstream as a cap", () => {
  const model = MODELS['qwen3-5-35b-a3b']
  // OpenCode sends limit.output (6400 here) with every request
  assert.deepEqual(samplingOptions({ max_tokens: openCodeLimit(model).output }, model), {})
  // any other value is the client's own cap
  assert.deepEqual(samplingOptions({ max_tokens: 500 }, model), { maxResponseTokens: 500 })
  assert.deepEqual(samplingOptions({ max_tokens: 99999 }, model), { maxResponseTokens: model.output })
  // a model whose output limit is already below a fifth of its window keeps the cap
  const small = MODELS['e2ee-qwen3-vl-30b-a3b-p']
  assert.deepEqual(samplingOptions({ max_tokens: small.output }, small), { maxResponseTokens: small.output })
})

test('/v1/models reports the window a model really reads', async () => {
  const { createServer } = await import('../src/lib/server.mjs')
  const { createServer: http } = await import('node:http')
  const server = http(createServer())
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/models`)
    const byId = Object.fromEntries((await res.json()).data.map((model) => [model.id, model]))
    assert.equal(byId['qwen3-5-35b-a3b'].context_length, 32000)
    assert.equal(byId[DEFAULT_MODEL].context_length, 240000)
  } finally {
    server.close()
  }
})
