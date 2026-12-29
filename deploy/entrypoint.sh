#!/busybox/sh
set -eu

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >&2; }
die() { log "fatal: $*"; exit 1; }

APP_DIR=${APP_DIR:-/app}
DATA_DIR=${DATA_DIR:-/data}
PORT=${PORT:-8787}
BIND_ADDR=${BIND_ADDR:-*}
COMPATIBILITY_DATE=${COMPATIBILITY_DATE:-2026-01-01}
API_TOKEN=${API_TOKEN:-}
API_TOKENS=${API_TOKENS:-}
WS_TICKET_SECRET=${WS_TICKET_SECRET:-}
ALLOWED_ORIGINS=${ALLOWED_ORIGINS:-}
ALLOW_DDL=${ALLOW_DDL:-}
RATE_LIMIT_PER_MIN=${RATE_LIMIT_PER_MIN:-}
DEFAULT_STREAM_MAX_ROWS=${DEFAULT_STREAM_MAX_ROWS:-}
ALARM_WEBHOOK=${ALARM_WEBHOOK:-}
ALARM_TOKEN=${ALARM_TOKEN:-}
OUTBOUND_ALLOW=${OUTBOUND_ALLOW:-}

# Secrets are read by workerd through fromEnvironment bindings, not written to
# the rendered config. Export them explicitly even when they came from defaults.
export API_TOKEN API_TOKENS WS_TICKET_SECRET ALLOWED_ORIGINS ALLOW_DDL
export RATE_LIMIT_PER_MIN DEFAULT_STREAM_MAX_ROWS ALARM_WEBHOOK ALARM_TOKEN

CLUSTER_BUCKET=${CLUSTER_BUCKET:-${WORKERD_CLUSTER_BUCKET:-}}
CLUSTER_KEY=${CLUSTER_KEY:-${WORKERD_CLUSTER_KEY:-}}
if [ -z "$CLUSTER_KEY" ] && [ -n "${WORKERD_CLUSTER_KEY_FILE:-}" ] && [ -f "${WORKERD_CLUSTER_KEY_FILE}" ]; then
  CLUSTER_KEY=$(busybox tr -d '\r\n' <"${WORKERD_CLUSTER_KEY_FILE}")
fi
CLUSTER_ADDR=${CLUSTER_ADDR:-127.0.0.1:7000}
CLUSTER_ADVERTISE=${CLUSTER_ADVERTISE:-}
CLUSTER_BUCKET_OPTIONS=${CLUSTER_BUCKET_OPTIONS:-}

case "$PORT" in
  '' | *[!0-9]*) die "invalid PORT: $PORT" ;;
esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "invalid PORT: $PORT"
case "$BIND_ADDR" in
  '*') ;;
  \[*\])
    printf '%s' "$BIND_ADDR" | grep -Eq '^\[[0-9A-Fa-f:]+\]$' || die "invalid BIND_ADDR: $BIND_ADDR"
    ;;
  *)
    case "$BIND_ADDR" in
      '' | *[!A-Za-z0-9.:_-]*) die "invalid BIND_ADDR: $BIND_ADDR" ;;
    esac
    ;;
esac

capnp_value() {
  printf '%s' "$1" \
    | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\r/\\r/g' -e 's/\t/\\t/g' \
    | awk 'BEGIN { ORS = "" } NR > 1 { printf "\\n" } { printf "%s", $0 }'
}

validate_outbound_token() {
  tok=$1
  [ -n "$tok" ] || die "OUTBOUND_ALLOW contains an empty entry"
  case "$tok" in
    *[!A-Za-z0-9.:/_-]*) die "invalid OUTBOUND_ALLOW entry: $tok" ;;
  esac
  printf '%s\n' "$tok" | awk '
    function valid_cidr(t,   parts, n, ip, a, i) {
      n = split(t, parts, "/")
      if (n > 2 || parts[1] == "") return 0
      ip = parts[1]
      if (ip ~ /^[0-9.]+$/) {
        if (split(ip, a, ".") != 4) return 0
        for (i = 1; i <= 4; i++) {
          if (a[i] !~ /^[0-9]+$/ || length(a[i]) > 3 || a[i] + 0 > 255) return 0
        }
        if (n == 2 && (parts[2] !~ /^[0-9]+$/ || parts[2] + 0 > 32)) return 0
        return 1
      }
      if (ip ~ /^[0-9A-Fa-f:]+$/ && index(ip, ":") > 0) {
        if (n == 2 && (parts[2] !~ /^[0-9]+$/ || parts[2] + 0 > 128)) return 0
        return 1
      }
      return 0
    }
    {
      if ($0 == "public" || $0 == "private" || $0 == "local" || \
          $0 == "network" || $0 == "unix" || $0 == "unix-abstract") exit 0
      if (valid_cidr($0)) exit 0
      exit 1
    }
  ' || die "invalid OUTBOUND_ALLOW entry: $tok"
}

OUTBOUND_ALLOW_LIST=""
render_outbound_list() {
  raw=$1
  case "$raw" in
    '' | ,* | *, | *,,*) die "OUTBOUND_ALLOW contains an empty entry" ;;
  esac
  OUTBOUND_ALLOW_LIST=""
  set -f
  rest=$raw
  while :; do
    case "$rest" in
      *,*)
        tok=${rest%%,*}
        rest=${rest#*,}
        final=0
        ;;
      *)
        tok=$rest
        final=1
        ;;
    esac
    tok=$(printf '%s' "$tok" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
    validate_outbound_token "$tok"
    esc="\"$(capnp_value "$tok")\""
    if [ -n "$OUTBOUND_ALLOW_LIST" ]; then
      OUTBOUND_ALLOW_LIST="$OUTBOUND_ALLOW_LIST, $esc"
    else
      OUTBOUND_ALLOW_LIST=$esc
    fi
    [ "$final" -eq 1 ] && break
  done
  set +f
  [ -n "$OUTBOUND_ALLOW_LIST" ] || die "OUTBOUND_ALLOW must not be empty"
}

ALLOW_PRIVATE_NETWORK=${ALLOW_PRIVATE_NETWORK:-}
case "$(printf '%s' "$ALLOW_PRIVATE_NETWORK" | tr '[:upper:]' '[:lower:]')" in
  '' | 0 | false | no | off) outbound_raw="public" ;;
  1 | true | yes | on) outbound_raw="public,private,local" ;;
  *) die "invalid ALLOW_PRIVATE_NETWORK: $ALLOW_PRIVATE_NETWORK (use 1/true/yes/on or 0/false/no/off)" ;;
esac
[ -n "$OUTBOUND_ALLOW" ] && outbound_raw=$OUTBOUND_ALLOW
render_outbound_list "$outbound_raw"

RENDER_NAMES="PORT BIND_ADDR COMPATIBILITY_DATE"

CLUSTER_FIELD=""
if [ -n "$CLUSTER_BUCKET" ]; then
  [ -n "$CLUSTER_KEY" ] || die "cluster mode needs CLUSTER_KEY (or WORKERD_CLUSTER_KEY_FILE)"
  key_bytes=$(printf '%s' "$CLUSTER_KEY" | busybox wc -c | busybox tr -d ' ')
  [ "$key_bytes" -ge 32 ] || die "CLUSTER_KEY must be at least 32 bytes (e.g. openssl rand -hex 32)"
  case "$CLUSTER_ADDR" in
    0.0.0.0:* | "[::]:"* | *:0)
      [ -n "$CLUSTER_ADVERTISE" ] || \
        die "CLUSTER_ADVERTISE is required when CLUSTER_ADDR is a wildcard or port 0" ;;
  esac
  opts_list=""
  if [ -n "$CLUSTER_BUCKET_OPTIONS" ]; then
    set -f
    rest=$CLUSTER_BUCKET_OPTIONS
    while :; do
      case "$rest" in
        *,*)
          opt=${rest%%,*}
          rest=${rest#*,}
          final=0
          ;;
        *)
          opt=$rest
          final=1
          ;;
      esac
      opt=$(printf '%s' "$opt" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
      if [ -n "$opt" ]; then
        case "$opt" in
          *=*) ;;
          *) die "invalid CLUSTER_BUCKET_OPTIONS entry (expected key=value)" ;;
        esac
        key=${opt%%=*}
        val=${opt#*=}
        case "$key" in
          aws_access_key_id) export AWS_ACCESS_KEY_ID="$val" ;;
          aws_secret_access_key) export AWS_SECRET_ACCESS_KEY="$val" ;;
          aws_token) export AWS_SESSION_TOKEN="$val" ;;
          aws_credentials_file) export AWS_CREDENTIALS_FILE="$val" ;;
          azure_storage_key) export AZURE_STORAGE_KEY="$val" ;;
          azure_storage_account) export AZURE_STORAGE_ACCOUNT="$val" ;;
          azure_endpoint) export AZURE_STORAGE_SERVICE_ENDPOINT="$val" ;;
          aws_endpoint | aws_region | aws_virtual_hosted_style_request)
            esc="\"$(capnp_value "$opt")\""
            if [ -n "$opts_list" ]; then opts_list="$opts_list, $esc"; else opts_list=$esc; fi
            ;;
          *) die "unsupported CLUSTER_BUCKET_OPTIONS key: $key" ;;
        esac
      fi
      [ "$final" -eq 1 ] && break
    done
    set +f
  fi
  advertise=""
  [ -n "$CLUSTER_ADVERTISE" ] && advertise=", advertise = \"$(capnp_value "$CLUSTER_ADVERTISE")\""
  CLUSTER_FIELD="cluster = (bucket = \"$(capnp_value "$CLUSTER_BUCKET")\"$( [ -n "$opts_list" ] && printf ', bucketOptions = [%s]' "$opts_list" ), address = \"$(capnp_value "$CLUSTER_ADDR")\"${advertise}),"
  # Workerd reads the key from the environment; never write it to /data.
  export WORKERD_CLUSTER_KEY="$CLUSTER_KEY"
  unset WORKERD_CLUSTER_KEY_FILE 2>/dev/null || true
fi

render_capnp() {
  for name in $RENDER_NAMES; do
    eval "value=\$$name"
    export "V_$name=$(capnp_value "$value")"
  done
  export V_OUTBOUND_ALLOW="$OUTBOUND_ALLOW_LIST"
  export V_CLUSTER_FIELD="$CLUSTER_FIELD"
  awk '
    {
      line = $0
      out = ""
      while ((i = index(line, "${")) > 0) {
        rest = substr(line, i + 2)
        j = index(rest, "}")
        if (j == 0) break
        name = substr(rest, 1, j - 1)
        key = "V_" name
        if (key in ENVIRON) out = out substr(line, 1, i - 1) ENVIRON[key]
        else out = out substr(line, 1, i - 1) "${" name "}"
        line = substr(rest, j + 1)
      }
      print out line
    }
  ' "$1" >"$2"
}

umask 077
mkdir -p "$DATA_DIR/.wrangler/state/workerd"
cd "$DATA_DIR"

CONFIG="$DATA_DIR/worker.capnp"
TMP_CONFIG="$CONFIG.tmp"
render_capnp "$APP_DIR/worker.tmpl.capnp" "$TMP_CONFIG"
chmod 600 "$TMP_CONFIG"
mv -f "$TMP_CONFIG" "$CONFIG"
if [ -n "$CLUSTER_FIELD" ]; then
  log "starting workerd on $BIND_ADDR:$PORT (data: $DATA_DIR, cluster: $CLUSTER_BUCKET @ $CLUSTER_ADDR, outbound: $OUTBOUND_ALLOW_LIST)"
else
  log "starting workerd on $BIND_ADDR:$PORT (data: $DATA_DIR, single-node, outbound: $OUTBOUND_ALLOW_LIST)"
fi

workerd serve "$CONFIG" --experimental &
PID=$!

shutdown() {
  log "stopping"
  kill -TERM "$PID" 2>/dev/null || true
  wait "$PID" 2>/dev/null || true
  exit 0
}
trap shutdown TERM INT

i=0
while [ "$i" -lt 120 ]; do
  kill -0 "$PID" 2>/dev/null || die "workerd exited during startup"
  if busybox wget -q -T 3 -O /dev/null "http://127.0.0.1:$PORT/health" 2>/dev/null; then
    log "ready on :$PORT"
    wait "$PID"
    exit 0
  fi
  i=$((i + 1))
  sleep 1
done
die "workerd did not answer /health on :$PORT within 120s"
