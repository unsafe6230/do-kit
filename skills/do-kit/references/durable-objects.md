# Durable Objects: model, limits, and pitfalls

Use this reference when designing or reviewing state, concurrency, storage, WebSockets, alarms, or scaling.

## Mental model

- A Durable Object (DO) is a **single-threaded, globally unique object** with its own durable storage (recommended: SQLite).
- **One name/key routes to exactly one DO instance globally.** In do-kit, one gateway key maps to one `GenericDO` and one `SqlDO`, both derived from the same key name.
- DOs are **logical small servers**, not physical servers. A host runs many DO instances.
- Each DO is an **atom of coordination**: the largest unit that must update atomically and the smallest unit that can serve alone (room, document, session, account, workspace).
- DOs are **not** a shared database. Cross-object queries, lists, search, analytics, and global counters should live in D1/KV/R2/Queues/analytics services or a scoped index, not by waking every DO.

## Lifecycle and concurrency

- Constructor runs on wake. `blockConcurrencyWhile()` is for initialization and migrations only; never wrap normal request handling or external I/O in it.
- In-memory class fields are disposable. Eviction, hibernation, code deploy, or restart wipes them. Persist critical state before external side effects.
- **Input gates** hold new events while synchronous JS runs; **output gates** hold responses and external side effects until storage writes are durable. Do not bypass this with unawaited background side effects.
- Awaiting external I/O can interleave requests. Use `transactionSync()`/`transaction()` or optimistic version checks for read-modify-write logic.
- One DO is single-threaded. Parallel work for one user/agent needs multiple objects or separate work units; one object serializes all work.
- Cloudflare code deploy defaults to deferred update; objects can keep old code briefly, then restart with fresh memory. Persist state, don't rely on warm instances.

## Limits (verify current docs before hard-coding)

| Area | Limit |
| --- | --- |
| Throughput per DO | soft ~1,000 req/s; excess queues then may return overloaded |
| Storage per DO | 10 GB paid; Free plan lower (currently 1 GB per object / 5 GB account) |
| Key + value | 8 MB combined |
| SQL row / string / BLOB | 8 MB |
| SQL statement text | 100 KB |
| SQL binds | 100 parameters; max 32 args to a SQL function |
| SQL columns | 100 per table |
| SQLite LIKE/GLOB pattern | 50 bytes |
| WebSocket received message | 32 MiB at platform level; do-kit enforces tighter limits |
| WebSocket attachment serialized size | 16,384 bytes |
| CPU time | 30 s default per invocation; configurable up to 5 min |
| Alarm handler wall time | 15 min |
| Outbound fetch body | 100 MiB default |

The Cloudflare Connect talk cites ~128 MB memory per DO and roughly sub-megabyte marginal memory cost per object. Treat memory as bounded and ephemeral; check current platform docs for exact limits.

## SQLite storage

- Each DO's SQLite lives on the same machine as the object; reads/writes are synchronous from the DO's view.
- Prefer SQLite-backed classes (`new_sqlite_classes` in Wrangler migrations; `enableSql = true` in workerd capnp).
- `PRAGMA user_version` is not supported. Track schema version with a migrations table and run migrations in the constructor inside `blockConcurrencyWhile()`.
- Transactions: use `storage.transactionSync()` for synchronous read-modify-write/transactional statements; use `transaction()` across async boundaries only when needed.
- Cursors: read lazily, track `rowsRead`, and `close()` cursors. Do not `toArray()` an unbounded query.
- Add indexes for frequent filters/orderings. Indexes cost write work.
- Deleting a key/table is not the same as removing all DO storage; `storage.deleteAll()` (and `deleteAlarm()`) is needed to fully release storage.
- do-kit already sets stricter SQL/query/response limits in [`src/common.ts`](https://github.com/unsafe6230/do-kit/blob/main/src/common.ts); enforce them in UTF-8 bytes.

## WebSockets and hibernation

- Use the **Hibernation WebSocket API** (`state.acceptWebSocket(server)`) in production code. It keeps clients connected while the DO sleeps and wakes on the next message.
- `serializeAttachment()`/`deserializeAttachment()` persist per-connection state through hibernation (max 16 KB). Attachments are lost when the socket closes.
- Restore session state from durable storage after reconnect. Use heartbeats/deadlines for presence and clean up on close.
- Close handshake: reply with `ws.close()` in `webSocketClose`; handle abnormal `1006` without assuming a close frame. Runtime handles ping/pong automatically without waking the DO.
- Batch many small logical messages into fewer frames (for example every 50–100 ms or 50–100 messages). Each frame has context-switch overhead.
- Hibernation applies to server-side WebSockets. Outbound WebSockets do not hibernate and can keep a DO alive.

## Alarms

- Each DO has **one alarm**; `setAlarm()` overwrites the previous one. Only one owner/timer should control a given DO's alarm.
- Alarm handler wall time is 15 minutes. Make handlers idempotent; retries can happen.
- Persist alarm-driven state before side effects. do-kit forwards alarms to `ALARM_WEBHOOK` and lets fetch errors bubble so the platform retries.

## Architecture and scaling

- **Separate control plane and data plane.** Administrative/config operations may use scoped DOs. High-volume resource traffic should hit its resource DO directly, not pass through a shared control DO on every request.
- Publish configuration outward (KV/R2) instead of making every request query a global object.
- Use deterministic names (`getByName`/`idFromName` equivalent) derived from resource keys.
- **Avoid hot singletons**: one DO per whole chat/org/user can bottleneck because it is single-threaded and ~1,000 req/s. Shard per channel, document, conversation, task, or session when needed.
- Avoid making one DO per row/message/tool call when those writes need shared atomic state.
- For fan-out (many subscribers), use shards/relays/leaves or Queues instead of broadcasting everything from one hot object. A hub/relay/leaf topology scales large rooms.
- Avoid chatty DO-to-DO chains. Prefer a horizontal layer of DOs; cross-object transactions do not exist.
- Placement is near the first request by default. A backend in another region can accidentally pin DOs near that backend. Jurisdictions can restrict placement, but there is no direct "move object" API; create new objects in the desired region and migrate data.
- Use D1/KV/R2/Queues/Workflows/analytics for shared configuration, big blobs, async work, and cross-resource queries. Keep coordination state in DOs.

## Retries and errors

- Runtime retries some failed DO calls automatically when `.retryable = true` (default up to 5 attempts, no retry starts after 10 s). HTTP error responses are not retried.
- Do **not** retry `.overloaded = true`; retrying makes overload worse.
- Stubs can become broken after an exception; create a new stub for subsequent attempts.
- Retry only idempotent work, with exponential backoff and low attempt counts. Mark only safe RPC/fetch methods as `retryable()`; do not mark non-idempotent mutations.
- Normalize errors at the gateway boundary; do not leak SQL/schema/internal details.

## Anti-patterns checklist

- Global rate limiter/counter in one DO.
- One DO per user that must run parallel tasks.
- Per-request `blockConcurrencyWhile`.
- Treating in-memory state as durable.
- Async external side effect before write durability.
- Cross-DO read-modify-write without idempotency/compensation.
- Listing/searching by waking many DOs.
- Unbounded SQL results or JSON payloads.
- Multiple independent alarm writers on one DO.
- Assuming self-host workerd equals the full Cloudflare platform.
