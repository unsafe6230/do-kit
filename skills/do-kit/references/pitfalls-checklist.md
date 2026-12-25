# Pitfalls checklist

Repository: https://github.com/unsafe6230/do-kit

Use this before designing, reviewing, or finishing a change. Paths below refer to files in that repository; clone https://github.com/unsafe6230/do-kit when you need to run its checks.

## Architecture

- [ ] Is one key truly one atom (room/document/session/account)? Not a global singleton.
- [ ] No per-row/per-message DO unless shared state requires it.
- [ ] Control plane separated from data plane; high-volume requests don't pass through a shared config object.
- [ ] No chatty DO-to-DO chains; no cross-object transaction assumed.
- [ ] List/search/analytics/global counters/rate limiting are not done by waking many DOs.
- [ ] Deterministic keys; sharding/fan-out considered for hot objects.
- [ ] Placement assumptions documented (first request location/backend region); no assumed move API.

## Concurrency and state

- [ ] No critical state only in class properties or WS attachments.
- [ ] `blockConcurrencyWhile()` only for init/migrations, not request handlers or external I/O.
- [ ] Read-modify-write uses transactionSync/transaction or optimistic version check.
- [ ] No external side effect before durable write; output gate semantics respected.
- [ ] Alarms: only one owner per DO; handler idempotent; errors bubble when retry is wanted.

## SQL and storage

- [ ] Query is read-only and passes keyword + `EXPLAIN` opcode guards.
- [ ] Single statement, max 100 KiB SQL, max 100 binds, max 100 tx statements.
- [ ] Internal tables (`_idem`, `_meta`, `_nonce`, `_stream*`, `_cf_*`) unreachable from user SQL.
- [ ] `PRAGMA user_version` not used; migrations tracked in a table in constructor.
- [ ] Cursors lazy/closed; `queryRows`/response byte budgets enforced; `truncated` set properly.
- [ ] All size checks use UTF-8 bytes (`utf8Bytes`/`jsonSize`), including emoji/multibyte input.
- [ ] Idempotency hashes canonical request, rejects same opId with different payload (409), and replays without duplicate change.
- [ ] Cross-DO crash window between `SqlDO` mutation and `GenericDO` `_idem`/rev is understood and tested/documented.

## WebSocket, presence, streams

- [ ] Hibernatable API (`acceptWebSocket`) used; constructor cheap; state restored from attachments/storage.
- [ ] Attachment payload <= 16 KB; critical state persisted; presence has heartbeat/close cleanup.
- [ ] Message frame limit 256 KiB except snapshot 4 MiB; hard frame gate respected.
- [ ] `sub` sends `res` before `log`; subscription cap 50; connection cap 200.
- [ ] `state.set` <= 16 KiB, sender excluded from state broadcast, `state-leave` on close.
- [ ] Viewer cannot mutate, `pub`, snapshot, or config; viewer cannot receive `change.body`; viewer form/live app hydrates when body is missing.
- [ ] Stream seq monotonic across compaction; snapshot atomic; older upTo rejected (409); compaction request at maxRows.
- [ ] `pub` non-persisted broadcasts to subscribers; persisted pub returns seq/rev and includes sender.

## Auth and security

- [ ] Key regex enforced after URL decode.
- [ ] Bearer token scopes and key patterns enforced per op; `API_TOKENS` hashes compared safely.
- [ ] WS ticket: exact 2 segments, HMAC verified, key match, expiry future <= 15 min, nonce required and single-use.
- [ ] Origin policy applies to all routes including health/version; no accidental CORS broadening.
- [ ] Error contract returns documented string codes; internal errors don't leak SQL/schema.
- [ ] Body/frame/UTF-8 limits, rate limiting, and response budgets intact.

## workerd / self-host

- [ ] [`wrangler.jsonc`](https://github.com/unsafe6230/do-kit/blob/main/wrangler.jsonc) and [`deploy/worker.tmpl.capnp`](https://github.com/unsafe6230/do-kit/blob/main/deploy/worker.tmpl.capnp) agree on classes/bindings/migrations/storage.
- [ ] `enableSql = true` and `durableObjectStorage` correct for local vs cluster mode.
- [ ] Secrets only via `fromEnvironment`; `/data/worker.capnp` mode 600 and secret-free.
- [ ] `BIND_ADDR`, `PORT`, `OUTBOUND_ALLOW`, `ALLOW_PRIVATE_NETWORK`, cluster values validated/escaped.
- [ ] Outbound default public-only; private/local only explicit; no untrusted config interpolation.
- [ ] Container non-root UID 65532, `/data` writable/persistent, read-only root compatible, no shell dependencies at runtime except bundled busybox.
- [ ] Healthcheck `/health`; TLS reverse proxy or loopback-only exposure; WebSocket upgrade headers configured.
- [ ] Cluster: `--experimental`, same bucket/key/config, private encrypted network, `/ready` checked, leader drain/lease behavior understood, bucket credential protection.
- [ ] `workerd` not treated as hardened sandbox; unsupported/experimental features not assumed.

## Test and finish

- [ ] `bun run check` passes (oxlint for gateway + examples, `go vet` for both examples, `tsc`, `vue-tsc`, root e2e) from the repo checkout at https://github.com/unsafe6230/do-kit.
- [ ] New behavior has tests in [`test/e2e.mjs`](https://github.com/unsafe6230/do-kit/blob/main/test/e2e.mjs) or unit tests; failure path and limit tests included.
- [ ] [`openapi.yml`](https://github.com/unsafe6230/do-kit/blob/main/openapi.yml) updated for protocol/op/limit/error changes (HTTP and WS schemas).
- [ ] [`examples/collaborative/`](https://github.com/unsafe6230/do-kit/tree/main/examples/collaborative) updated/tested if change affects viewer hydration, streams, state, or change payloads.
- [ ] Self-host smoke tested if container/template/cluster changed (health, mode 600 config, no secrets, unprivileged user).
- [ ] Skill references updated if invariants changed.
