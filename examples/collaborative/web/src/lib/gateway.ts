export interface GatewayErrorPayload {
  code?: string;
  message?: string;
  retryable?: boolean;
  error?: GatewayErrorPayload;
}

export class GatewayRequestError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(payload: GatewayErrorPayload | undefined) {
    const inner = payload?.error ?? payload;
    const code = typeof inner?.code === "string" ? inner.code : "internal";
    const message =
      typeof inner?.message === "string" ? inner.message : "request failed";
    super(message);
    this.name = "GatewayRequestError";
    this.code = code;
    this.retryable = Boolean(inner?.retryable);
  }
}

export interface PeerInfo {
  id: string;
  state: unknown;
}

export interface LogEntry<T = unknown> {
  seq: number;
  data: T;
}

export interface StreamReadResult<T = unknown> {
  channel: string;
  snapshot: T | null;
  entries: LogEntry<T>[];
  lastSeq: number;
}

export interface GatewayEvents {
  hello: { type: "hello"; key: string | null; rev: number };
  peers: { type: "peers"; peers: PeerInfo[] };
  event: { type: "event"; channel: string; data: unknown; seq?: number | null };
  log: {
    type: "log";
    channel: string;
    snapshot: unknown;
    entries: LogEntry[];
    lastSeq: number;
  };
  state: { type: "state"; id: string; data: unknown };
  "state-leave": { type: "state-leave"; id: string };
  change: {
    type: "change";
    key: string | null;
    rev: number;
    op: string;
    body?: Record<string, unknown>;
  };
  "stream.compact-request": { type: "stream.compact-request"; channel: string };
  "stream.compacted": {
    type: "stream.compacted";
    channel: string;
    upTo: number;
  };
  open: undefined;
  close: { code: number; reason: string };
  error: unknown;
}

type Handler<T> = (payload: T) => void;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface GatewayClientOptions {
  requestTimeoutMs?: number;
  maxOutbox?: number;
  reconnectDelayMs?: number;
}

export interface GatewayTypes {
  doOp<T = unknown>(payload: Record<string, unknown>): Promise<T>;
  sub(channel: string): Promise<{ channel: string; subscribed: boolean }>;
  unsub(channel: string): Promise<{ channel: string; subscribed: boolean }>;
  pub<T = unknown>(
    channel: string,
    data: T,
    persist?: boolean
  ): Promise<{ channel: string; seq: number | null; persisted: boolean }>;
  streamRead<T = unknown>(
    channel: string,
    since?: number,
    limit?: number
  ): Promise<StreamReadResult<T>>;
  streamSnapshot<T = unknown>(
    channel: string,
    data: T,
    upTo: number
  ): Promise<{ channel: string; upTo: number; rev: number }>;
  streamConfig(
    channel: string,
    maxRows: number
  ): Promise<{ channel: string; maxRows: number }>;
  setState<T = unknown>(
    data: T
  ): Promise<{ id: string }>;
}

export class GatewayClient implements GatewayTypes {
  private ws: WebSocket | null = null;
  private outbox: string[] = [];
  private pending = new Map<string, Pending>();
  private listeners = new Map<string, Set<Handler<unknown>>>();
  private reqCounter = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectHook: (() => Promise<string>) | null = null;
  private manualClose = false;
  private helloed = false;
  private readonly requestTimeoutMs: number;
  private readonly maxOutbox: number;
  private readonly reconnectDelayMs: number;

  constructor(options: GatewayClientOptions = {}) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.maxOutbox = options.maxOutbox ?? 500;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 1_500;
  }

  get isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  get hasHello(): boolean {
    return this.helloed && this.isOpen;
  }

  on<K extends keyof GatewayEvents>(
    event: K,
    handler: Handler<GatewayEvents[K]>
  ): () => void {
    const set =
      this.listeners.get(event as string) ?? new Set<Handler<unknown>>();
    const wrapped = handler as Handler<unknown>;
    set.add(wrapped);
    this.listeners.set(event as string, set);
    return () => {
      set.delete(wrapped);
    };
  }

  private emit<K extends keyof GatewayEvents>(
    event: K,
    payload: GatewayEvents[K]
  ): void {
    const set = this.listeners.get(event as string);
    if (!set) return;
    for (const handler of Array.from(set)) {
      try {
        handler(payload);
      } catch (err) {
        console.warn("gateway listener error", err);
      }
    }
  }

  connect(wsUrl: string, reconnect?: () => Promise<string>): Promise<void> {
    if (reconnect) this.reconnectHook = reconnect;
    this.manualClose = false;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    return this.openSocket(wsUrl);
  }

  private openSocket(wsUrl: string): Promise<void> {
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      old.onclose = null;
      old.onmessage = null;
      old.onerror = null;
      old.onopen = null;
      try {
        old.close();
      } catch {
        // ignore close errors on stale socket
      }
    }
    this.helloed = false;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch (err) {
        reject(err instanceof Error ? err : new Error("failed to open socket"));
        return;
      }
      this.ws = ws;
      const handshakeTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("connection handshake timed out"));
        try {
          ws.close();
        } catch {
          // ignore
        }
      }, this.requestTimeoutMs);

      ws.onopen = () => {
        this.emit("open", undefined);
      };

      ws.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(event.data) as Record<string, unknown>;
        } catch {
          return;
        }
        if (!msg || typeof msg.type !== "string") return;
        if (msg.type === "hello") {
          this.helloed = true;
          this.flushOutbox();
          this.emit("hello", msg as unknown as GatewayEvents["hello"]);
          if (!settled) {
            settled = true;
            clearTimeout(handshakeTimer);
            resolve();
          }
          return;
        }
        this.handleMessage(msg);
      };

      ws.onerror = (event) => {
        this.emit("error", event);
      };

      ws.onclose = (event) => {
        if (this.ws === ws) this.ws = null;
        this.helloed = false;
        clearTimeout(handshakeTimer);
        if (!settled) {
          settled = true;
          reject(
            new Error(`websocket closed before handshake (${event.code})`)
          );
        }
        this.rejectPending("connection closed");
        this.outbox = [];
        this.emit("close", { code: event.code, reason: event.reason });
        if (!this.manualClose && this.reconnectHook) {
          this.scheduleReconnect();
        }
      };
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || !this.reconnectHook) return;
    const hook = this.reconnectHook;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.manualClose) return;
      try {
        const wsUrl = await hook();
        if (this.manualClose) return;
        await this.openSocket(wsUrl);
      } catch {
        this.scheduleReconnect();
      }
    }, this.reconnectDelayMs);
  }

  disconnect(): void {
    this.manualClose = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.rejectPending("client disconnected");
    this.outbox = [];
    const ws = this.ws;
    this.ws = null;
    this.helloed = false;
    if (ws) {
      try {
        ws.close(1000, "client disconnect");
      } catch {
        // ignore
      }
    }
  }

  private rejectPending(reason: string): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const p of entries) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
  }

  private flushOutbox(): void {
    if (!this.isOpen) return;
    const queued = this.outbox.splice(0);
    for (const raw of queued) {
      try {
        this.ws?.send(raw);
      } catch {
        // drop failed frame; reconnect will resubscribe
      }
    }
  }

  private sendRaw(raw: string): void {
    if (this.isOpen && this.helloed) {
      this.ws?.send(raw);
      return;
    }
    if (this.outbox.length >= this.maxOutbox) {
      this.outbox.shift();
    }
    this.outbox.push(raw);
  }

  request<T = unknown>(op: Record<string, unknown>): Promise<T> {
    const reqId = `req-${++this.reqCounter}`;
    const payload = JSON.stringify({ ...op, reqId });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`request timed out: ${String(op.op ?? "op")}`));
      }, this.requestTimeoutMs);
      this.pending.set(reqId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.sendRaw(payload);
    });
  }

  private handleMessage(msg: Record<string, unknown>): void {
    switch (msg.type) {
      case "res": {
        const reqId = msg.reqId;
        if (typeof reqId !== "string") return;
        const pending = this.pending.get(reqId);
        if (!pending) return;
        this.pending.delete(reqId);
        clearTimeout(pending.timer);
        if (msg.ok) {
          pending.resolve(msg.data);
        } else {
          pending.reject(
            new GatewayRequestError(msg.error as GatewayErrorPayload)
          );
        }
        break;
      }
      case "peers":
        this.emit("peers", msg as unknown as GatewayEvents["peers"]);
        break;
      case "event":
        this.emit("event", msg as unknown as GatewayEvents["event"]);
        break;
      case "log":
        this.emit("log", msg as unknown as GatewayEvents["log"]);
        break;
      case "state":
        this.emit("state", msg as unknown as GatewayEvents["state"]);
        break;
      case "state-leave":
        this.emit(
          "state-leave",
          msg as unknown as GatewayEvents["state-leave"]
        );
        break;
      case "change":
        this.emit("change", msg as unknown as GatewayEvents["change"]);
        break;
      case "stream.compact-request":
        this.emit(
          "stream.compact-request",
          msg as unknown as GatewayEvents["stream.compact-request"]
        );
        break;
      case "stream.compacted":
        this.emit(
          "stream.compacted",
          msg as unknown as GatewayEvents["stream.compacted"]
        );
        break;
      default:
        break;
    }
  }

  doOp<T = unknown>(payload: Record<string, unknown>): Promise<T> {
    return this.request<T>(payload);
  }

  sub(channel: string): Promise<{ channel: string; subscribed: boolean }> {
    return this.request({ op: "sub", channel });
  }

  unsub(channel: string): Promise<{ channel: string; subscribed: boolean }> {
    return this.request({ op: "unsub", channel });
  }

  pub<T = unknown>(
    channel: string,
    data: T,
    persist = false
  ): Promise<{ channel: string; seq: number | null; persisted: boolean }> {
    return this.request({ op: "pub", channel, data, persist });
  }

  streamRead<T = unknown>(
    channel: string,
    since?: number,
    limit?: number
  ): Promise<StreamReadResult<T>> {
    const op: Record<string, unknown> = { op: "stream.read", channel };
    if (since !== undefined) op.since = since;
    if (limit !== undefined) op.limit = limit;
    return this.request<StreamReadResult<T>>(op);
  }

  streamSnapshot<T = unknown>(
    channel: string,
    data: T,
    upTo: number
  ): Promise<{ channel: string; upTo: number; rev: number }> {
    return this.request({ op: "stream.snapshot", channel, data, upTo });
  }

  streamConfig(
    channel: string,
    maxRows: number
  ): Promise<{ channel: string; maxRows: number }> {
    return this.request({ op: "stream.config", channel, maxRows });
  }

  setState<T = unknown>(data: T): Promise<{ id: string }> {
    return this.request({ op: "state.set", data });
  }
}
