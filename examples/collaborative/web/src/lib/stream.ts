import type { GatewayClient, LogEntry } from "./gateway";

export interface StreamEntry<T = unknown> {
  seq: number;
  data: T;
}

export interface StreamChannelHandlers<T = unknown> {
  onSnapshot?: (snapshot: T | null) => void;
  onEntry?: (entry: StreamEntry<T>) => void;
  onEvent?: (data: T, seq: number | null) => void;
  onCompacted?: (upTo: number) => void;
  onLog?: (info: {
    snapshot: boolean;
    entries: number;
    lastSeq: number;
  }) => void;
  getSnapshot?: () => T | null;
}

export interface StreamChannelOptions<T = unknown> {
  maxRows?: number;
  configure?: boolean;
  handlers?: StreamChannelHandlers<T>;
}

export class StreamChannel<T = unknown> {
  readonly channel: string;
  private readonly client: GatewayClient;
  private readonly options: StreamChannelOptions<T>;
  private readonly handlers: StreamChannelHandlers<T>;
  private offs: Array<() => void> = [];
  private started = false;
  private fetching = false;
  private lastSeq = 0;
  private seen = new Set<number>();
  private buffer = new Map<number, T>();

  constructor(
    client: GatewayClient,
    channel: string,
    options: StreamChannelOptions<T> = {}
  ) {
    this.client = client;
    this.channel = channel;
    this.options = options;
    this.handlers = options.handlers ?? {};
  }

  get sequence(): number {
    return this.lastSeq;
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    this.offs.push(
      this.client.on("log", (msg) => {
        if (msg.channel !== this.channel) return;
        this.handleLog(msg);
      }),
      this.client.on("event", (msg) => {
        if (msg.channel !== this.channel) return;
        this.handleEvent(msg.data as T, msg.seq ?? null);
      }),
      this.client.on("stream.compact-request", (msg) => {
        if (msg.channel !== this.channel) return;
        void this.handleCompactRequest();
      }),
      this.client.on("stream.compacted", (msg) => {
        if (msg.channel !== this.channel) return;
        this.handleCompacted(msg.upTo);
      }),
      this.client.on("hello", () => {
        this.handleHello();
      })
    );

    if (this.client.hasHello) {
      this.subscribe();
    }
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    for (const off of this.offs.splice(0)) off();
    if (this.client.isOpen) {
      void this.client.unsub(this.channel).catch(() => {});
    }
    this.buffer.clear();
  }

  private handleHello(): void {
    if (!this.started) return;
    // Each connection receives a fresh subscription log that is authoritative.
    this.lastSeq = 0;
    this.seen.clear();
    this.buffer.clear();
    this.subscribe();
  }

  private subscribe(): void {
    if (!this.started) return;
    if (
      this.options.maxRows !== undefined &&
      this.options.configure !== false
    ) {
      void this.client
        .streamConfig(this.channel, this.options.maxRows)
        .catch(() => {});
    }
    void this.client.sub(this.channel).catch(() => {});
  }

  private handleLog(msg: {
    snapshot: unknown;
    entries?: LogEntry[];
    lastSeq: number;
  }): void {
    if (msg.snapshot !== null && msg.snapshot !== undefined) {
      this.handlers.onSnapshot?.(msg.snapshot as T);
    }
    const entries = [...(msg.entries ?? [])].sort((a, b) => a.seq - b.seq);
    for (const entry of entries) {
      this.applyEntry({ seq: entry.seq, data: entry.data as T });
    }
    if (typeof msg.lastSeq === "number") {
      this.lastSeq = Math.max(this.lastSeq, msg.lastSeq);
      for (const seq of Array.from(this.buffer.keys())) {
        if (seq <= this.lastSeq) this.buffer.delete(seq);
      }
    }
    this.drainContiguous();
    this.maybeFetchGap();
    this.handlers.onLog?.({
      snapshot: msg.snapshot !== null && msg.snapshot !== undefined,
      entries: entries.length,
      lastSeq: this.lastSeq,
    });
  }

  private handleEvent(data: T, seq: number | null): void {
    if (seq === null) {
      this.handlers.onEvent?.(data, null);
      return;
    }
    if (this.seen.has(seq) || seq <= this.lastSeq) return;
    if (!this.buffer.has(seq)) this.buffer.set(seq, data);
    this.drainContiguous();
    this.maybeFetchGap();
  }

  private applyEntry(entry: StreamEntry<T>): void {
    if (this.seen.has(entry.seq)) return;
    this.seen.add(entry.seq);
    this.lastSeq = Math.max(this.lastSeq, entry.seq);
    this.handlers.onEntry?.(entry);
    if (this.seen.size > 5000) {
      const cutoff = this.lastSeq - 5000;
      for (const seq of this.seen) {
        if (seq <= cutoff) this.seen.delete(seq);
      }
    }
  }

  private drainContiguous(): void {
    let progressed = true;
    while (progressed) {
      progressed = false;
      const next = this.lastSeq + 1;
      if (this.buffer.has(next)) {
        const data = this.buffer.get(next) as T;
        this.buffer.delete(next);
        this.applyEntry({ seq: next, data });
        progressed = true;
      }
    }
  }

  private maybeFetchGap(): void {
    if (this.fetching || this.buffer.size === 0) return;
    this.drainContiguous();
    if (this.buffer.size === 0) return;
    const min = Math.min(...this.buffer.keys());
    if (min <= this.lastSeq + 1) return;
    void this.fetchGap();
  }

  private async fetchGap(): Promise<void> {
    if (this.fetching) return;
    this.fetching = true;
    let progressed = false;
    try {
      for (let i = 0; i < 20; i++) {
        if (this.buffer.size === 0) break;
        const min = Math.min(...this.buffer.keys());
        if (min <= this.lastSeq + 1) break;
        const before = this.lastSeq;
        const res = await this.client.streamRead<T>(
          this.channel,
          this.lastSeq,
          1000
        );
        const entries = [...(res.entries ?? [])].sort((a, b) => a.seq - b.seq);
        if (entries.length === 0) {
          if (typeof res.lastSeq === "number" && res.lastSeq > this.lastSeq) {
            await this.resync();
          }
          break;
        }
        for (const entry of entries) {
          this.applyEntry({ seq: entry.seq, data: entry.data as T });
          this.buffer.delete(entry.seq);
        }
        if (this.lastSeq > before) progressed = true;
        if (entries.length < 1000) break;
      }
    } catch {
      // retried by the next live event or reconnect
    } finally {
      this.fetching = false;
      this.drainContiguous();
      if (progressed) this.maybeFetchGap();
    }
  }

  private async resync(): Promise<void> {
    const res = await this.client.streamRead<T>(this.channel);
    if (res.snapshot !== null && res.snapshot !== undefined) {
      this.handlers.onSnapshot?.(res.snapshot);
    }
    const entries = [...(res.entries ?? [])].sort((a, b) => a.seq - b.seq);
    for (const entry of entries) {
      this.applyEntry({ seq: entry.seq, data: entry.data as T });
      this.buffer.delete(entry.seq);
    }
    if (typeof res.lastSeq === "number") {
      this.lastSeq = Math.max(this.lastSeq, res.lastSeq);
      for (const seq of Array.from(this.buffer.keys())) {
        if (seq <= this.lastSeq) this.buffer.delete(seq);
      }
    }
  }

  private async handleCompactRequest(): Promise<void> {
    const snapshot = this.handlers.getSnapshot?.();
    if (snapshot === undefined || snapshot === null) return;
    try {
      await this.client.streamSnapshot(this.channel, snapshot, this.lastSeq);
    } catch {
      // another client may have compacted first
    }
  }

  private handleCompacted(upTo: number): void {
    this.handlers.onCompacted?.(upTo);
    for (const seq of this.seen) {
      if (seq <= upTo) this.seen.delete(seq);
    }
  }
}
