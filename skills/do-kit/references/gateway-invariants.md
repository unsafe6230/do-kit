# do-kit gateway invariants

Repository: https://github.com/unsafe6230/do-kit

Use this before changing core gateway code or protocol. It describes the current contract in that repository's source and OpenAPI file. If this skill folder is used standalone, these are the authoritative links:

- [`src/index.ts`](https://github.com/unsafe6230/do-kit/blob/main/src/index.ts)
- [`src/generic-do.ts`](https://github.com/unsafe6230/do-kit/blob/main/src/generic-do.ts)
- [`src/sql-do.ts`](https://github.com/unsafe6230/do-kit/blob/main/src/sql-do.ts)
- [`src/common.ts`](https://github.com/unsafe6230/do-kit/blob/main/src/common.ts)
- [`openapi.yml`](https://github.com/unsafe6230/do-kit/blob/main/openapi.yml)
- [`test/e2e.mjs`](https://github.com/unsafe6230/do-kit/blob/main/test/e2e.mjs)
- [`deploy/`](https://github.com/unsafe6230/do-kit/tree/main/deploy)
- [`examples/collaborative/`](https://github.com/unsafe6230/do-kit/tree/main/examples/collaborative)

## Process architecture

- [`src/index.ts`](https://github.com/unsafe6230/do-kit/blob/main/src/index.ts): public Worker router. Handles `/health`, `/version`, `/ws/<key>` upgrade + ticket verification, and `POST /o/<key>` auth/body checks, then forwards to `GenericDO`.
- `GenericDO`: per-key controller. Owns `_idem`, `_meta`, `_nonce`, `_stream`, `_stream_snap`, `_stream_cfg`, KV API, alarms, rate limiter, WebSocket hibernation state/broadcast, change events, and SQL orchestration. Calls `SqlDO` for user SQL.
- `SqlDO`: per-key isolated SQLite for user tables. No user SQL can access `GenericDO` internal tables.
- One key creates both a `GenericDO` and `SqlDO` using deterministic `idFromName(key)`. Keep `GENERIC` and `SQL` bindings and both migrations (`v1`, `v2`) consistent in Wrangler and capnp.

## Auth and routing

- Key regex: `^[A-Za-z0-9_.:/-]{1,200}$` (URL-decode params first; reject bad encoding).
- HTTP: `POST /o/<key>` with `Authorization: Bearer <token>`.
  - `API_TOKEN`: full scopes `read`, `write`, `alarm`, `ws`, all keys.
  - `API_TOKENS`: JSON array of `{ tokenSha256, scopes, keys }`; compare SHA-256 hex in constant time; key patterns support `*` glob and exact patterns.
  - Scope mapping: `read` for `query`, `kv.get`, `kv.list`, `alarm.get`; `alarm` for `alarm.set`/`delete`; `write` for `exec`, `tx`, `kv.put`, `kv.delete`, streams pub/compaction/config, state/presence. Missing scope = 403.
  - Body max 256 KiB; valid JSON required; missing/invalid op = 400.
- Origin policy: applies to every route including `/health` and `/version`. If `Origin` is present it must match `ALLOWED_ORIGINS` (or `*`, or any value when unset/empty). Requests with no `Origin` are allowed. No CORS headers or `OPTIONS` preflight.
- `/health` and `/version`: unauthenticated, `GET`/`HEAD` only, origin-checked, no other methods. `/version` returns `{ name: "do-kit", version }`.
- WebSocket: `GET /ws/<key>?ticket=...` with `Upgrade: websocket`, `WS_TICKET_SECRET` configured (else 503), key validated.
  - Ticket is exactly two non-empty dot-separated base64url segments: payload + HMAC-SHA256 signature. Payload: `{ k: key, e: expiryMs, n: nonce, r?: "editor"|"viewer" }`.
  - TTL must be future and <= 15 minutes from now. Nonce required, max 200 chars, single-use stored in `_nonce` with expiry; replay = 401. Payload key must equal URL key.
  - Role defaults to editor; viewer is read-only (see below). Gateway forwards role/nonce/expiry as internal headers to `GenericDO`.

## HTTP protocol

- All ops go through `POST /o/<key>` as `{ op, ... }`.
- `query`: `{ sql, bind?, limit? }` — read-only, returns `{ rows, truncated }`; row count capped by `limit` and `LIMITS.queryRows`.
- `exec`: requires `opId`; `{ sql, bind }` — one mutation statement inside transaction; returns mutation payload + rev.
- `tx`: requires `opId`; `{ stmts: [{ sql, bind? }] }` — 1..100 statements in one `transactionSync`; returns `{ results }`.
- `kv.get` / `kv.put` / `kv.delete` / `kv.list`: KV on SQLite storage. Key regex `^[A-Za-z0-9_.:/@-]{1,512}$`; put requires `value`; list supports prefix/start/end/limit/reverse, max 1000 entries and 1 MiB response.
- `alarm.set` / `alarm.delete` / `alarm.get`: one alarm per key; `at` is epoch ms.
- Errors: `{ error: { code, message, retryable } }` with contract codes only; statuses mapped in `statusFor()`; internal errors return generic `internal error`.
- Unknown op = 400 `invalid`.

## WebSocket protocol

Server messages:

- On connect: `{ type: "hello", key, rev }`, then `{ type: "peers", peers: [{ id, state }] }`.
- Request/response: client sends op body + optional `reqId`; server replies `{ type: "res", reqId, ok: true, data }` or `{ type: "res", reqId, ok: false, error }`.
- Native ops: `sub`, `unsub`, `pub`, `stream.read`, `stream.snapshot`, `stream.config`, `state.set`.
- All HTTP-style ops also work over WS (subject to role/scopes).
- Broadcasts: `log`, `event`, `state`, `state-leave`, `change`, `stream.compact-request`, `stream.compacted`.
- Frame limits: parse accepts up to `messageHard` (~4.016 MiB); normal messages max 256 KiB; only `stream.snapshot` may use the larger frame (snapshot data max 4 MiB). Oversized = `payload_too_large`.
- Viewer allowed: `query`, `kv.get`, `kv.list`, `alarm.get`, `sub`, `unsub`, `stream.read`, `state.set`. Viewer forbidden: all mutations, `pub`, `stream.snapshot`, `stream.config`.
- `state.set`: `data` max 16 KiB; stored in WS attachment; broadcast `{ type: "state", id, data }` to other sockets (sender excluded); response `{ id }`. On close, `state-leave`.
- Attachments: `{ id, role, state, subs }`; persisted with `serializeAttachment`; max 50 subs per connection, 200 connections per DO. `sub` responds `res` before `log` (CORE-09).
- `webSocketClose` echoes valid close code/reason; error closes with 1011.

## Idempotency (`exec` / `tx`)

- `opId` must be a non-empty string.
- Canonical request hash = SHA-256 of canonical JSON over `{ op, sql, bind, stmts }` (bind normalized to array; stmts normalized per statement). Same `opId` + different hash = 409 `conflict`.
- Stored in `_idem(op_id PK, op_hash, response, created_at)` with 24 h TTL, pruning old rows, capped at 200 entries.
- Replay within TTL returns cached response and sets `replayed = true`; it must **not** emit another `change` event.
- In-flight same-op requests wait/dedupe via the in-memory `inflight` map.
- Crash window: `SqlDO` runs the mutation first; `GenericDO` then writes `_idem`/rev/change. A crash between those can leave a committed SQL mutation without `_idem`, so a later replay may execute again. Never describe the gateway as exactly-once across this boundary; changes must preserve awareness and add tests/compensation if addressing it.

## SQL guards and limits

- SQL max 100 KiB UTF-8; binds max 100; tx max 100 statements; bind must be array.
- Exactly one statement per string; semicolons outside comments/strings/quoted identifiers rejected.
- Always reject `ATTACH`, `DETACH`, `PRAGMA`, `VACUUM`, `REINDEX`, `ANALYZE`, transaction control (`BEGIN`/`COMMIT`/`ROLLBACK`/`SAVEPOINT`/`RELEASE`).
- `query` must lead with `SELECT`/`WITH`/`VALUES`, pass write-keyword scan on stripped SQL, and pass SQLite `EXPLAIN` opcode guard (no write opcodes).
- `exec`/`tx` DDL (`CREATE`/`ALTER`/`DROP`) allowed only when `ALLOW_DDL=1`.
- Reject references to internal tables (`_stream*`, `_idem`, `_meta`, `_nonce`, `_cf_*`, `__cf_*`, `pragma_*`) after stripping comments/strings/quoted identifiers.
- Query cursor stops after `limit` rows (reads one extra to set `truncated`), budgets response bytes (1 MiB query, 512 KiB mutation), and closes cursor; `rowsWritten` returned for mutations.
- Wire encoding: strict base64 `{"$b64": ...}` for binary; `toWire` handles ArrayBuffer/views/Date and avoids `__proto__` pollution; byte checks use `utf8Bytes`/`jsonSize`.

## State, rev, change, and events

- `_meta` stores `rev` and fixed-minute rate-limit bucket `rl:<minute>`. Every mutation bumps rev (`exec`, `tx`, `kv.put`, `kv.delete`, `alarm.set`, `alarm.delete`, `stream` persist/snapshot/config).
- HTTP mutation success broadcasts `change` to all WS connections; WS mutation broadcasts to all except sender. Viewers receive metadata only `{ type:"change", key, rev, op }`; editors receive body too. Replayed mutations do not broadcast.
- `query`/`kv.get`/`kv.list`/`alarm.get` are read-only and never bump rev.
- Rate limit is per key, fixed 60 s window in `_meta`; env `RATE_LIMIT_PER_MIN` (default 600; the dev example sets 600 so multi-tab collaborative tests are not throttled); exceeded = 429 `rate_limited` retryable. All ops and native WS ops count.
- Alarm: `alarm()` writes `_alarm_fired_at` KV, optionally POSTs `{ key, at }` to `ALARM_WEBHOOK` with `x-do-key` + optional `x-do-token`; fetch errors bubble so the platform can retry. `alarm.set/delete` bump rev; one alarm per key.

## Streams (`_stream*`)

- `_stream(channel, seq, data, created_at, PK(channel, seq))`; `_stream_snap(channel PK, data, up_to)`; `_stream_cfg(channel PK, max_rows)`.
- Channel regex same as key regex. Data opaque JSON.
- `sub`: check channel + subscription cap, save attachment, then send `res` success and `log` (`channel`, `snapshot`, `entries`, `lastSeq`). `since` omitted returns snapshot + entries from `snapshot.up_to`.
- `pub`: without `persist` broadcasts `event { channel, data }` to subscribers only and returns seq null; with `persist=true` transactionally computes monotonic `seq = max(max stream seq, snapshot up_to) + 1`, inserts row, bumps rev, broadcasts `event` to subscribers including sender, then returns `{ channel, seq, persisted, rev }`. At `count >= maxRows`, send `stream.compact-request` to publisher.
- `stream.read`: `since` non-negative int optional; `limit` 1..1000; returns snapshot (only when since omitted) + entries + lastSeq.
- `stream.snapshot`: data <= 4 MiB; `upTo` non-negative int; atomic upsert snapshot + delete rows `seq <= effective`; reject `upTo` older than existing snapshot with 409; `effective = min(requested, max(max stream seq, existing upTo))`; broadcasts `stream.compacted`; bumps rev; returns `{ channel, upTo, rev }`.
- `stream.config`: `maxRows` 1..10000 (`LIMITS.streamMaxRowsHard`); updates `_stream_cfg` in transaction and bumps rev.
- Stream data max 128 KiB (`LIMITS.streamData`). Snapshot max 4 MiB. Default max rows from `DEFAULT_STREAM_MAX_ROWS` (default 50, capped at hard limit).

## Limits ([`src/common.ts`](https://github.com/unsafe6230/do-kit/blob/main/src/common.ts))

Keep these centralized and UTF-8 based:

- body/message 256 KiB; messageHard 4 MiB + 16 KiB; sql 100 KiB; bind 100; stmts 100
- queryRows 1000; queryResponse 1 MiB; mutationResponse 512 KiB; kvListResponse 1 MiB
- kvKey 512; kvValue 128 KiB; streamData 128 KiB; snapshot 4 MiB; state 16 KiB
- subs 50; connections 200; streamMaxRowsHard 10000; idemEntries 200; IDEM_TTL_MS 24 h

## Known caveats

- Viewer `change` contains no body; apps must hydrate/read to show viewer live updates.
- Cross-DO mutation/idempotency crash window described above.
- Self-host cluster and workerd runtime are not equivalent to full Cloudflare; see `workerd-selfhost.md`.
- `ALLOW_DDL=1` should be dev/test-only by default.

## Files that usually change together

Repository: https://github.com/unsafe6230/do-kit

- Protocol/ops/limits: [`src/common.ts`](https://github.com/unsafe6230/do-kit/blob/main/src/common.ts), [`src/index.ts`](https://github.com/unsafe6230/do-kit/blob/main/src/index.ts), [`src/generic-do.ts`](https://github.com/unsafe6230/do-kit/blob/main/src/generic-do.ts), [`src/sql-do.ts`](https://github.com/unsafe6230/do-kit/blob/main/src/sql-do.ts), [`openapi.yml`](https://github.com/unsafe6230/do-kit/blob/main/openapi.yml), [`test/e2e.mjs`](https://github.com/unsafe6230/do-kit/blob/main/test/e2e.mjs).
- DO classes/bindings/migrations: [`wrangler.jsonc`](https://github.com/unsafe6230/do-kit/blob/main/wrangler.jsonc), [`deploy/worker.tmpl.capnp`](https://github.com/unsafe6230/do-kit/blob/main/deploy/worker.tmpl.capnp), [`deploy/entrypoint.sh`](https://github.com/unsafe6230/do-kit/blob/main/deploy/entrypoint.sh) if env/config rendering changes.
- Deploy/security: [`deploy/Containerfile`](https://github.com/unsafe6230/do-kit/blob/main/deploy/Containerfile), [`deploy/README.md`](https://github.com/unsafe6230/do-kit/blob/main/deploy/README.md), root [`README.md`](https://github.com/unsafe6230/do-kit/blob/main/README.md), [`.dev.vars.example`](https://github.com/unsafe6230/do-kit/blob/main/.dev.vars.example).
- Example behavior (viewer hydration, streams, presence): [`examples/collaborative/`](https://github.com/unsafe6230/do-kit/tree/main/examples/collaborative) tests and docs.
