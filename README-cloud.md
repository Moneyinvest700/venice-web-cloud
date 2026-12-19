# venice-web-cloud

Public-host wrapper around [opencode-venice-web](https://github.com/CanArslanDev/opencode-venice-web) (MIT).
It exposes the same OpenAI-compatible API (`/v1/models`, `/v1/chat/completions`) but adds what a
server on the internet needs:

- binds `0.0.0.0:$PORT` (Render, Railway, any container host)
- `Authorization: Bearer $VENICE_API_KEY` on every data route (`/healthz` and `/` stay open)
- the Venice session can be set at boot (`VENICE_SESSION_JSON`) or later with
  `POST /admin/session` (Bearer key), so a new cookie never needs a redeploy
- `GET /admin/status` shows whether a session is loaded and which account it belongs to
- permissive CORS for browser clients

## Run

    docker build -t venice-web-cloud .
    docker run -p 10000:10000 -e VENICE_API_KEY=... -e VENICE_SESSION_JSON='{"client":"...","userAgent":"..."}' venice-web-cloud

## Session format

`VENICE_SESSION_JSON` is either the session file the upstream login writes
(`{"client": "<Clerk __client cookie>", "userAgent": "<browser UA>"}`) or a raw cookie header
string containing `__client=...`. The same body can be posted to `/admin/session` at any time.
