# Changelog

## Unreleased

- **Wallet sign-in works.** Signing in to venice.ai with a wallet creates no Clerk
  session (Clerk reports the browser signed out), so login used to fail with
  "no active Venice session found in those cookies". The wallet session lives in
  Venice's own `__venice-auth.session-token` cookie instead; `venice-web-login`
  now falls back to it (verified against `venice.ai/api/auth/session`, which
  answers with the wallet `address`), and the proxy authenticates inference by
  cookie alone on both routes. A `401` on that cookie surfaces as a sign-in
  error telling you to sign in again.
- **A tool turn that loops on every attempt gets one try on the classic
  route.** When Venice's agent route runs its own tool loop on every attempt,
  the proxy used to end the turn with a note to send "continue". It now asks
  the classic route once more (same model, reasoning off, no server-side tool
  loop), but only while the prompt fits what that route reads of the model
  (`classicWindow`, about 34k tokens for `deepseek-v4-1-flash-free` on a Pro
  account), since it drops the start of a longer prompt without a word. A
  final answer from it goes past the judge like any other.

## 0.2.0 - 2026-12-12

- **Venice's rate limit is answered as HTTP 429.** Inside a stream it arrives
  as an error event (`Upstream error (429)`), which the proxy passed on as a
  500; clients now see `429 rate_limit_error` and back off. A streamed reply
  has already sent its 200, so there the error object carries
  `type: rate_limit_error`.

- **A named `tool_choice` is met only by a call to that tool.** A call to
  another tool used to pass. A named tool the proxy hides (OpenCode's
  `execute`/`search` wrappers) is treated as `required`.

- **The synced output limit no longer cuts replies on the classic route.**
  OpenCode sends the model's configured output limit as `max_tokens` with
  every request; for a model with a measured window that limit is only there
  so OpenCode compacts in time, and it is not forwarded. Any other
  `max_tokens` still is.

- **`GET /v1/models` reports the measured window** as `context_length`, and
  `tools` that is not an array is a 400 instead of a 500.

- **Each model now runs on the route that really serves it.** Venice's agent
  route answered all 19 catalogue models with DeepSeek V4.1 Flash Uncensored
  (measured 2026-12-12), so picking another model changed nothing. Only the
  models the agent route really runs stay there (`deepseek-v4-1-flash-free`,
  `deepseek-v4-1-flash`, `z-ai-glm-5-3-flash`); every other model goes to the
  classic route, which served the model asked for.
  `VENICE_WEB_CHAT_ROUTE=agent|classic` still forces one route. First reported
  by @Vednix in #10.

- **OpenCode gets the prompt size a model really reads.** The classic route
  keeps only the end of a long prompt, about 32k tokens on most models, and
  says nothing. Each classic-route model now carries its measured window and
  `venice-web-sync` writes that as the context limit, so OpenCode compacts
  before the start of the session is lost. Rerun `venice-web-sync` after
  updating. `usage.prompt_tokens` now counts the tool list, which takes room
  in the same window.

- **Known limit of the classic route: caret patterns.** Venice rewrites
  `^4[0-9]` in a model's output as `^1^[0-9]` there. The proxy cannot undo it
  and now logs a warning when a reply carries that mark.
  `deepseek-v4-1-flash-free` is not affected. `docs/PROTOCOL.md` §2d.

- **Nine models added**, all `usesCredits: false` in Venice's catalogue on
  2026-12-12 and answered under their own id: `deepseek-v4-1-flash` and
  `z-ai-glm-5-3-flash` (agent route, 600k and 400k tokens read),
  `zai-org-glm-4.7-app`, `olafangensan-glm-4.7-flash-heretic`,
  `qwen3-coder-480b-a35b-instruct-turbo`, `qwen3-vl-235b-a22b`,
  `nvidia-nemotron-3-ultra-550b-a55b`,
  `nvidia-nemotron-3-5-lightning-30b-a3b` and `venice-uncensored-role-play`.

- **Image input only where the model itself sees the image.** For a model
  without image input Venice answers an image request with
  `qwen3-5-35b-a3b` and says nothing. Thirteen models are now marked
  text-only, seven of which were marked as taking images before. Rerun
  `venice-web-sync`.

- **`deepseek-v4-1-flash-free` is given 240k tokens, not 524k.** A prompt of
  320k tokens and more was compacted into a summary by Venice; 240k arrived
  whole.

- **Three models removed.** `zai-org-glm-4.6` and `e2ee-gpt-oss-120b-p` are
  gone from Venice's catalogue (`modelNotFound`), and `gemma4-uncensored` was
  answered by a credit-billed model.

- **Judge default is `deepseek-v4-1-flash-free`.** The earlier default,
  `qwen3-5-35b-a3b`, was answered by DeepSeek on the agent route all along, so
  this keeps the judge that every measurement ran on.

- **Stress runner works with OpenCode 1.19.** It passed `--standalone`, which
  that version rejects, so every task failed within a second.
- **Malformed requests get HTTP 400, not 500.** An empty or non-JSON body, a
  body that is not an object, a missing or unknown model, `messages` that is
  not a non-empty array of messages with a role, and a tool that is not a named
  function used to come back as `500`, which OpenAI clients retry. They are now
  `400 invalid_request_error` (`code: model_not_found` for an unknown model).

- **`tool_choice: "required"` and a named function are enforced.** The choice
  was only written into the prompt, and a model asked to call a tool often
  answered in text instead (3 of 3 times in testing). A reply without a tool
  call is now retried with a reminder naming what is required, within the usual
  retry budget (5 of 5 after the change).

- **An image that is not an image is refused before it reaches Venice.** A
  base64 data URL whose bytes are not a PNG, JPEG, GIF or WebP file made Venice
  answer with a bare "Stream error" (`500` on chat, `502` on image edits). Chat
  and image edits now answer `400` saying the image could not be read. The bytes
  decide, not the declared type, so a JPEG sent as `image/png` still works.

- **`sync` keeps a proxy address on another machine.** A `baseURL` that points
  at another host (the proxy on a server or VM) used to be overwritten with
  `127.0.0.1` on every sync. It is now kept, and `sync --base-url <url>` sets
  it. From @Vednix's work in #10.

- **Prompt token estimate no longer counts base64 as text.**
  `usage.prompt_tokens` used to count the base64 of an attached image as text,
  so one screenshot came to hundreds of thousands of tokens. Images of the
  latest user message are now counted by pixel size, older ones by their
  `[image]` placeholder, text and tool calls by their text. From @Vednix's
  work in #10.

- **Classic chat route (opt-in).** `VENICE_WEB_CHAT_ROUTE=classic` sends chat
  requests to `/api/inference/chat`, the web app's ordinary chat route, instead
  of the agent route. It serves the model that was asked for, honours
  `temperature`, `top_p` and `max_tokens`, and has no hidden server-side tool
  loop; it reads far less of a long prompt (the last 64,000 to 72,000
  characters on a free account, measured 2026-12-11). It also works on accounts where the
  agent route answers `403 creator_access_required`. The proxy now warns in the
  log when Venice answers with another model than the one requested, and when
  the agent route compacted the prompt. The route and both findings come from
  @Vednix's work in #10. `docs/PROTOCOL.md` §2d.

- **"Tool not found" mid-task with reasoning on.** With a reasoning variant
  (`medium`/`high`), DeepSeek sometimes calls tools natively; Venice's own agent
  loop then answers "Tool not found" up to ten times inside one response, and the
  model tells the user its tools are down. The last retry let that loop run to
  the end and its answer reached the client (the judge often called it
  "finished"). Now an answer written after a hidden "Tool not found" step is
  discarded and retried, and a retry after a native-call loop is sent with
  reasoning disabled. Measured with OpenCode on Linux, `deepseek-v4-1-flash-free`,
  `reasoningEffort: high`: about half of the requests looped from the 4th-5th
  tool batch on, with a "tools are unavailable" answer reaching the user; after
  the change every loop was recovered by the first retry (~3-8 s) and no such
  answer got through. With reasoning off: 0 loops in 59 requests.
  The proxy now stops a response at the first native call, before Venice answers
  "Tool not found" (it used to let 3 hidden steps run, 10-30 s), on every attempt.
  If every attempt of a turn loops, the answer says the tools work and that
  "continue" tries again, instead of an empty reply.
  A retry the judge asked for that is cut off this way is sent once more with
  reasoning off, instead of ending the turn with the answer the judge turned
  down.

- **A one-off Cloudflare block no longer ends the request.** Cloudflare
  sometimes answers a single curl request with its block page while the session
  is valid, and the proxy reported "Venice asked for a Cloudflare challenge
  (curl); refresh the cookies" although a plain retry worked. Blocked requests
  are now sent again up to twice with a short pause before the error is
  reported (`VENICE_WEB_CF_RETRIES`, `VENICE_WEB_CF_RETRY_DELAY`).

- **Image generation and editing**: `POST /v1/images/generations` and
  `POST /v1/images/edits` in OpenAI's shape, on the free web models
  (`z-image-turbo`, `chroma`, `wai-illu`; edits on `firered-image-edit`,
  `qwen-edit-uncensored`). The prompt is used verbatim, size and model are
  honoured, `n` runs in parallel, edits take multipart or JSON. Nothing is
  uploaded or stored. Verified on macOS and Linux. PROTOCOL §5b; the agent route
  and its events were first mapped by @crisazas in #4.

- **`kimi-k2-5` is gone from the catalogue.** The web catalogue bills it now
  (`usesCredits: true`), and this proxy only lists free models. Rerun
  `venice-web-sync` (or the installer); if OpenCode used it as the default model,
  pick another one.

- **Images.** Attach a screenshot in OpenCode and the model sees it, also on every
  tool step of the task it starts (an OpenCode run read `4719` off a test picture
  and wrote it to a file, on macOS and Linux). The bytes travel with the request
  as multipart; nothing is uploaded or stored. The image has to sit in the last
  user message or the model reaches for Venice's `view_media`, which the client
  cannot run (0/5 before, 5/5 after). The sync marks the 19 measured models with
  image input so OpenCode sends pictures to them. Protocol notes: PROTOCOL §2b;
  the multipart field names come from @crisazas's work in #4.

- **Linux works end to end.** Measured on Ubuntu 24.04 (Brave 157, curl 8.5.0 /
  OpenSSL 3.0.13) next to macOS, with the same account:
  - Sign-in read the cookie with the macOS key derivation (1003 PBKDF2 rounds;
    Chromium uses 1 on Linux) and, before that, died on a variable shadowing bug
    (`Cannot access 'profile' before initialization`). Both v10 (no keyring) and
    v11 (GNOME keyring) cookies now sign in. A cookie that is found but cannot be
    decrypted is reported as such instead of "no venice.ai cookie".
  - curl got its headers from `/dev/fd/3`, which Linux cannot open for Node's
    socket pipes (curl exit 26). They now go through a `0600` file that is
    removed as soon as curl has read it.
  - Cloudflare rejects the stock OpenSSL ClientHello (0/5); with `--tlsv1.3` the
    same request passes (10/10). OpenSSL builds of curl get that flag,
    `VENICE_WEB_CURL_TLS_ARGS` overrides it, and macOS is unchanged.
  - The systemd unit template now has the name `install.sh` looks for.
  Thanks to @crisazas for reporting and diagnosing these (#1, #2, #3).

- `skills/opencode-orchestrator/`: a Claude Code skill that lets Claude plan work,
  hand small tasks to `opencode run` workers and verify every result itself. The
  scripts close stdin (an open pipe made workers hang before the model was called),
  put a hard time limit on every run, check that the installed `opencode` accepts
  every flag used (an unknown flag exits 0 without running), and nudge the same
  session when a promised file did not change. See the README section.
- **Long tasks no longer give up on "Tool not found".** The web endpoint runs
  Venice's own agent loop inside one response: when the model called a tool with
  native function calling, Venice answered "Tool not found" and re-ran it, up to 10
  times, out of sight. The model then reported that its tools were broken and
  stopped without the result; asking again worked because the new turn started
  clean. The proxy now counts those internal steps, stops a response past 3 and
  retries with a reminder that the tools work and go in `tool_calls`. On the two
  tasks that triggered it, 4 of 20 runs ended that way before and 0 of 12 after.
  Format retries and judge checks have separate budgets now, so the last retry is
  always judged. `VENICE_WEB_DEBUG=1` logs every attempt with its step count.
- **A finished task now reports its result.** Long tasks could end with "done, the
  results are in report.md" or "all tests pass" without the numbers or answers the
  user asked for, and the user had to ask "sonucu söyle". The judge had no verdict for
  that and let 9 of 10 such replies through. It now has `missing_result`, which
  retries with a reminder to state the results, and that retry may replace the
  first answer. The tool prompt asks a `done` answer to carry the results. Probe:
  15/15 caught, 3/18 needless retries (all on "compute it into a file" requests).
- Inference requests go through the system `curl`. Cloudflare started blocking
  Node's own HTTP client on the inference route (403 "Attention Required!"), so
  every request failed with "refresh the cookies". curl over HTTP/1.1 with the
  user agent passed via `-A` gets through; `accept: text/event-stream` is no
  longer sent because it triggers the same block. One short-lived curl process
  per request, no browser, still no npm dependency. `VENICE_WEB_TRANSPORT`
  overrides the choice.
- Reasoning deltas now stream live instead of being buffered to the end of the
  reply, and an SSE keepalive comment goes out every 15 s. The client no longer
  sits through minutes of silence while a tool reply is parsed and retried.
- **No more word lists.** The plan detector (`looksLikePlan`) and the failure
  detector (`looksLikeFailure`) matched Turkish and English words; on 29 labelled
  turn endings from real sessions they caught 0 of 13 early stops and could never
  work in other languages. They are gone. Whether a turn may end is now decided by
  structure: the envelope has a required `status` (`continue`/`done`/`ask`), and
  `continue` without a tool call is retried. Every other answer after a tool
  result goes to a judge, a second model call (`qwen3-5-35b-a3b` by default) that
  reads the request, the last tool outputs and the reply. It caught ~87% of the
  real stops, also in German, Japanese and Spanish. Replaying the real stop points,
  the session went on at 18 of 18 (previous build: 15 of 18). Re-serialised
  history keeps its `status`, which took compliance from 8/15 to 15/15.
  `VENICE_WEB_JUDGE`, `VENICE_WEB_JUDGE_MODEL`, `VENICE_WEB_JUDGE_TIMEOUT`.
- **Structural JSON repair.** A new tolerant reader (`src/lib/lenient-json.mjs`)
  closes unclosed call objects, puts keys back into an `arguments` object that
  was closed too early, and tolerates unescaped quotes. All 8 broken shapes seen
  on 2026-11-04 (13 replies, 4 of them lost a tool call) now parse into complete
  calls; they are kept as fixtures in `test/fixtures/real-replies.mjs`. An
  envelope nested inside `content` is unwrapped. A reply that still cannot be
  read is retried instead of shown as raw JSON.
- **Calls are checked before they reach the agent.** Each call is validated
  against the tool's own JSON schema; an unknown tool (`view_media`) or a missing
  required argument (`edit` without `newString`) is sent back to the model with
  the exact problem and the list of available tools.
- DeepSeek's native `｜DSML｜` tool markup and invented `<tool_response>` blocks
  are stripped from answers; complete native `invoke` blocks become tool calls.
- The tool prompt asks for multi-line scripts to be written to a file first
  (OpenCode's shell scanner rejects multi-line quoted commands) and not to ask for
  permission the user already gave.
- `scripts/stress/`: eight self-verifying OpenCode tasks in five languages.
- Invented tool names (`bash`, `cat`, `ls`, ...) are mapped onto the available
  tools instead of failing as unknown.

## 0.1.4 - 2026-10-31

- Stop the session from pausing on a plan. Real session (a long
  multi-step task): after a tool result the model wrote "Şimdi ... arayacağım" with
  `tool_calls:[]` and the session went idle halfway through the task. The proxy now
  detects a reply that only announces the next step (`looksLikePlan`: closing
  sentences, a trailing colon, a numbered next-steps list) and retries it with an
  ACT NOW reminder.
- The retry reminder moved from the system prompt to a trailing **user** message,
  which the model obeys far more reliably (27 of 28 retries turned into tool calls
  in the real session, versus 1 of 5 before).
- New trigger: when the last tool output looks like a failure ("No such file",
  traceback, non-zero exit) and the model answers anyway, it is retried too. This
  came from a stress task where the model assumed a file existed and reported
  success without ever writing it.
- Tool prompt says not to end a turn with a plan.
- Stress suite result after these fixes: 16/16 verified tasks, twice in a row.

## 0.1.3 - 2026-10-31

- Survive the model's sloppy JSON. A real capture showed file content dumped
  straight after `"arguments":` with literal line breaks, which made
  `JSON.parse` fail: the tool calls were dropped and the envelope leaked into the
  visible answer. `extractEnvelopes()` now runs a repair ladder (control
  characters, trailing commas, raw argument blobs), a tolerant `salvageCalls()`
  fallback, and `cleanLeakedEnvelope()` so the leaked text becomes the answer.
  A tool call is no longer lost to invalid JSON.
- Raw argument blobs that are not JSON are wrapped as `{"content": ...}` instead
  of being passed through as an unparseable string.
- The tool prompt asks for escaped arguments (newlines as `\n`, quotes as `\"`).

## 0.1.2 - 2026-10-31

- Never forward a blank assistant turn. The model occasionally answers
  `{"content":"","tool_calls":[]}`; an empty reply is stored as an assistant
  message with no parts at all, so the turn shows nothing and the session looks
  frozen (`finish: stop`, no output, no error).
- An empty reply now triggers its own retry with a targeted reminder, a retry can
  no longer replace a real answer with a blank one (`preferAnswer`), and a last
  resort falls back to the raw text and then to an `(empty reply)` marker so the
  turn is always visible.
- The tool prompt states that `content` must not be empty unless a tool is called.

## 0.1.1 - 2026-10-31

- Scrub NUL bytes out of outgoing requests. The web endpoint answers
  `400 String must not contain null bytes` when one reaches `systemPrompt`, which
  breaks a session permanently; NUL bytes routinely arrive from `grep -a` /
  `cat` / `tail` over binary files. A raw control byte in a request body is now
  repaired before parsing too.
- Optional `--with-nul-plugin`: installs an OpenCode plugin that does the same
  for other providers (the official API has the same limit).

## 0.1.0 - 2026-10-31

Initial release.

- Local OpenAI-compatible proxy for the venice.ai web session (Clerk cookie auth, no password, no API key).
- 20 free web models, exposed as an OpenCode provider.
- Tool-call emulation with reliability safeguards: format reminder, single automatic retry, multi-envelope parsing, history normalisation, Code Mode wrapper filtering.
- `login`, `sync`, `doctor` CLIs, launchd/systemd install, unit + smoke tests.
