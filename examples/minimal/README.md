# Minimal example

The smallest useful do-kit app: a Go server mints a WebSocket ticket, and a plain HTML/CSS/JS page connects directly to the gateway for a shared chat stream and live presence. No build step, database, or frontend framework.

## Run

From the repo root, configure and start the gateway:

```sh
cp .dev.vars.example .dev.vars
chmod 600 .dev.vars
# replace placeholders with random values, then:
bun run dev
```

In a second terminal:

```sh
cd examples/minimal
go run .
# open http://127.0.0.1:3010 in two tabs
```

Open the page in two tabs or browsers: new messages and online names appear live.

This example uses `WS_TICKET_SECRET` from `.dev.vars` to sign WebSocket tickets. If you replaced `WS_TICKET_SECRET` with a random value (as `.dev.vars.example` recommends), pass the same value to the example:

```sh
DO_WS_SECRET="<same value as WS_TICKET_SECRET>" go run .
```

If you left the default `dev-ws-ticket-secret`, plain `go run .` works.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `DO_KIT_URL` | `http://127.0.0.1:8787` | Gateway base URL |
| `DO_WS_SECRET` | `dev-ws-ticket-secret` | HMAC secret shared with gateway `WS_TICKET_SECRET` |
| `ADDR` | `127.0.0.1:3010` | Go server listen address |
| `DO_KEY` | `minimal:demo` | Gateway key (one durable object per key) |

The browser connects to the gateway directly, so `http://127.0.0.1:3010` must be allowed by the gateway's `ALLOWED_ORIGINS` (already included in `.dev.vars.example`).

## Tests

```sh
go test ./...
go vet ./...
```
