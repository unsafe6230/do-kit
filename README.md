# do-kit

one durable object per key. sql, kv, alarms, websocket channels/streams/state. that's it.

i keep needing durable objects for the messy realtime bits — draft forms, cursors, chat, undo — and kept rewriting the same wiring. this is the part that shouldn't be app-specific.

- `openapi.yml` — the actual contract (http + websocket)
- `examples/minimal/` — start here: tiny Go + HTML quickstart (chat + presence, no build step)
- `examples/collaborative/` — full-featured showcase app (form, code, text, chat); read the reading guide first
- `deploy/` — workerd image if you'd rather not touch cloudflare
- `src/` — the whole gateway
- `skills/do-kit/` — agent skill for implementing and self-hosting it without DO/workerd pitfalls

local dev: `cp .dev.vars.example .dev.vars && chmod 600 .dev.vars`, fill in random tokens (`openssl rand -hex 32`), keep `ALLOW_DDL=0` unless a test needs DDL.

app logic stays in the app. undo tree, chat, and follow mode live in `examples/`, not here.

license: [`apache-2.0`](LICENSE). self-hosting runs [`workerd`](https://github.com/cloudflare/workerd) (apache-2.0); not affiliated with cloudflare.
