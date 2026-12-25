# do-kit

durable objects are fantastic. unfortunately, they're just javascript.

i built this because i wanted durable-object-style state from languages other than javascript, without tying my app to the cloudflare ecosystem or to durable object apis. so the gateway is just http + websocket: any language can use it, and app logic stays in your app.

run it on cloudflare's durable objects or self-host it on workerd. the gateway is the same either way.

- `openapi.yml` — the actual contract (http + websocket)
- `examples/minimal/` — start here: tiny go + html quickstart (chat + presence, no build step)
- `examples/collaborative/` — full-featured showcase app (form, code, text, chat); read the reading guide first
- `deploy/` — workerd image if you'd rather not touch cloudflare
- `src/` — the whole gateway
- `skills/do-kit/` — agent skill for implementing and self-hosting it without DO/workerd pitfalls

local dev: `cp .dev.vars.example .dev.vars && chmod 600 .dev.vars`, fill in random tokens (`openssl rand -hex 32`), keep `ALLOW_DDL=0` unless a test needs DDL.

## api token

there is no dashboard or signup. you generate the bearer token yourself and configure it on the gateway:

- local: `openssl rand -hex 32` → put it in `.dev.vars` as `API_TOKEN=...`
- self-host: pass the same value via `-e API_TOKEN=...` (see `deploy/`)
- cloudflare: `bunx wrangler secret put API_TOKEN` (and `WS_TICKET_SECRET` for websocket tickets)

send it as `Authorization: Bearer <API_TOKEN>` on `POST /o/<key>`. websocket tickets are signed by your app with `WS_TICKET_SECRET`, not with `API_TOKEN`.

for scoped tokens, hash the token with `printf '%s' "$TOKEN" | sha256sum` and add it to `API_TOKENS`, e.g. `{"tokenSha256":"...","scopes":["read"],"keys":["ro:*"]}`.


license: [`apache-2.0`](LICENSE). self-hosting runs [`workerd`](https://github.com/cloudflare/workerd) (apache-2.0); not affiliated with cloudflare.
