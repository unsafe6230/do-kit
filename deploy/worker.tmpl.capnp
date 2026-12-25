using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  ${CLUSTER_FIELD}
  services = [
    (name = "outbound", network = (allow = [${OUTBOUND_ALLOW}],
                                   tlsOptions = (trustBrowserCas = true))),
    (name = "state", disk = (path = ".wrangler/state/workerd", writable = true)),

    (name = "do-kit", worker = (
      modules = [(name = "index.js", esModule = embed "../app/index.js")],
      compatibilityDate = "${COMPATIBILITY_DATE}",
      globalOutbound = "outbound",

      durableObjectNamespaces = [
        (className = "GenericDO", uniqueKey = "do-kit-GenericDO", enableSql = true),
        (className = "SqlDO", uniqueKey = "do-kit-SqlDO", enableSql = true),
      ],
      durableObjectStorage = (localDisk = "state"),

      bindings = [
        (name = "GENERIC", durableObjectNamespace = (className = "GenericDO")),
        (name = "SQL", durableObjectNamespace = (className = "SqlDO")),
        (name = "API_TOKEN", fromEnvironment = "API_TOKEN"),
        (name = "API_TOKENS", fromEnvironment = "API_TOKENS"),
        (name = "WS_TICKET_SECRET", fromEnvironment = "WS_TICKET_SECRET"),
        (name = "ALLOWED_ORIGINS", fromEnvironment = "ALLOWED_ORIGINS"),
        (name = "ALLOW_DDL", fromEnvironment = "ALLOW_DDL"),
        (name = "RATE_LIMIT_PER_MIN", fromEnvironment = "RATE_LIMIT_PER_MIN"),
        (name = "DEFAULT_STREAM_MAX_ROWS", fromEnvironment = "DEFAULT_STREAM_MAX_ROWS"),
        (name = "ALARM_WEBHOOK", fromEnvironment = "ALARM_WEBHOOK"),
        (name = "ALARM_TOKEN", fromEnvironment = "ALARM_TOKEN"),
      ],
    )),
  ],

  sockets = [
    (name = "http", address = "${BIND_ADDR}:${PORT}", http = (), service = "do-kit"),
  ],
);
