# deploy

oci image on workerd. no cloudflare account.

```sh
podman build -f deploy/Containerfile -t do-kit:0.0.1 .

# generate your own random secrets; keep ALLOW_DDL=0 unless you need DDL
export API_TOKEN="$(openssl rand -hex 32)"
export WS_TICKET_SECRET="$(openssl rand -hex 32)"

docker run --rm -p 127.0.0.1:8787:8787 -v do-kit-data:/data \
  -e API_TOKEN -e WS_TICKET_SECRET do-kit:0.0.1
```

`/data` holds everything (state and a rendered config with no secrets in it).
`API_TOKEN`, `API_TOKENS`, `WS_TICKET_SECRET`, `ALLOWED_ORIGINS`, `ALLOW_DDL`,
`RATE_LIMIT_PER_MIN`, `DEFAULT_STREAM_MAX_ROWS`, `ALARM_WEBHOOK`, `ALARM_TOKEN`
are passed to workerd via `fromEnvironment` bindings, so they never get written
to `/data/worker.capnp` (still mode 0600). Back up `/data` accordingly; the
cluster key is only passed through the process environment.

`PORT` (default `8787`), `BIND_ADDR` (default `*`; needed for container port
forwarding), `ALLOW_PRIVATE_NETWORK` (default `0`/public only; set
`1`/`true`/`yes`/`on` to opt in to `private`+`local`, `0`/`false`/`no`/`off`
to stay public-only), and `OUTBOUND_ALLOW` (comma-separated allowlist of
`public`/`private`/`local`/`network`/`unix`/`unix-abstract` or CIDRs; validated
and overrides the default).

## TLS / exposure

The container speaks plain HTTP/WebSocket and does not terminate TLS. Keep the
published port on loopback (`-p 127.0.0.1:8787:8787`) and put a TLS reverse
proxy in front of it if it needs to be reachable from another host:

```sh
# Caddy
gateway.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

nginx needs `proxy_http_version 1.1`, `Upgrade`/`Connection` headers for
WebSockets, and `proxy_pass http://127.0.0.1:8787;`; Traefik works the same way
with a `websecure` router and TLS. Never publish `8787` directly to an
untrusted network. The healthcheck still probes `127.0.0.1:$PORT/health`.

## local dev

```sh
cp .dev.vars.example .dev.vars
chmod 600 .dev.vars
# replace the placeholders with random values, e.g. openssl rand -hex 32
```

Keep `ALLOW_DDL=0` in `.dev.vars` unless a specific test needs DDL, and never
reuse dev tokens in staging/prod. `.dev.vars` is ignored by git and the image.

## cluster (experimental)

`CLUSTER_BUCKET=s3://bucket/prefix`, `CLUSTER_KEY` (32+ bytes, or
`WORKERD_CLUSTER_KEY_FILE`), `CLUSTER_ADDR` (default `127.0.0.1:7000`),
`CLUSTER_ADVERTISE`, `CLUSTER_BUCKET_OPTIONS`. Same config/bucket/key on every
node, fresh `/data`. The image only exposes `8787`; port `7000` is not exposed
by default. A wildcard `CLUSTER_ADDR` (e.g. `0.0.0.0:7000`) requires an
explicit `CLUSTER_ADVERTISE`. Workerd cluster traffic is authenticated with the
shared key but **not encrypted**, so only run it on a private network (VPC,
WireGuard, Tailscale) or firewall the port. `GET /ready` answers on the peer
port.

`CLUSTER_BUCKET_OPTIONS` accepts `aws_endpoint`, `aws_region`,
`aws_virtual_hosted_style_request`, and maps credential settings to workerd's
environment variables (`aws_access_key_id` -> `AWS_ACCESS_KEY_ID`,
`aws_secret_access_key` -> `AWS_SECRET_ACCESS_KEY`, `aws_token` ->
`AWS_SESSION_TOKEN`, `aws_credentials_file` -> `AWS_CREDENTIALS_FILE`,
`azure_storage_account` -> `AZURE_STORAGE_ACCOUNT`, `azure_endpoint` ->
`AZURE_STORAGE_SERVICE_ENDPOINT`, `azure_storage_key` -> `AZURE_STORAGE_KEY`)
so credentials are not rendered into `worker.capnp`. The corresponding
`AWS_*`/`AZURE_*` environment variables can also be set directly. `CLUSTER_KEY`
is passed as `WORKERD_CLUSTER_KEY`, never written to the config.

## build notes

Base images are digest-pinned; `binutils` is pinned to Debian trixie `2.44-3`.
If a base digest is updated, verify the available version
(`apt-cache policy binutils`) and update the pin. The build stage installs
dependencies as the non-root `bun` user with `bun install --frozen-lockfile
--ignore-scripts`, then copies and strips the workerd binary from the
integrity-checked platform package as root. Build with BuildKit SBOM/provenance
if your builder supports it (`docker buildx build --sbom=true
--provenance=true ...`).
