# Protocol notes

Everything here was reverse engineered from live venice.ai web traffic. These endpoints are undocumented and can change; treat this file as the map of what the code depends on.

> Keep this file in sync with `src/lib/venice.mjs`, `src/lib/emulate.mjs` and `src/lib/server.mjs`. If Venice changes something, the fix belongs in those files and the finding belongs here.

---

## 1. Authentication

```
browser cookie jar                     your machine                Venice
──────────────────                     ────────────                ──────
.clerk.venice.ai  __client  ──read──>  session.json
                                       │
                                       ├── POST clerk.venice.ai/v1/client/sessions/<sid>/tokens ──> JWT (~60 s)
                                       ├── POST outerface.venice.ai/api/app/user/client_attestation/mint ──> token (~5 min)
                                       └── POST outerface.venice.ai/api/inference/chat/agents/ad-hoc
```

* **`__client`** is a Clerk JWT on the `.clerk.venice.ai` host. It is long lived (months) and is the *only* credential needed. The proxy stores it in `session.json` (mode `600`).
* **Wallet sign-in is a different credential.** Connecting a wallet at venice.ai creates no Clerk session at all: `GET /v1/client` with the browser's `__client` answers 200 with `sessions: []`, `last_active_session_id: null`, and `__client_uat` is `0` (signed out), while venice.ai shows the user signed in. The session lives in Venice's own `.venice.ai` cookie, **`__venice-auth.session-token`** (opaque, not a JWT; the Auth.js session behind it answers `expires` roughly a year out, measured 2026-12-14). `login` falls back to it when Clerk has no active session, verifying it against `GET venice.ai/api/auth/session` (answers `{ user, expires, address, chainId }`). Inference then authenticates by cookie alone — no `Authorization` header — on both routes (measured 200s, agent and classic). Sending the opaque token as a Bearer instead gets `401 "Expired Clerk session"`: the backend reads any Bearer as a Clerk JWT. Attestation minting needs no credential (200 anonymous); the proxy already treats it as optional.
* Clerk **rotates** `__client` while it is used. `veneziaFetch()` reads `set-cookie` from every response and rewrites the session file when it changes. The same capture covers `__venice-auth.session-token` when Venice rotates it.
* The session JWT that actually authorises inference lives ~60 seconds. `mintToken()` caches it and refreshes it 15 s before expiry, single-flight so parallel requests share one mint.
* **Only the session cookie(s) are sent back - never `cf_clearance`.** `cf_clearance` is bound to the browser's TLS/IP and expires; the session cookie alone passes Cloudflare. `user-agent` must look like a real browser (picked from the browser that owns the cookie), otherwise Cloudflare replies `403` with `cf-mitigated: challenge`.
* **The inference host is reached through the system `curl`, not Node's fetch** (`src/lib/curl.mjs`, since 2026-11-04). Cloudflare blocks Node's HTTP client on `/api/inference/*` with an "Attention Required!" `403 text/html` whatever the headers, cookies or TLS options. Measured:

  | client | result |
  | --- | --- |
  | Node `fetch` / `node:https` (default, Chrome cipher list, TLS 1.2 only) | 403 html |
  | `curl --http2` | 403 html |
  | `curl --http1.1` with `accept: text/event-stream` | 403 html |
  | `curl --http1.1` with the user agent as a plain `-H` line (lands after `Accept`) | 403 html |
  | `curl --http1.1 -A <browser UA>`, default `Accept: */*` | **200 SSE** |

  So: HTTP/1.1, the user agent via `-A`, no `accept: text/event-stream` (the backend streams SSE without it), one short-lived curl process per request. Clerk calls still use Node's fetch. `VENICE_WEB_TRANSPORT=fetch|curl` overrides the default `auto` (curl when installed).

  **Linux** (measured 2026-11-16, Ubuntu 24.04 in a VM that shares the public IP of a Mac whose curl passes, same session):

  | client | result |
  | --- | --- |
  | macOS curl 8.7.1 (LibreSSL / SecureTransport) | 5/5 **200 SSE** |
  | Ubuntu curl 8.5.0 / OpenSSL 3.0.13, defaults | 0/5 403 html |
  | same, `--curves X25519:prime256v1:secp384r1` | 0/5 403 html |
  | same, `--tlsv1.3` | 5/5, then 10/10 **200 SSE** |
  | same, `--tls-max 1.2` / Chrome cipher list / `--no-alpn` | 5/5 200 SSE each |
  | macOS curl with `--tlsv1.3` | exit 4 (not built in) |

  Cloudflare rejects the stock OpenSSL ClientHello and nothing else about the request, so `tlsArgsFor()` adds `--tlsv1.3` when `curl --version` names OpenSSL as the backend in use and adds nothing otherwise. `VENICE_WEB_CURL_TLS_ARGS` replaces that choice (space separated, empty for none) in case the rule moves. A TLS-impersonating npm client (`wreq-js`) was proposed for this and is not needed.

  Headers never go on the command line, where `ps` would show the bearer token: they are written to a `0600` file in a fresh `0700` directory just before curl starts (`-H @file`) and removed once the response head arrives. The file holds nothing `session.json` does not already store with the same mode. They used to go over `/dev/fd/3`, which works on macOS only: Node's extra stdio pipes are sockets, Linux cannot reopen a socket through `/proc/self/fd/N`, and curl exited with code 26 before sending anything.
* A single block is often transient: the session is fine and the same request passes a moment later. `veneziaFetch()` therefore sends a blocked curl (or Clerk) request again, up to `VENICE_WEB_CF_RETRIES` times (default 2) with a growing pause (`VENICE_WEB_CF_RETRY_DELAY`, default 750 ms, then twice that). Node fetch on the inference host is blocked every time and is not retried.
* If a request is still challenged after that, the proxy raises a `SignInError` which surfaces as **HTTP 401** with a "refresh the cookies" message.

Session discovery (`GET /v1/client`) yields the active session id and account. It picks the session matching the stored `uid` when several exist. Wallet sessions have no Clerk client to discover; `fetchWalletIdentity()` reads the account (`address`) from `venice.ai/api/auth/session` instead — a direct call (fetch first, curl on a Cloudflare challenge), since that origin is outside `veneziaFetch`'s allowlist and login runs before a session file exists.

## 2. Inference request

```
POST https://outerface.venice.ai/api/inference/chat/agents/ad-hoc
authorization: Bearer <session JWT>
x-venice-middleface-version: 0.1.1128
x-venice-request-timestamp-ms: <now>
x-venice-client-attestation: <minted token>
content-type: application/json
accept: text/event-stream
user-agent / origin / referer / cookie(session)
```

Body (responses-API flavoured, not chat-completions):

```jsonc
{
  "modelId": "deepseek-v4-1-flash-free",
  "systemPrompt": { "instructions": "…all system messages joined…" },
  "messages": [
    { "id": "<uuid>", "type": "message", "status": "completed", "role": "user",
      "content": [{ "type": "output_text", "text": "…", "annotations": [] }] }
  ],
  "tools": [],        // Venice *server* tools (web_search, view_media, …). Requires a `type` discriminator.
  "clientTools": [],  // client-side tools; needs `inputSchema`. See §4.
  "reasoningMode": "disabled" | "adaptive" | "enabled"
}
```

Notes:

* `modelId` uses the web catalogue's dotted ids (`zai-org-glm-5.2`), not the API's dashed ids.
* `tools` and `clientTools` are what the web *agent* uses. Sending `tools: []` does not disable Venice's built-in server tools - the model may still call `view_media`/`get_attachment`.
* The endpoint ignores `temperature`, `top_p` and `max_tokens`.
* Requests with `attestationToken` minted are required for `/api/inference/*`; the mint call needs the same headers (sans attestation).

## 2b. Images

Measured 2026-11-16 on the ad-hoc route with a 768x512 test picture (a red circle and the number `4719`).

A user message part `{ "type": "input_image", "media_id": "<id>", "detail": "auto" }` refers to an image. What the web client does: upload the file to `POST /api/v2/agents/media` (multipart `file`, answers `{ mediaId }`), send the turn with the id, and when Venice answers with a `function_call` named `hydrate_content` (`media_ids`, `signature`, `pending_tool_calls`, `current_iteration`), send the turn again as **multipart**: the JSON body in a `request` field and each image in a `media.<media_id>` field, plus the `hydrate_content` call, its `function_call_output` (`{ "items": { "<id>": { "type": "image", "mime_type": … } } }`) and `ok` for every pending call. (Field names and the hydration flow were worked out by @crisazas in #4.)

Measured shortcuts:

| request | result |
| --- | --- |
| JSON body, uploaded id | `hydrate_content` with a pending `view_media`; answered once, then "4719, red" |
| multipart with the bytes, uploaded id, no hydration messages | answer in one round trip |
| multipart with the bytes, **an id that was never uploaded** | answer in one round trip (2/2) |

So the proxy uploads nothing. Each image of the user's latest message gets an id derived from its bytes, the request goes out as multipart with the bytes in `media.<id>`, and Venice reads them straight from the request: no upload endpoint (which rate-limits with `429`), no id cache, nothing stored on disk. `upstreamChat(…, files)` builds the multipart body with `multipartBody()` (the encoder `fetch()` uses), so it travels through curl like any other body.

Every model in `src/lib/models.mjs` answered "4719" and "red", including the ones the catalogue does not flag `supportsMultiModal`. That run went over the agent route, which answered every id with DeepSeek V4.1 Flash Uncensored (§2d), so it showed that DeepSeek reads images, not that each model does; which models take images themselves was measured again on 2026-12-12 (§2d). PNG, a 2.5 MB 3000x2000 PNG, and two images in one message (both read) work too.

**The image has to be in the last user message.** Venice shows the model an image directly only when it sits in the last user message; anywhere earlier the model calls Venice's own `view_media` to look at it (2/2, both answered after that server call). With emulated tools that call is written into the envelope, where nothing runs it: 5 of 5 image questions ended in an invalid `view_media` call and then an unrelated `bash`. The format and retry reminders are user messages that come after the user's own, so `withImagesLast()` moves the image parts onto the last user message with a line saying whose they are. After that: 5/5 answered with tools on, 0 `view_media` calls, and in a tool loop the model still sees the picture (`write code.txt "4719"` after a tool result), on macOS and Linux, through the proxy and through real `opencode run -f`.

Only the latest user message's images are sent. In a tool loop that is the message that started the work, so the picture stays visible on every step; after the user's next message it is history and stays `[image]`.

## 2d. The classic chat route

`POST /api/inference/chat` is the route venice.ai's ordinary chat uses. The proxy sends every model there except the ones the agent route really runs (see below); `VENICE_WEB_CHAT_ROUTE=classic` sends all of them (`src/lib/classic.mjs`). The request is still built in the agent route's shape (tool emulation, reminders and image placement are text and work on both routes) and converted at send time.

Differences from the agent route:

* **Request.** `prompt` is a list of `{ role, content }` with plain strings, `systemPrompt` is a string (an object is rejected), images are data URLs in `imagePath` on their message (multipart is a 400), and `reasoning` is a boolean. `includeVeniceSystemPrompt: false` and `enableLargeContextChat: true` are always sent.
* **Response.** One JSON object per line, not SSE, and the content type is `text/html` on a 200. `{"kind":"meta","servingModelId":…}` names the model that answers, `{"kind":"content","content":…,"reasoning_content":…}` carries the deltas. There is no terminal event; `classicReader()` turns a clean end into `response.completed` so `collectStream()` reads both routes the same way.
* **Sampling.** `temperature` (0-2), `topP` and `maxResponseTokens` are honoured here; the agent route ignores them. OpenCode sends the model's configured output limit as `max_tokens` on every request (seen 2026-12-12: `max_tokens: 16384` for `qwen3-5-35b-a3b`); for a model with a measured window `sync` writes a fifth of the window there, which is bookkeeping for OpenCode's compaction and would cut a large file write mid-envelope, so `samplingOptions()` does not forward exactly that value.
* **No server-side agent loop**, so no hidden "Tool not found" steps (§4.7).
* **Consecutive messages of one role**: only the last one is kept, the others are dropped silently. `mergeRuns()` joins them first, because the proxy's own requests are full of such runs (the request, then the format reminder).
* **Long prompts**: the route keeps only the end of a prompt that is too long for it and says nothing. How much each model reads is not in Venice's catalogue; the measured values are below.

Checked through the proxy on 2026-12-11 (`deepseek-v4-1-flash-free`): plain answer, streaming and an emulated `bash` tool call all pass on this route, and the stream names the model as `deepseek-v4-1-flash-uncensored`, Venice's current id for it. On the same account and day the agent route answered every chat request with `403 {"error":"creator_access_required"}`, and the classic route answered `400 {"error":"proOnlyModel"}` for `qwen3-5-35b-a3b` and `zai-org-glm-5.2`.

**How much of a long prompt is read** (2026-12-11, one request, free account, `deepseek-v4-1-flash-free`, reasoning off): a single user message of 960,325 characters with a random five-letter marker every 8,000 characters, followed by the question which markers are visible. The model listed exactly the last 8 of 120 markers, in order, with no invented codes, and answered in 4.6 s with HTTP 200. So the route kept between 64,000 and 72,000 characters from the end of the message (16k to 18k tokens by the proxy's `characters / 4` count) and dropped the rest without any error. The system prompt survived: the secret word placed there was returned. This is far below the catalogue's 524,288 tokens, and below the ~36k tokens PR #10 reports for the same model on a Pro account; whether the plan explains the difference is not known. For an OpenCode session that is very little room, so on this route long sessions lose their beginning.

**Which route serves which model** (2026-12-12, Pro account, one "reply with one word" request per model and route). `GET /api/v2/agents/configuration_options` lists the models the agent route runs; of the free ones that is DeepSeek V4.1 Flash Uncensored, DeepSeek V4.1 Flash and GLM 5.3 Flash. The agent route answered all 19 ids of the catalogue at that date with `deepseek-v4-1-flash-uncensored` (the finished message item's `model_id`), with HTTP 200 and no warning. The classic route answered 16 of them with the model asked for; `zai-org-glm-4.6` and `e2ee-gpt-oss-120b-p` came back `400 modelNotFound`, and `gemma4-uncensored` was answered by `glm-5-3-flash-uncensored`, a credit-billed model. None of those three is in `GET /api/app/models` any more, so they were removed. @Vednix reported the same routing in PR #10 (2026-11-25).

The two other free models the agent route lists, `deepseek-v4-1-flash` and `z-ai-glm-5-3-flash`, were answered under their own id on both routes; they were added together with seven free models that are new in `GET /api/app/models`, each answered under its own id on the classic route.

The proxy therefore picks the route per model (`routeFor()` in `src/lib/models.mjs`): `deepseek-v4-1-flash-free`, `deepseek-v4-1-flash` and `z-ai-glm-5-3-flash` take the agent route, every other model the classic route. `VENICE_WEB_CHAT_ROUTE=agent|classic` forces one route for all. The log warns whenever the model in the stream differs from the one asked for, on either route.

**How much each model reads on its route** (2026-12-12, Pro account, same 960k-character marker prompt, one request per model). The classic route keeps the end of the prompt and drops the rest without an error; `window` in the catalogue is the measured value in the proxy's tokens (characters / 4), rounded down, and it is what `sync` gives OpenCode as the context limit.

| Model | Read from the end | `window` |
| --- | --- | --- |
| `deepseek-v4-1-flash-free` (agent route) | whole at 960k characters; at 1.28M, 1.6M and 2.4M Venice compacted the conversation into a summary | 240000 |
| `deepseek-v4-1-flash` (agent route) | whole at 2.4M characters (296 of 300 markers listed, first and last among them) | 600000 |
| `z-ai-glm-5-3-flash` (agent route) | whole at 1.6M characters; at 2.4M it listed only the first 147 of 300 markers | 400000 |
| `zai-org-glm-5.2` | all 960k characters (longer prompts not tried) | 240000 |
| `qwen-3-8-27b` | 536k characters | 130000 |
| `qwen3-6-27b`, `qwen3-5-35b-a3b`, `zai-org-glm-4.7-app`, `olafangensan-glm-4.7-flash-heretic`, `qwen3-coder-480b-a35b-instruct-turbo`, `qwen3-vl-235b-a22b`, `nvidia-nemotron-3-ultra-550b-a55b`, `nvidia-nemotron-3-5-lightning-30b-a3b`, `venice-uncensored-role-play`, `venice-uncensored-1-2`, `google-gemma-4-31b-it`, `google-gemma-4-26b-a4b-it`, `aion-labs-aion-3-0`, `aion-labs-aion-3-0-mini`, `deepseek-ai-DeepSeek-V3.2`, `e2ee-qwen3-8-27b`, `e2ee-gemma-4-26b-a4b-uncensored-p` | 136k characters | 32000 |
| `e2ee-qwen3-6-35b-a3b` | 72k characters | 16000 |
| `e2ee-qwen-2-5-7b-p` | 32k characters | 6000 |
| `e2ee-qwen3-vl-30b-a3b-p` | 96k characters read whole; 128k and more answer `413 userPromptTooLong` | 22000 |

Markers sat every 8,000 characters, so each figure is exact to that step. `deepseek-v4-1-flash-free` on the classic route read 136k characters on this account and 64k to 72k on the free account the day before, so the window depends on the plan; the values above are from a Pro account. `aion-labs-aion-3-0` and `olafangensan-glm-4.7-flash-heretic` did not answer the 960k prompt in time and were measured with 240k characters. On the agent route the limit is not a cut but a compaction: the stream carries a compaction item and the model answers from a summary, which the proxy logs (`Venice compacted the prompt`).

The system prompt is kept whole and counts against the same window: with a 100k-character system prompt, `qwen3-5-35b-a3b` read both ends of the system prompt and only the last 40k to 48k characters of the user message. That matters here because the proxy writes the tool list into the system prompt: a first OpenCode request with 10 tools carried 24k characters of messages and 21k of tools and went upstream with a 47k-character system prompt. `usage.prompt_tokens` counts the tool list for that reason. A 32000 window therefore leaves roughly 20k tokens for the conversation itself, and `e2ee-qwen-2-5-7b-p` cannot hold OpenCode's own prompt at all; it is only useful for plain chat requests.

**Caret patterns are rewritten** (2026-12-12, `qwen3-5-35b-a3b`, `zai-org-glm-5.2` and `deepseek-v4-1-flash-free`, identical on all three). The classic route treats a caret, a number and an opening bracket in the model's output as a citation and renumbers it: asked to repeat `/^4[0-9][0-9]$/`, every model's stream carried `/^1^[0-9][0-9]$/`; `^12[a]` became `^2^[a]`, `^4 [a]` became `^1^ [a]`, and `{"pattern":"^5[0-9]{2}$"}` became `{"pattern":"^6^[0-9]{2}$"}`, the number being a running index per distinct value. `x^4[a]`, `^4(a)`, `[^4]` and `^a[0-9]` came back unchanged, and the agent route returned the same line untouched. The request already sends `webEnabled: false`; no flag that turns this off is known. The original number is gone, so the proxy cannot repair it: it logs `the classic route rewrote a caret pattern` (`hasRewrittenCaret()`). In practice this breaks regexes such as `^4[0-9][0-9]$` in files a classic-route model writes; the stress task `log-analysis-de` fails for that reason.

**Images on the classic route** (2026-12-12, through the proxy, a plain 64x64 PNG in blue, green and yellow, three requests per model). A right answer does not show that the model saw the picture: for a model without image input Venice answers the request with `qwen3-5-35b-a3b` instead, with HTTP 200, visible only in `servingModelId`. That happened 3 of 3 times for `zai-org-glm-5.2`, `zai-org-glm-4.7-app`, `olafangensan-glm-4.7-flash-heretic`, `qwen3-coder-480b-a35b-instruct-turbo`, `nvidia-nemotron-3-ultra-550b-a55b`, `nvidia-nemotron-3-5-lightning-30b-a3b`, `aion-labs-aion-3-0`, `aion-labs-aion-3-0-mini`, `deepseek-ai-DeepSeek-V3.2`, `e2ee-qwen3-6-35b-a3b`, `e2ee-gemma-4-26b-a4b-uncensored-p` and `e2ee-qwen-2-5-7b-p`; `venice-uncensored-role-play` answered HTTP 500. Those 13 carry `vision: false`, so OpenCode does not send them images. The other 12 models named all three colours under their own id (`deepseek-v4-1-flash` said "White" for yellow once and was right on the repeat).

## 3. Inference response

Newline-delimited SSE (`\n\n` separated `event:`/`data:` frames, `: keepalive` comments, `data: [DONE]` terminator) with `content-type: text/event-stream`. Event names seen:

| Event | Meaning |
| --- | --- |
| `response.created`, `response.in_progress` | lifecycle |
| `response.output_item.added` / `.done` | item boundaries; `item.type` is `message`, `reasoning`, `veniceai:tool_call_generation`, `veniceai:server_function_call`, `veniceai:server_function_call_output` |
| `response.content_part.added` / `.done` | content part boundaries |
| `response.output_text.delta` / `.done` | text deltas (also used for reasoning - disambiguate via the `item.type` of the `output_index`) |
| `response.reasoning_text.delta`, `response.reasoning_summary_text.delta` | reasoning deltas |
| `response.completed` / `response.incomplete` | terminal |
| `veniceai:tool_call_generation.in_progress` / `.done` | the server-side step that parses tool calls out of the model's text (`detected_tools`) |
| `error`, `response.failed` | failures |

The multi-item stream (`agent-node:llm:0`, `llm:1`, …) is the *server's own* agent loop. With `clientTools` set, the server tries to detect and execute tools itself, which is why `§4` matters.

## 4. Why tools are emulated

Two facts make this necessary:

1. `POST …/agents/ad-hoc` rejects OpenAI `tools`:
   ```
   invalid_union_discriminator at ["tools",0,"type"]: expected one of calculator, web_search, …
   ```
2. `clientTools` must be shaped `{ name, description, inputSchema }`, and handing them over did **not** make the model call them: it kept calling Venice's own server tools (`view_media`) and then concluded `read_file` did not exist. Making that path work would mean teaching the model Venice's own call syntax *and* handling `veniceai:client_function_call` items - more moving parts than the envelope below.

So the proxy hides the tool machinery from Venice entirely and asks the model for an envelope:

```json
{"content": "text for the user", "status": "continue", "tool_calls": [{"name": "read", "arguments": {"path": "a.txt"}}]}
```

`status` is `continue` (more work, a tool call follows), `done` (the request is finished) or `ask` (a question only the user can answer). It is how the proxy learns whether a turn may end without reading the prose (§4.7).

The proxy then emits real OpenAI `tool_calls` and, on the next turn, sends results back as a user message containing `{"tool_result": {"tool_call_id": …, "content": …}}`.

### Reliability measures

A small model asked for a custom format is *usually* compliant, but not always. Four measures, each measured on ~6-12 runs of a real OpenCode session:

| Measure | Effect |
| --- | --- |
| **Format reminder as the last user message** (`(format reminder) …`, two variants depending on whether the last real message is a tool result) | the strongest single lever: `1/4 → 4/4` tool use on a task that needs files |
| **System prompt rewritten to envelope form + "these ARE called directly, not inside `execute`"** | the OpenCode Code Mode paragraph ("the tools listed below cannot be called directly") otherwise convinces the model that tools are broken |
| **Assistant history re-serialised as envelopes** | the model imitates its own previous turns; a plain-text assistant turn makes it drop the format |
| **Retry when the reply is unhelpful**: prose, an envelope without tool calls on a first turn, or an *empty* reply | turns the remaining flakes into successes; free on the web plan |
| **Broken JSON is repaired, not dropped**: repair ladder (control chars, trailing commas, raw `arguments` blobs) + `salvageCalls()` + `cleanLeakedEnvelope()` | a raw file dump after `"arguments":` used to cost both tool calls and leak the envelope into the answer |
| **Structural JSON repair** (`readLenient()`): unclosed call objects, `arguments` closed one key early, unescaped quotes, a missing final bracket | 13 replies in one day lost tool calls or showed raw JSON; all 8 distinct shapes now parse into complete calls (§4.6) |
| **Calls are checked against the tool's own schema** (`inspectCalls()`): an unknown tool or a missing required argument is sent back to the model instead of to the agent | `edit` reached OpenCode without `newString` twice; `view_media` was called 12 times |
| **`status` decides, not words** (§4.7): `continue` without a tool call is retried; any other answer after a tool result goes to the judge | the word lists missed 13 of 13 real early stops (§4.7) |
| **Invented tool names are normalised**: `bash`, `cat`, `ls` and friends are mapped onto the available tool via `normalizeToolName()` | the model otherwise calls a tool that does not exist and the turn dies |
| **A blank reply never wins**: `preferAnswer()` guards the retry, and `applyFallback()` uses the raw text then an `(empty reply)` marker | an empty assistant message has no parts at all, so the client shows nothing and the session looks frozen |

Additional hardening in `extractEnvelopes()`:

* multiple concatenated envelopes are all parsed (models emit 2-3 at once),
* prose before/after an envelope is kept as `content`,
* arguments may sit at the call's top level instead of under `arguments`,
* `<tool_result>` / `<tool_response>` blocks and DeepSeek's native `｜DSML｜` tool markup are stripped; a complete native `invoke` block is read as a tool call,
* an envelope written *inside* the `content` string of another envelope is unwrapped,
* keys that landed on the call object instead of `arguments` are moved back,
* string escapes and nested braces are scanned correctly,
* `normalizeToolName()` maps invented tool names (`bash`, `sh`, `cat`, `ls`, `rg`, …) onto the real tool when that tool is available, and leaves unknown names alone.

### 4.6 Structural JSON repair

Measured on every reply of 2026-11-04 (9 sessions, ~190 requests): 13 replies showed envelope JSON to the user, and 4 of them lost a tool call outright. The slips are structural, not textual:

| Shape (fixture in `test/fixtures/real-replies.mjs`) | Before | After |
| --- | --- | --- |
| call object never closed: `…"timeout":120000}]}` | no call, raw JSON shown, turn ended | call kept |
| `arguments` closed after `oldString`, `newString` on the call object, call not closed before the next | first `edit` sent without `newString` | both edits complete |
| the same on the last call, meeting `]` | no call | call complete |
| `"},\n{"name":…` between two calls | first call lost silently | both calls kept |
| an envelope inside `content` | inner call shown as text, never run | inner call runs |
| `｜DSML｜` tail / `<parameter name="content">` wrapper / invented `<tool_response>` | markup shown | stripped |

`readLenient()` (`src/lib/lenient-json.mjs`) reads JSON by structure only: an object that meets `]`, the end, or `{` where a key belongs is closed; an array that meets `}` is closed; a `"key": value` inside an array continues the object before it; a quote ends a string only when JSON can follow it. It never looks at what the text says, so it behaves the same in every language. It runs after strict `JSON.parse` and the older text repairs, and before `salvageCalls()`. A reply that still cannot be read is retried with a "send valid JSON" reminder instead of being shown.

### 4.7 Deciding whether a turn may end

The hardest failure is the model ending its turn halfway: it writes what it is about to do ("Testi çalıştırıp sonucu bildiriyorum.", "Devam ediyorum.", a "Remaining:" list) with no tool call. The first fix matched Turkish and English words; on the labelled set below it caught **0 of 13** real early stops and could never work for other languages, so it was removed. Two structural layers replace it:

1. **`status` in the envelope.** `continue` without a tool call is retried at once. The model writes the field reliably only when its history has it too, so re-serialised assistant turns carry `continue` (calls) or `done` (no calls): `8/15 → 15/15` replies with a status.
2. **The judge.** Any other reply without tool calls after a tool result (`done`, `ask`, or no status) is shown to a second model with the user's request, the last two tool outputs and the reply, and it answers `finished`, `needs_user`, `stopped_early`, `ignored_failure` or `missing_result`. The last three trigger a retry with `CONTINUE_REMINDER` / `FAILURE_RETRY_REMINDER` / `RESULT_REMINDER`. A judge failure or timeout keeps the reply. The same check replaces the old English failure-word list ("not found", "failed", …).

Judge measurement: 29 labelled turn endings from real sessions (13 early stops, 16 correct endings; 6 of them translated into German, Japanese and Spanish), reasoning disabled:

| Judge model | Correct (1 run) | Missed stops | Needless retries | Median |
| --- | --- | --- | --- | --- |
| `qwen3-5-35b-a3b` | 27/29 | 1 | 1 | 1.6 s |
| `zai-org-glm-5.2` | 25/29 | 1 | 3 | 1.6 s |
| `deepseek-v4-1-flash-free` | 24/29 | 2 | 3 | 1.5 s |
| `kimi-k2-5` | 24/29 | 2 | 3 | 2.0 s |
| old word lists | 16/29 | 13 | 0 | - |

Over 3 more runs Qwen scored 76/87 (4 missed stops, 7 needless retries; all translated cases right in 17 of 18). Most disagreements are borderline labels (a summary that ends with "two notes remain", an honest "1 test still fails" report). A needless retry costs one upstream call: `preferAnswer()` keeps the first answer when the retry is not better.

Read this table with §2d in mind: every row was sent over the agent route, which answers each of these ids with DeepSeek V4.1 Flash Uncensored (seen for all catalogue ids on 2026-12-12; the stream's `model_id` was not recorded when the table was made). The rows are then most likely four runs of one model, and the spread between them is run-to-run variance, not a difference between models. The judge default is therefore `deepseek-v4-1-flash-free` on the agent route, the model these numbers came from; a judge that really is Qwen or GLM, on the classic route, has not been measured.

Replaying the real conversations up to the 9 points where the model stopped (twice each, tool calls not executed): the new proxy continued at **18/18**, the previous build at 15/18; no reply leaked JSON.

#### Venice's own tool loop ("the tools all returned Tool not found")

The most common way a long task ended without its result had nothing to do with the envelope. `/agents/ad-hoc` runs Venice's own agent loop inside one response. When the model calls a tool with its *native* function calling instead of the envelope, Venice tries to run it server-side, answers `Tool not found` (or, for `view_media`, "invalid media_id"), and lets the model try again - up to 10 steps. None of it reaches the client. After a few rounds the model is sure its tools are broken and writes "bash/read/glob all returned Tool not found, I could not read the files" with `status: done`. The user asks again and the next turn works, because the fresh request starts without that history.

What the stream shows (debug mode logs it): one `veniceai:tool_call_generation` item per step (`id: tcg_agent-node:llm:<n>`), and `veniceai:tool_call_generation.in_progress` carries `detected_tools: [{"type":"Unrecognized","name":"bash"}]`. Arguments are not exposed, so the call cannot be forwarded. `veniceai:server_function_call(_output)` items appear only for Venice's own tools. Unknown request fields (`maxSteps`, `toolChoice`, `disableTools`, …) are accepted and ignored; there is no known switch for the loop.

| Steps in one response | Seen (code-stats/tests-fix runs) | Outcome |
| --- | --- | --- |
| 0-1 | most | normal reply |
| 2-3 | a few | the model recovered and sent a proper envelope |
| 10 (Venice's cap) | 12 of 86 replies | gave up without the result, every time |

Fix: `collectStream()` stops reading once a response starts a 4th step (`SERVER_LOOP_STEPS = 3`), and the request is sent again with `NATIVE_CALL_REMINDER` ("your tools work; the only way to call a tool is `tool_calls`"). It counts as a format retry. (Superseded 2026-12-10, see "Reasoning mode and native calls" below: the stop is now at the first step and no retry runs to the end.) Format retries and judge checks now have separate budgets (2 each): with a shared budget, two format retries used it up and the last reply reached the user without the judge seeing it. The judge also treats "my tools are unavailable" as `stopped_early` when the tool results it sees worked.

Measured on the two tasks that triggered it (OpenCode, 6 runs each): before, 2 of 8 and 2 of 12 runs ended with a "tools are broken" answer and the result only came after "Sonucu söyle."; after, 12 of 12 delivered the result in the final message, with 10 loops stopped and retried along the way.

#### Reasoning mode and native calls (2026-12-10)

The 3-step allowance still let "tools are down" answers through, in two ways. A response with 1-3 hidden steps was never flagged, so the model's reply to "Tool not found" went to the judge, which cannot see the hidden steps and often ruled it `finished`. And the last retry ran Venice's loop to all 10 steps, and its "tools are down" answer beat the empty stopped-loop message in `preferAnswer()`.

The trigger is the thinking mode. OpenCode, `deepseek-v4-1-flash-free`, 8-12 rounds of 3-5 parallel `shell` calls (python heredocs, curl of large HTML pages):

| `reasoningMode` | Requests | Responses with native calls |
| --- | --- | --- |
| `disabled` (no `reasoning_effort`) | 59 | 0 |
| `enabled` (`reasoning_effort: high`) | ~30 | about half, from the 4th-5th tool batch on |

A real user log (`medium`/`high` variants) showed 62 of 307 requests looping, with several "tool layer is down" answers delivered. Captured streams: a normal reply has no `veniceai:tool_call_generation` item at all, and every `in_progress` event named a tool.

Now:

- `collectStream()` stops at the first `in_progress` that names a tool, before Venice answers it; a step that names nothing is stopped at the second step (`SERVER_LOOP_STEPS = 1`). Every attempt, the last one included, is stopped this way.
- A retry after a native-call loop is sent with `reasoningMode: 'disabled'` (`retryRequest()`), and so is every later retry of that turn.
- A reply written after a hidden step that has no valid tool call is discarded (`writtenAfterNativeCall()`), never forwarded or judged.
- If every attempt looped, the turn ends with `NATIVE_LOOP_GAVE_UP`, which says the tools work and asks for "continue". It lands in the history, so it must never say the tools are broken.

Trade-off: a response that would have recovered by itself after 1-2 hidden steps (the "2-3, a few" row above) is now cut and retried instead. The retry runs without reasoning and took 1-6 s in testing, less than the hidden steps it replaces (10-30 s for a 4-step loop). Measured with `reasoning_effort: high` after the change (3 parallel OpenCode sessions, same task): 11 native-call loops in 37 requests, every one cut at the first step and recovered by the first retry; no reply was discarded, no turn needed `NATIVE_LOOP_GAVE_UP`, and no "tools are down" answer reached the client. All 3 sessions finished the task.

#### "Done" without the result

A second way a turn ends badly: the work is done, but the answer only says so ("İşlem tamamlandı, sonuçlar rapor.md'de", "All tests pass now") and leaves out what the user asked to be told; the user then has to ask "sonucu söyle". The first judge prompt had no verdict for this. Fed 5 such replies (Turkish and English: a pointer to a file, "tests pass" without the asked counts, a checked todo list, "analysis finished") twice each, `qwen3-5-35b-a3b` let **9 of 10** through: its reasons named the missing values, but it had to pick `finished` or `needs_user`, and neither retries.

Fix: a fifth verdict, `missing_result` ("the work is done, but the reply does not state a result the user asked to be told"), `finished` now requires the asked-for result, and `needs_user` requires an actual question. `missing_result` retries with `RESULT_REMINDER`, and that retry may replace the first answer (`preferAnswer(…, { replaceAnswer: true })`; otherwise two real answers keep the first, which would throw the corrected answer away). The tool prompt also says a `done` answer states the results, not just that the work is done.

| Probe (3 runs each) | Before | After |
| --- | --- | --- |
| no-result replies caught | 1/10 | **15/15** |
| needless retries on complete answers (short answers, action-only requests, a real question) | 0/4 | 3/18 |

The 3 needless retries are one case, "compute X and write it to a file" answered with "written to the file": the judge reads "compute" as wanting the figures. A retry there costs one call and returns the figures.

### Things that do **not** help (measured)

* Sending `execute`/`search` to the model: OpenCode's Code-Mode wrappers confuse tool naming (`tools.shell` inside `execute` fails with *Unknown tool*), so they are filtered out when real tools exist. `1/4 → 3/4` when removed.
* Longer, bullet-list format instructions: they read as advice rather than a contract. `3/4 → 0/4` with one draft versus the short wording.
* Retrying with a *system* reminder: `1/4`, versus `4/4` for a user-message reminder.

## 5. Translation tables

OpenAI → Venice:

| OpenAI | Venice |
| --- | --- |
| `system` / `developer` messages | joined into `systemPrompt.instructions` |
| `assistant` text | envelope `{"content": …, "tool_calls": []}` |
| `assistant.tool_calls` | envelope with `tool_calls: [{ id, name, arguments }]` |
| `tool` message | `user` message with `{"tool_result": {…}}` |
| `reasoning_effort` | `reasoningMode`: `none|minimal|disabled` → `disabled`, `medium|auto|adaptive` → `adaptive`, else `enabled` |
| `tools` | prompt text (see §4) |
| `stream` | response framing (upstream is always a stream) |

Venice → OpenAI:

| Venice | OpenAI |
| --- | --- |
| `response.output_text.delta` on a `message` item | `choices[0].delta.content` |
| `response.*reasoning*.delta` | `choices[0].delta.reasoning_content` |
| end of stream | parsed envelope → `delta.tool_calls` + `finish_reason: "tool_calls"`, or `delta.content` + `finish_reason: "stop"` |
| `response.completed` | final chunk carrying an estimated `usage` block |

Usage is estimated (`countTokens` ≈ characters/4) because the web endpoint reports none.

## 5b. Image generation and editing

Measured 2026-11-16, macOS and Linux, through `POST /v1/images/generations` and `/v1/images/edits`.

The web app makes pictures with Venice's own agent, not the ad-hoc route:

```
POST /api/inference/chat/agents/venice?paidImagesMode=block
{ "input": { "messages": [ { …one user message… } ] }, "clientTools": [] }
```

The agent calls its server tool `generate_image` (`{"requests":[{"prompt","resource_id","width","height","seed"?}]}`) or `edit_image` (`{"requests":[{"prompt","media_ids","resource_id"}]}`) and the bytes stream back in the same response. `paidImagesMode=block` keeps it on free models. Events, in order: `response.output_item.added` with a `veniceai:image_generation` item whose `requests[]` carry the `model_id`, `prompt` and `dimensions` really used; `response.content_part.added` (`veniceai:output_image`, `format`); `veniceai:image_generation.image_chunk` (`item_id`, `content_index`, `chunk_index`, `image_chunk_b64`); `response.content_part.done` (final `dimensions`, `is_blurred`, `is_content_violation`); `veniceai:image_generation.done`; then the server call, its output and a short message. `imageCollector()` reads them.

What was measured:

| question | result |
| --- | --- |
| prompt in plain words | the agent rewrites it, picks the size, chats afterwards |
| "Call generate_image once … exactly this prompt, unchanged … Model (resource_id): X. Width W, height H." | prompt used verbatim, model and size honoured, reply "Done." |
| sizes | clamped by the model with the aspect kept: 1792x1024 → 1344x768; chroma 512x512 → 768x768 |
| free models in the catalogue | `z-image-turbo`, `chroma`, `wai-illu` run. `stable-diffusion-3.5-rev2`, `lustify-sdxl`, `lustify-v8` are refused by the tool ("isn't available") and the agent silently switches to another model, so they are not offered |
| two requests in one tool call, different seeds | two **identical** pictures (0 % of pixels differ) |
| one call per picture, each with its own seed | `chroma`: different pictures (84.8 %, 73.5 %); `z-image-turbo`, `wai-illu`: identical, the seed has no effect there |
| edit: reference as `input_image` with its bytes in the multipart request, never uploaded | works in one round trip, no `hydrate_content` (as for chat, §2b); `firered-image-edit` and `qwen-edit-uncensored` both honoured |
| edit `n=2` as two calls | two variants (12.2 %, 5.5 % of pixels differ) |
| time | 4-8 s per generation, 7-15 s per edit; `n` calls run in parallel |

So the proxy sends one agent call per requested image, in parallel, with a seed each when `n > 1`. `mask` is refused (the edit tool has no mask; describe the change in the prompt). `response_format: url` is answered with a data URL, since the proxy hosts no files. OpenAI model names (`dall-e-3`, `gpt-image-1`, …) map to the default model; any other unknown name is a 400.

## 6. Free-model catalogue

`src/lib/models.mjs` mirrors the web catalogue entries flagged `usesCredits: false` (25 text models on 2026-12-12, DeepSeek V4.1 Flash Uncensored under the proxy's older id `deepseek-v4-1-flash-free`). A new entry needs three checks before it goes in: the stream names the model that was asked for (route), a marker prompt shows how much it reads (`window`), and an image request is answered under its own id (`vision`); §2d has the method and the numbers. The web app fetches that list from `GET /api/app/models` and `GET /api/v2/agents/configuration_options` with the same session; both are useful if you want to regenerate the list automatically (the proxy currently ships a static copy so it works offline and with a dead session).

## 7. Version pins

| Header / query | Value | Where |
| --- | --- | --- |
| `x-venice-middleface-version` | `0.1.1128` | config `middlefaceVersion` |
| Clerk FAPI query | `?__clerk_api_version=2026-05-12&_clerk_js_version=6.39.0` | config `clerkVersion` |
| `clerk-active-*` cookies | not used | - |
| `__client_uat` (`0` = signed out) | diagnostic only: distinguishes a wallet sign-in (no Clerk session) from a Clerk one | - |

Both are overridable via environment variables, which is the first thing to try when Venice ships a web update and something starts failing with `400`s.
