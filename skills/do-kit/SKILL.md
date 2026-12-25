---
name: do-kit
description: Implement, review, and self-host the do-kit Cloudflare Durable Objects gateway (GenericDO/SqlDO on workerd). Use when changing gateway protocol, SQL/KV/streams/WebSockets/alarms/auth/idempotency, migrations, Wrangler/Cap'n Proto config, container/cluster, or examples.
---

# do-kit

Generic Durable Objects gateway. One key is one logical DO atom. `GenericDO` owns control state; `SqlDO` owns user SQLite. App logic stays in apps, not here.

Repository: https://github.com/unsafe6230/do-kit

This skill folder is self-contained and can be copied/used without the repository. File names mentioned below live in that repository; clone it before running repo commands. If you only have this skill folder, the references still document the contract, but code and tests require the repo checkout.

## Read before changing

- Core, protocol, or data path: `references/gateway-invariants.md`, then `references/durable-objects.md`.
- Self-host, container, Wrangler/Cap'n Proto, or cluster: `references/workerd-selfhost.md`.
- Before review or finish: `references/pitfalls-checklist.md`.
- Sources and talks: `references/sources.md`.

## Non-negotiables

1. One key = one atom. Do not add a global singleton, global counter/rate limiter, per-row/per-message DO, or chatty DO-to-DO chain.
2. Keep application logic (Yjs, chat, undo, form fields) out of core.
3. Keep user SQL isolated in `SqlDO`. `GenericDO` tables `_idem`, `_meta`, `_nonce`, `_stream*` are internal and must never be reachable through `query`/`exec`/`tx`.
4. Keep `query` read-only, `exec`/`tx` single-statement/transactional, DDL gated by `ALLOW_DDL`, and all SQL guards and byte limits intact.
5. `exec` and `tx` require `opId`. Hash the canonical request, reject mismatches with 409, and replay cached responses without re-broadcasting `change`.
6. Do not claim exactly-once across `SqlDO` and `GenericDO`: the SQL mutation and the `_idem`/rev update are separate storage operations. Document and test around that crash window.
7. Do not store critical state only in class fields or WebSocket attachments. Attachments are for connection state (max 16 KB), survive hibernation only, and are lost on disconnect.
8. Preserve auth boundaries: scopes, key patterns, HMAC ticket with single-use nonce, editor/viewer rules, origin policy, rate limit, connection/subscription limits.
9. Measure payloads in UTF-8 bytes, never JavaScript string `.length`. Use `LIMITS` and existing helpers. Stop cursors lazily instead of materializing unbounded rows.
10. Protocol/op changes require updates to [`openapi.yml`](https://github.com/unsafe6230/do-kit/blob/main/openapi.yml), [`test/e2e.mjs`](https://github.com/unsafe6230/do-kit/blob/main/test/e2e.mjs), affected docs/examples, and this skill's references if the contract changed.
11. DO class, binding, or migration changes must stay in parity between [`wrangler.jsonc`](https://github.com/unsafe6230/do-kit/blob/main/wrangler.jsonc) and [`deploy/worker.tmpl.capnp`](https://github.com/unsafe6230/do-kit/blob/main/deploy/worker.tmpl.capnp) (`new_sqlite_classes`, `enableSql`, bindings, storage).
12. Self-host defaults stay secure: secrets via `fromEnvironment`, never rendered into `/data/worker.capnp`; public-only outbound unless explicitly opted in; loopback or TLS reverse proxy; non-root container; private network for cluster peers.

## Verification

Run these from a checkout of https://github.com/unsafe6230/do-kit (clone it first if you only received this skill folder).

Core change:

```sh
bun run check
```

`bun run check` runs oxlint (gateway, collaborative web, minimal web), `go vet` (both examples), `tsc`, `vue-tsc`, and the root e2e.

Examples when touched ([`examples/collaborative`](https://github.com/unsafe6230/do-kit/tree/main/examples/collaborative)):

```sh
cd examples/minimal && go test ./...
cd examples/collaborative/web && bun run build && bun test
cd examples/collaborative && go test ./...
cd examples/collaborative && bun e2e/smoke.mjs
```

[`examples/collaborative/e2e/smoke.mjs`](https://github.com/unsafe6230/do-kit/blob/main/examples/collaborative/e2e/smoke.mjs) needs the gateway and system Chrome through Playwright.

Deployment/container/cluster when touched:

- Build the image and check `/health`.
- Confirm `/data/worker.capnp` is mode 600 and contains no secret sentinels.
- Confirm non-root UID, writable `/data`, and healthcheck.
- Cluster: confirm `/ready` on the peer port, same bucket/key/config on all nodes, and private-only peer traffic.

Do not weaken guards or tests to make a change pass.
