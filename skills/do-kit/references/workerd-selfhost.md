# workerd and self-hosting

Repository: https://github.com/unsafe6230/do-kit

Use this reference when touching [`wrangler.jsonc`](https://github.com/unsafe6230/do-kit/blob/main/wrangler.jsonc), [`deploy/`](https://github.com/unsafe6230/do-kit/tree/main/deploy), container images, runtime env, or cluster mode.

## What workerd is

`workerd` is the open-source Workers/Durable Objects runtime behind Cloudflare Workers. It runs standalone on one machine or as an **experimental cluster** over an object-store bucket (`s3://`, R2, `gs://`, `az://`).

Cloudflare-managed DOs remain the GA/default production target. Self-host mode is for control, locality, or avoiding Cloudflare dependency; know its limits before promising production behavior.

## Configuration parity

There are two configurations that must stay in sync:

1. [`wrangler.jsonc`](https://github.com/unsafe6230/do-kit/blob/main/wrangler.jsonc): dev/deploy (`main`, `compatibility_date`, DO bindings, migrations `new_sqlite_classes`).
2. [`deploy/worker.tmpl.capnp`](https://github.com/unsafe6230/do-kit/blob/main/deploy/worker.tmpl.capnp): baked into the container and rendered by [`entrypoint.sh`](https://github.com/unsafe6230/do-kit/blob/main/deploy/entrypoint.sh).

If you add/change a DO class, binding, migration, or limit:

- Update both configs in the same change.
- For SQLite classes, use `new_sqlite_classes` in Wrangler and `enableSql = true` in capnp namespaces.
- Keep `durableObjectStorage = (localDisk = "state")` for local container state; cluster mode replaces/uses bucket storage via the generated `cluster` field.
- `compatibilityDate` must be supported by the pinned workerd version. workerd versions are date-based; upgrading does not break older compatibility dates, but behavioral changes still need tests.
- Do not rely on unsupported Wrangler fields; `workerd serve` errors on unknown fields in `wrangler.json`.

## Self-host template and secrets

The container template ([`deploy/worker.tmpl.capnp`](https://github.com/unsafe6230/do-kit/blob/main/deploy/worker.tmpl.capnp)) renders a capnp config at `/data/worker.capnp` with mode `0600` via [`deploy/entrypoint.sh`](https://github.com/unsafe6230/do-kit/blob/main/deploy/entrypoint.sh).

- Secrets (`API_TOKEN`, `API_TOKENS`, `WS_TICKET_SECRET`, `ALARM_TOKEN`, cluster key/credentials) are passed through **environment bindings (`fromEnvironment`)**, never interpolated into the config.
- `ALLOW_DDL`, origins, rate limits, stream defaults, webhook URL/token are also environment bindings.
- `OUTBOUND_ALLOW` is validated and escaped before interpolation. Do not template untrusted strings directly into Cap'n Proto.
- `BIND_ADDR=*`: container default for port forwarding; keep published ports on loopback unless a TLS reverse proxy is in front.
- `PORT` default `8787`; validate numeric range.
- `ALLOW_PRIVATE_NETWORK` defaults to public-only (`0`). Opting in allows `private` and `local` outbound; `OUTBOUND_ALLOW` can override explicitly.

## Cluster mode (experimental)

- Enable with `--experimental` (entrypoint does this).
- Requires a shared bucket and the same cluster key on every node:
  - `CLUSTER_BUCKET` (or `WORKERD_CLUSTER_BUCKET`), e.g. `s3://bucket/prefix`
  - `CLUSTER_KEY` (or `WORKERD_CLUSTER_KEY` / `WORKERD_CLUSTER_KEY_FILE`), at least 32 bytes; exported as `WORKERD_CLUSTER_KEY`
  - `CLUSTER_ADDR`, default `127.0.0.1:7000`; wildcard address or port `0` requires `CLUSTER_ADVERTISE`
  - `CLUSTER_BUCKET_OPTIONS` maps credential settings to `AWS_*`/`AZURE_*` environment variables and passes only non-secret endpoint/region options into capnp
- Each object has one leader at a time; requests to other instances forward to the leader. Leader failover reuses the bucket after lease expiry.
- **Every acknowledged write waits for bucket upload.** Do not use this for latency-critical write-heavy workloads without measuring S3/R2 latency and cost.
- Shutdown: `SIGTERM` drains and hands off objects (default ~8 s); `SIGINT` exits immediately and objects wait out the lease (~20 s).
- `GET /ready` on the cluster port returns 200 when the node is ready.
- Cluster traffic is authenticated with the shared key but **not encrypted**. Run peers on a private network (VPC, WireGuard, Tailscale) or firewall the port; never expose `7000` publicly.
- **One cluster is one trust domain**: bucket write access or cluster key grants full control over every Worker/object. Protect both.
- Keep `/data` fresh/config consistent per node; state lives in the bucket in cluster mode. Back up bucket data.

## Security model

- `workerd` is **not a hardened sandbox**. It isolates Workers to bindings, but lacks Cloudflare's defense-in-depth against implementation bugs. Run untrusted code inside a VM or another secure sandbox.
- Container: distroless, non-root UID/GID `65532`, no shell/package manager. `/data` writable; root filesystem can be read-only.
- Do not publish plain HTTP/WS port 8787 to untrusted networks. Bind loopback or put TLS reverse proxy (Caddy/nginx/Traefik; nginx needs HTTP/1.1 + Upgrade headers) in front.
- Keep base images digest-pinned, pin build tools if needed, install dependencies as non-root with lifecycle scripts disabled where possible, and copy/strip the platform workerd binary deliberately.
- Build with SBOM/provenance if the builder supports it.

## Supported features and gaps

Supported: Workers, Durable Objects, Facets.
Experimental in workerd: KV, Queues, D1, R2, Workflows, Cron Triggers, Static assets, Cache API, Secrets Store, Rate limits, Dynamic Workers, Python Workers (requires experimental mode/flag depending on feature).

Not supported in workerd Wrangler mode: Workers AI, AI Search, Vectorize, Hyperdrive, Browser Rendering, Images, Stream, Media Transformations, Email Workers, Containers, Pipelines, Workers for Platforms, VPC Services, mTLS certificates.

For full control (TLS sockets, multiple services, dynamic/Python Workers), use Cap'n Proto config (`worker.capnp`/`worker.tmpl.capnp`), not only `wrangler.json`.

## Operational checklist

- [ ] [`wrangler.jsonc`](https://github.com/unsafe6230/do-kit/blob/main/wrangler.jsonc) and the capnp template ([`deploy/worker.tmpl.capnp`](https://github.com/unsafe6230/do-kit/blob/main/deploy/worker.tmpl.capnp)) agree on classes/bindings/limits/migrations.
- [ ] No secret appears in `/data/worker.capnp`; file is mode `0600`; secrets come from env.
- [ ] `ALLOW_DDL=0` unless explicitly needed; dev tokens rotated; `.dev.vars` ignored and mode 600.
- [ ] Outbound allowlist is as narrow as possible; private opt-in explicit.
- [ ] Container runs non-root, `/data` persists, healthcheck `/health` succeeds.
- [ ] TLS/reverse proxy for any non-loopback exposure; WebSocket upgrade headers configured.
- [ ] Cluster peers private-only; key/bucket credentials protected; `/ready` checked.
- [ ] Backups cover `/data` (single-node) or bucket (cluster).
- [ ] Tests run after upgrading workerd; inspect embedded SQLite/runtime changes when relevant.
