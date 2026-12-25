import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  LIMITS, IDEM_TTL_MS, bad, statusFor, errorPayload, normalizeError,
  utf8Bytes, jsonSize, fromWire, toWire, estimateWireBytes, canonicalJson,
  sha256Hex,
} from "./common";

export interface GenericDOEnv {
  ALARM_WEBHOOK?: string;
  ALARM_TOKEN?: string;
  ALLOW_DDL?: string;
  RATE_LIMIT_PER_MIN?: string;
  DEFAULT_STREAM_MAX_ROWS?: string;
  SQL?: DurableObjectNamespace;
}

type Body = Record<string, any>;

interface ConnAttachment {
  id: string;
  role: "editor" | "viewer";
  state: any;
  subs: string[];
}

const MUTATING_OPS = new Set(["exec", "tx"]);
const READ_OPS = new Set(["query", "kv.get", "kv.list", "alarm.get"]);
const BROADCAST_OPS = new Set([
  "exec", "tx", "kv.put", "kv.delete", "alarm.set", "alarm.delete",
]);
const NATIVE_WS_OPS = new Set([
  "sub", "unsub", "pub", "stream.read", "stream.snapshot", "stream.config", "state.set",
]);

const KEY_RE = /^[A-Za-z0-9_.:/-]{1,200}$/;
const KV_KEY_RE = /^[A-Za-z0-9_.:/@-]{1,512}$/;

function assertChannel(channel: unknown): string {
  if (typeof channel !== "string" || !KEY_RE.test(channel)) {
    throw bad("invalid", "channel must match [A-Za-z0-9_.:/-]{1,200}");
  }
  return channel;
}

function assertKvKey(key: unknown): string {
  if (typeof key !== "string" || !KV_KEY_RE.test(key)) {
    throw bad("invalid", "invalid kv key");
  }
  return key;
}

export class GenericDO {
  private state: DurableObjectState;
  private env: GenericDOEnv;
  private sql: SqlStorage;
  private key: string | null;
  private inflight = new Map<string, Promise<{ status: number; payload: any; replayed?: boolean }>>();

  constructor(state: DurableObjectState, env: GenericDOEnv) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.key = (state.id as { name?: string } | undefined)?.name ?? null;

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _idem (
        op_id TEXT PRIMARY KEY,
        op_hash TEXT NOT NULL DEFAULT '',
        response TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    try {
      this.sql.exec(`ALTER TABLE _idem ADD COLUMN op_hash TEXT NOT NULL DEFAULT ''`);
    } catch {
    }
    this.sql.exec(`DELETE FROM _idem WHERE op_hash = ''`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS _idem_created_at ON _idem (created_at)`);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _meta (
        k TEXT PRIMARY KEY,
        v INTEGER NOT NULL
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _stream (
        channel TEXT NOT NULL,
        seq INTEGER NOT NULL,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (channel, seq)
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _stream_snap (
        channel TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        up_to INTEGER NOT NULL
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _stream_cfg (
        channel TEXT PRIMARY KEY,
        max_rows INTEGER NOT NULL
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _nonce (
        nonce TEXT PRIMARY KEY,
        exp INTEGER NOT NULL
      )
    `);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS _nonce_exp ON _nonce (exp)`);
  }

  private revSync(): number {
    const row = this.sql
      .exec(`SELECT v FROM _meta WHERE k = 'rev'`)
      .toArray()[0] as { v?: number } | undefined;
    return row?.v ?? 0;
  }

  private bumpRevSync(): number {
    this.sql.exec(`
      INSERT INTO _meta (k, v) VALUES ('rev', 1)
      ON CONFLICT(k) DO UPDATE SET v = v + 1
    `);
    return this.revSync();
  }

  private defaultStreamMaxRows(): number {
    const n = Number(this.env.DEFAULT_STREAM_MAX_ROWS ?? 50);
    if (!Number.isFinite(n) || n < 1) return 50;
    return Math.min(Math.floor(n), LIMITS.streamMaxRowsHard);
  }

  private checkRate(): void {
    const raw = Number(this.env.RATE_LIMIT_PER_MIN ?? 600);
    const limit = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 600;
    const bucket = Math.floor(Date.now() / 60000);
    const k = `rl:${bucket}`;
    let count = 0;
    this.state.storage.transactionSync(() => {
      this.sql.exec(`DELETE FROM _meta WHERE k LIKE 'rl:%' AND k != ?`, k);
      this.sql.exec(
        `INSERT INTO _meta (k, v) VALUES (?, 1)
         ON CONFLICT(k) DO UPDATE SET v = v + 1`,
        k
      );
      const row = this.sql
        .exec(`SELECT v FROM _meta WHERE k = ?`, k)
        .toArray()[0] as any;
      count = Number(row?.v ?? 0);
    });
    if (count > limit) {
      throw bad("rate_limited", `rate limit exceeded (${limit}/min)`, true);
    }
  }

  private sqlStub(): DurableObjectStub {
    const ns = this.env.SQL;
    if (!ns) throw bad("internal", "internal error");
    return ns.get(ns.idFromName(this.key ?? "default"));
  }

  private async callSql(body: Record<string, any>): Promise<{ status: number; payload: any }> {
    const res = await this.sqlStub().fetch("https://sql.internal/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    let payload: any;
    try {
      payload = await res.json();
    } catch {
      payload = errorPayload(bad("internal", "internal error"));
    }
    return { status: res.status, payload };
  }

  private async executeMutation(
    op: string,
    body: Body,
    opId: string,
    opHash: string
  ): Promise<{ status: number; payload: any; replayed?: boolean }> {
    const req = op === "exec"
      ? { action: "exec", sql: body.sql, bind: body.bind }
      : { action: "tx", stmts: body.stmts };
    const r = await this.callSql(req);
    if (r.status !== 200 || (r.payload && r.payload.error)) {
      const e = r.payload?.error;
      if (e && typeof e.code === "string") {
        throw bad(e.code, typeof e.message === "string" ? e.message : "", !!e.retryable);
      }
      throw bad("internal", "internal error");
    }
    const out = this.state.storage.transactionSync(() => {
      const rev = this.bumpRevSync();
      const payload = { ...r.payload, rev };
      const response = JSON.stringify(payload);
      const now = Date.now();
      this.sql.exec(
        `INSERT INTO _idem (op_id, op_hash, response, created_at) VALUES (?, ?, ?, ?)`,
        opId,
        opHash,
        response,
        now
      );
      this.sql.exec(`DELETE FROM _idem WHERE created_at < ?`, now - IDEM_TTL_MS);
      this.sql.exec(
        `DELETE FROM _idem WHERE op_id IN (
           SELECT op_id FROM _idem ORDER BY created_at DESC, op_id ASC LIMIT -1 OFFSET ?
         )`,
        LIMITS.idemEntries
      );
      return payload;
    });
    return { status: 200, payload: out };
  }

  private async run(op: string, body: Body): Promise<Record<string, any>> {
    switch (op) {
      case "query":
      case "exec":
      case "tx":
        throw bad("invalid", `${op} must go through handle()`);

      case "kv.get": {
        const key = assertKvKey(body.key);
        const value = await this.state.storage.get(key);
        return { found: value !== undefined, value: toWire(value ?? null) };
      }
      case "kv.put": {
        const key = assertKvKey(body.key);
        if (!Object.prototype.hasOwnProperty.call(body, "value")) {
          throw bad("invalid", "value is required");
        }
        if (jsonSize(body.value) > LIMITS.kvValue) {
          throw bad("payload_too_large", "kv value too large");
        }
        await this.state.storage.put(key, fromWire(body.value));
        const rev = this.state.storage.transactionSync(() => this.bumpRevSync());
        return { ok: true, rev };
      }
      case "kv.delete": {
        const key = assertKvKey(body.key);
        await this.state.storage.delete(key);
        const rev = this.state.storage.transactionSync(() => this.bumpRevSync());
        return { ok: true, rev };
      }
      case "kv.list": {
        const opts: Record<string, any> = {};
        for (const f of ["prefix", "start", "end"] as const) {
          if (body[f] != null) {
            if (typeof body[f] !== "string" || utf8Bytes(body[f]) > LIMITS.kvKey) {
              throw bad("invalid", `invalid ${f}`);
            }
            opts[f] = body[f];
          }
        }
        let limit = 1000;
        if (body.limit != null) {
          if (!Number.isInteger(body.limit) || body.limit < 1) {
            throw bad("invalid", "limit must be a positive integer");
          }
          limit = Math.min(body.limit, 1000);
        }
        opts.limit = limit;
        if (typeof body.reverse === "boolean") opts.reverse = body.reverse;
        const map = await this.state.storage.list(opts);
        const entries: Array<{ key: string; value: any }> = [];
        let remaining = LIMITS.kvListResponse;
        for (const [key, value] of map) {
          if (estimateWireBytes(value) > remaining) {
            throw bad("payload_too_large", "kv list too large");
          }
          const entry = { key, value: toWire(value) };
          const size = utf8Bytes(JSON.stringify(entry)) + 1;
          if (size > remaining) {
            throw bad("payload_too_large", "kv list too large");
          }
          remaining -= size;
          entries.push(entry);
        }
        return { entries };
      }

      case "alarm.set": {
        if (typeof body.at !== "number" || !Number.isFinite(body.at)) {
          throw bad("invalid", "at must be epoch milliseconds");
        }
        await this.state.storage.setAlarm(body.at);
        const rev = this.state.storage.transactionSync(() => this.bumpRevSync());
        return { ok: true, rev };
      }
      case "alarm.delete": {
        await this.state.storage.deleteAlarm();
        const rev = this.state.storage.transactionSync(() => this.bumpRevSync());
        return { ok: true, rev };
      }
      case "alarm.get": {
        const at = await this.state.storage.getAlarm();
        return { at: at ?? null, rev: this.revSync() };
      }

      default:
        throw bad("invalid", `unknown op: ${op}`);
    }
  }

  async handle(body: Body): Promise<{ status: number; payload: any; replayed?: boolean }> {
    if (!body || typeof body.op !== "string") {
      return { status: 400, payload: errorPayload(bad("invalid", "missing op")) };
    }
    const op: string = body.op;

    try {
      this.checkRate();

      if (op === "query") {
        const r = await this.callSql({
          action: "query",
          sql: body.sql,
          bind: body.bind,
          limit: body.limit,
        });
        return r;
      }

      if (MUTATING_OPS.has(op)) {
        if (typeof body.opId !== "string" || body.opId.length === 0) {
          throw bad("invalid", "opId is required for exec and tx");
        }
        const opId: string = body.opId;
        const normBind = (b: unknown) => (Array.isArray(b) ? b : []);
        const spec = op === "exec"
          ? { op, sql: body.sql ?? null, bind: normBind(body.bind), stmts: null }
          : {
              op,
              sql: null,
              bind: [],
              stmts: Array.isArray(body.stmts)
                ? body.stmts.map((st: any) => ({
                    sql: st?.sql ?? null,
                    bind: normBind(st?.bind),
                  }))
                : body.stmts ?? null,
            };
        const opHash = await sha256Hex(canonicalJson(spec));

        while (true) {
          const cutoff = Date.now() - IDEM_TTL_MS;
          const cached = this.sql
            .exec(
              `SELECT op_hash, response FROM _idem WHERE op_id = ? AND created_at >= ?`,
              opId,
              cutoff
            )
            .toArray()[0] as { op_hash?: string; response?: string } | undefined;
          if (cached?.response) {
            if (cached.op_hash !== opHash) {
              throw bad("conflict", "opId was used with a different request");
            }
            return { status: 200, payload: JSON.parse(cached.response), replayed: true };
          }
          this.sql.exec(`DELETE FROM _idem WHERE op_id = ?`, opId);

          const pending = this.inflight.get(opId);
          if (pending) {
            await pending.catch(() => {});
            continue;
          }
          const promise = this.executeMutation(op, body, opId, opHash);
          this.inflight.set(opId, promise);
          try {
            return await promise;
          } finally {
            this.inflight.delete(opId);
          }
        }
      }

      const payload = await this.run(op, body);
      return { status: 200, payload };
    } catch (err) {
      const normalized = normalizeError(err);
      return { status: statusFor(normalized.code), payload: { error: normalized } };
    }
  }

  private send(ws: WebSocket, obj: unknown): void {
    try { ws.send(JSON.stringify(obj)); } catch {  }
  }

  private sendRes(
    ws: WebSocket,
    reqId: any,
    ok: boolean,
    payload: any
  ): void {
    if (ok) {
      this.send(ws, { type: "res", reqId: reqId ?? null, ok: true, data: payload });
    } else {
      this.send(ws, { type: "res", reqId: reqId ?? null, ok: false, error: payload });
    }
  }

  private broadcastSubscribers(channel: string, event: object, exclude?: WebSocket): void {
    const raw = JSON.stringify(event);
    for (const sock of this.state.getWebSockets()) {
      if (exclude && sock === exclude) continue;
      const att = (sock.deserializeAttachment() as ConnAttachment | null) || null;
      if (att?.subs?.includes(channel)) {
        try { sock.send(raw); } catch {  }
      }
    }
  }

  private broadcastAll(event: object, exclude?: WebSocket): void {
    const raw = JSON.stringify(event);
    for (const sock of this.state.getWebSockets()) {
      if (exclude && sock === exclude) continue;
      try { sock.send(raw); } catch {  }
    }
  }

  private broadcastChange(
    full: Record<string, any>,
    meta: Record<string, any>,
    exclude?: WebSocket
  ): void {
    const fullRaw = JSON.stringify(full);
    const metaRaw = JSON.stringify(meta);
    for (const sock of this.state.getWebSockets()) {
      if (exclude && sock === exclude) continue;
      const att = (sock.deserializeAttachment() as ConnAttachment | null) || null;
      try {
        sock.send(att?.role === "viewer" ? metaRaw : fullRaw);
      } catch {  }
    }
  }

  private emitChange(op: string, rev: number, body: Body, exclude?: WebSocket): void {
    const full = {
      type: "change",
      key: this.key,
      rev,
      op,
      body: { ...body, reqId: undefined },
    };
    const meta = { type: "change", key: this.key, rev, op };
    this.broadcastChange(full, meta, exclude);
  }

  private readChannel(channel: string, since: number | null, limit: number) {
    const snapRow = this.sql
      .exec(`SELECT data, up_to FROM _stream_snap WHERE channel = ?`, channel)
      .toArray()[0] as any;
    const snapUpTo = snapRow ? Number(snapRow.up_to ?? 0) : 0;
    const fromSeq = since != null ? since : snapUpTo;
    const rows = this.sql
      .exec(
        `SELECT seq, data FROM _stream WHERE channel = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
        channel,
        fromSeq,
        limit
      )
      .toArray() as any[];
    const entries = rows.map((r) => ({
      seq: Number(r.seq),
      data: JSON.parse(String(r.data)),
    }));
    const maxRow = this.sql
      .exec(`SELECT COALESCE(MAX(seq), 0) AS m FROM _stream WHERE channel = ?`, channel)
      .toArray()[0] as any;
    const lastSeq = Math.max(snapUpTo, Number(maxRow?.m ?? 0));
    return {
      channel,
      snapshot: since == null && snapRow ? JSON.parse(String(snapRow.data)) : null,
      entries,
      lastSeq,
    };
  }

  private readAttachment(ws: WebSocket): ConnAttachment {
    const att = ws.deserializeAttachment() as ConnAttachment | null;
    if (att && typeof att.id === "string") return att;
    return { id: crypto.randomUUID(), role: "editor", state: null, subs: [] };
  }

  async fetch(req: Request): Promise<Response> {
    if (req.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      if (this.state.getWebSockets().length >= LIMITS.connections) {
        return Response.json(
          errorPayload(bad("retryable", "too many websocket connections", true)),
          { status: 503 }
        );
      }

      const nonce = req.headers.get("x-do-nonce") ?? "";
      const exp = Number(req.headers.get("x-do-exp") ?? 0);
      if (!nonce) {
        return Response.json(
          errorPayload(bad("unauthorized", "missing ticket nonce")),
          { status: 401 }
        );
      }
      this.sql.exec(`DELETE FROM _nonce WHERE exp < ?`, Date.now());
      const used = this.sql
        .exec(`SELECT nonce FROM _nonce WHERE nonce = ?`, nonce)
        .toArray()[0];
      if (used) {
        return Response.json(
          errorPayload(bad("unauthorized", "ticket already used")),
          { status: 401 }
        );
      }
      this.sql.exec(
        `INSERT INTO _nonce (nonce, exp) VALUES (?, ?)`,
        nonce,
        exp > Date.now() ? exp : Date.now() + 60_000
      );

      const role: "editor" | "viewer" =
        req.headers.get("x-do-role") === "viewer" ? "viewer" : "editor";

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.state.acceptWebSocket(server);
      const att: ConnAttachment = {
        id: crypto.randomUUID(),
        role,
        state: null,
        subs: [],
      };
      server.serializeAttachment(att);

      this.send(server, { type: "hello", key: this.key, rev: this.revSync() });

      const peers: any[] = [];
      for (const other of this.state.getWebSockets()) {
        if (other === server) continue;
        const oa = other.deserializeAttachment() as ConnAttachment | null;
        if (oa?.id) peers.push({ id: oa.id, state: oa.state ?? null });
      }
      this.send(server, { type: "peers", peers });

      return new Response(null, { status: 101, webSocket: client });
    }

    let body: Body;
    try {
      body = await req.json() as Body;
    } catch {
      return Response.json(errorPayload(bad("invalid", "body must be JSON")), { status: 400 });
    }

    const { status, payload, replayed } = await this.handle(body);
    if (
      status === 200 &&
      !(payload && payload.error) &&
      !replayed &&
      typeof body.op === "string" &&
      BROADCAST_OPS.has(body.op)
    ) {
      const rev = payload.rev ?? this.revSync();
      this.emitChange(body.op, rev, body);
    }
    return Response.json(payload, { status });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = this.readAttachment(ws);

    const rawText = typeof message === "string" ? message : new TextDecoder().decode(message);
    const rawBytes = typeof message === "string" ? utf8Bytes(message) : message.byteLength;
    if (rawBytes > LIMITS.messageHard) {
      this.sendRes(ws, null, false, {
        code: "payload_too_large",
        message: "message too large",
        retryable: false,
      });
      return;
    }

    let body: Body;
    try {
      body = JSON.parse(rawText) as Body;
    } catch {
      this.sendRes(ws, null, false, rawBytes > LIMITS.message
        ? { code: "payload_too_large", message: "message too large", retryable: false }
        : { code: "invalid", message: "message must be JSON", retryable: false });
      return;
    }
    if (!body || typeof body !== "object") {
      this.sendRes(ws, null, false, {
        code: "invalid", message: "message must be an object", retryable: false,
      });
      return;
    }

    const reqId = body.reqId ?? null;
    const op = typeof body.op === "string" ? body.op : "";
    if (!op) {
      this.sendRes(ws, reqId, false, {
        code: "invalid", message: "missing op", retryable: false,
      });
      return;
    }
    if (rawBytes > LIMITS.message && op !== "stream.snapshot") {
      this.sendRes(ws, reqId, false, {
        code: "payload_too_large", message: "message too large", retryable: false,
      });
      return;
    }

    if (NATIVE_WS_OPS.has(op)) {
      try {
        this.checkRate();
        if (att.role === "viewer") {
          if (op === "pub" || op === "stream.snapshot" || op === "stream.config") {
            throw bad("forbidden", "viewer role is read-only");
          }
        }

        if (op === "sub") {
          const channel = assertChannel(body.channel);
          if (!att.subs.includes(channel)) {
            if (att.subs.length >= LIMITS.subs) {
              throw bad("invalid", `too many subscriptions (max ${LIMITS.subs})`);
            }
            att.subs.push(channel);
            ws.serializeAttachment(att);
          }
          const log = this.readChannel(channel, null, LIMITS.queryRows);
          this.sendRes(ws, reqId, true, { channel, subscribed: true });
          this.send(ws, { type: "log", ...log });
          return;
        }

        if (op === "unsub") {
          const channel = assertChannel(body.channel);
          att.subs = att.subs.filter((c) => c !== channel);
          ws.serializeAttachment(att);
          this.sendRes(ws, reqId, true, { channel, subscribed: false });
          return;
        }

        if (op === "pub") {
          const channel = assertChannel(body.channel);
          if (!("data" in body)) throw bad("invalid", "missing data");
          if (jsonSize(body.data) > LIMITS.streamData) {
            throw bad("payload_too_large", "stream data too large");
          }
          const persist = body.persist === true;
          if (!persist) {
            this.broadcastSubscribers(channel, {
              type: "event", channel, data: body.data,
            });
            this.sendRes(ws, reqId, true, { channel, seq: null, persisted: false });
            return;
          }
          const now = Date.now();
          const out = this.state.storage.transactionSync(() => {
            const row = this.sql
              .exec(`SELECT COALESCE(MAX(seq), 0) AS m FROM _stream WHERE channel = ?`, channel)
              .toArray()[0] as any;
            const snapRow = this.sql
              .exec(`SELECT up_to FROM _stream_snap WHERE channel = ?`, channel)
              .toArray()[0] as any;
            const seq = Math.max(Number(row?.m ?? 0), Number(snapRow?.up_to ?? 0)) + 1;
            this.sql.exec(
              `INSERT INTO _stream (channel, seq, data, created_at) VALUES (?, ?, ?, ?)`,
              channel, seq, JSON.stringify(body.data), now
            );
            const cfg = this.sql
              .exec(`SELECT max_rows FROM _stream_cfg WHERE channel = ?`, channel)
              .toArray()[0] as any;
            const maxRows = cfg ? Number(cfg.max_rows) : this.defaultStreamMaxRows();
            const cnt = this.sql
              .exec(`SELECT COUNT(*) AS n FROM _stream WHERE channel = ?`, channel)
              .toArray()[0] as any;
            const rev = this.bumpRevSync();
            return { seq, rev, count: Number(cnt?.n ?? 0), maxRows };
          });
          this.broadcastSubscribers(channel, {
            type: "event", channel, seq: out.seq, data: body.data,
          });
          this.sendRes(ws, reqId, true, {
            channel, seq: out.seq, persisted: true, rev: out.rev,
          });
          if (out.count >= out.maxRows) {
            this.send(ws, { type: "stream.compact-request", channel });
          }
          return;
        }

        if (op === "stream.read") {
          const channel = assertChannel(body.channel);
          let since: number | null = null;
          if (body.since != null) {
            if (!Number.isInteger(body.since) || body.since < 0) {
              throw bad("invalid", "since must be a non-negative integer");
            }
            since = body.since;
          }
          let limit = LIMITS.queryRows;
          if (body.limit != null) {
            if (!Number.isInteger(body.limit) || body.limit < 1) {
              throw bad("invalid", "limit must be a positive integer");
            }
            limit = Math.min(body.limit, LIMITS.queryRows);
          }
          this.sendRes(ws, reqId, true, this.readChannel(channel, since, limit));
          return;
        }

        if (op === "stream.snapshot") {
          const channel = assertChannel(body.channel);
          if (!("data" in body)) throw bad("invalid", "missing data");
          if (jsonSize(body.data) > LIMITS.snapshot) {
            throw bad("payload_too_large", "snapshot too large");
          }
          if (!Number.isInteger(body.upTo) || body.upTo < 0) {
            throw bad("invalid", "upTo must be a non-negative integer");
          }
          const requested = body.upTo as number;
          const out = this.state.storage.transactionSync(() => {
            const snap = this.sql
              .exec(`SELECT up_to FROM _stream_snap WHERE channel = ?`, channel)
              .toArray()[0] as any;
            const existingUpTo = snap ? Number(snap.up_to ?? 0) : -1;
            if (existingUpTo >= 0 && requested < existingUpTo) {
              throw bad("conflict", "snapshot upTo is older than stored snapshot");
            }
            const maxRow = this.sql
              .exec(`SELECT COALESCE(MAX(seq), 0) AS m FROM _stream WHERE channel = ?`, channel)
              .toArray()[0] as any;
            const base = Math.max(Number(maxRow?.m ?? 0), existingUpTo < 0 ? 0 : existingUpTo);
            const effective = Math.min(requested, base);
            this.sql.exec(
              `INSERT INTO _stream_snap (channel, data, up_to) VALUES (?, ?, ?)
               ON CONFLICT(channel) DO UPDATE SET data = excluded.data, up_to = excluded.up_to`,
              channel, JSON.stringify(body.data), effective
            );
            this.sql.exec(
              `DELETE FROM _stream WHERE channel = ? AND seq <= ?`, channel, effective
            );
            const rev = this.bumpRevSync();
            return { channel, upTo: effective, rev };
          });
          this.broadcastSubscribers(channel, {
            type: "stream.compacted", channel, upTo: out.upTo,
          });
          this.sendRes(ws, reqId, true, out);
          return;
        }

        if (op === "stream.config") {
          const channel = assertChannel(body.channel);
          if (
            !Number.isInteger(body.maxRows) ||
            body.maxRows < 1 ||
            body.maxRows > LIMITS.streamMaxRowsHard
          ) {
            throw bad("invalid", `maxRows must be 1..${LIMITS.streamMaxRowsHard}`);
          }
          const maxRows = body.maxRows as number;
          const rev = this.state.storage.transactionSync(() => {
            this.sql.exec(
              `INSERT INTO _stream_cfg (channel, max_rows) VALUES (?, ?)
               ON CONFLICT(channel) DO UPDATE SET max_rows = excluded.max_rows`,
              channel, maxRows
            );
            return this.bumpRevSync();
          });
          this.sendRes(ws, reqId, true, { channel, maxRows, rev });
          return;
        }

        if (op === "state.set") {
          if (!("data" in body)) throw bad("invalid", "missing data");
          if (jsonSize(body.data) > LIMITS.state) {
            throw bad("payload_too_large", "state too large");
          }
          att.state = body.data;
          ws.serializeAttachment(att);
          this.broadcastAll(
            { type: "state", id: att.id, data: att.state },
            ws
          );
          this.sendRes(ws, reqId, true, { id: att.id });
          return;
        }

        throw bad("invalid", `unknown op: ${op}`);
      } catch (err) {
        this.sendRes(ws, reqId, false, normalizeError(err));
        return;
      }
    }

    try {
      if (att.role === "viewer") {
        const okForViewer = READ_OPS.has(op);
        if (!okForViewer) {
          throw bad("forbidden", "viewer role is read-only");
        }
      }
      const { payload, replayed } = await this.handle(body);
      const isError = payload && payload.error;
      this.sendRes(ws, reqId, !isError, isError ? payload.error : payload);

      if (!isError && !replayed && BROADCAST_OPS.has(op)) {
        const rev = payload.rev ?? this.revSync();
        this.emitChange(op, rev, body, ws);
      }
    } catch (err) {
      this.sendRes(ws, reqId, false, normalizeError(err));
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    const att = ws.deserializeAttachment() as ConnAttachment | null;
    if (att?.id) {
      this.broadcastAll({ type: "state-leave", id: att.id }, ws);
    }
    try { ws.close(code, reason); } catch {  }
  }

  webSocketError(ws: WebSocket): void {
    try { ws.close(1011, "error"); } catch {  }
  }

  async alarm(): Promise<void> {
    const at = Date.now();
    await this.state.storage.put("_alarm_fired_at", at);

    const webhook = this.env.ALARM_WEBHOOK;
    if (webhook) {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-do-key": this.key ?? "",
      };
      if (this.env.ALARM_TOKEN) {
        headers["x-do-token"] = this.env.ALARM_TOKEN;
      }
      await fetch(webhook, {
        method: "POST",
        headers,
        body: JSON.stringify({ key: this.key, at }),
      });
    }
  }
}
