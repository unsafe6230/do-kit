import * as Y from "yjs";
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from "y-protocols/awareness";
import type { GatewayClient } from "./gateway";
import type { ExtraStateHost } from "./presence";
import { StreamChannel } from "./stream";

export interface YjsSyncOptions {
  client: GatewayClient;
  channel: string;
  doc?: Y.Doc;
  awareness?: Awareness;
  readOnly?: boolean;
  maxRows?: number;
  stateHost?: ExtraStateHost | null;
}

type StreamPayload = { state?: string; update?: string };

export type AwarenessChannelClients = Record<string, string>;
export type AwarenessChannelMap = Record<string, AwarenessChannelClients>;

const hostAwarenessMirror = new WeakMap<object, AwarenessChannelMap>();
const clientAwarenessMirror = new WeakMap<object, AwarenessChannelMap>();

export function b64encode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function b64decode(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function parseClientId(key: string): number | null {
  const id = Number(key);
  if (!Number.isInteger(id) || id < 0) return null;
  return id;
}

export function normalizeAwarenessMap(value: unknown): AwarenessChannelMap {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: AwarenessChannelMap = {};
  for (const [channel, rawClients] of Object.entries(
    value as Record<string, unknown>
  )) {
    if (!rawClients || typeof rawClients !== "object" || Array.isArray(rawClients)) {
      continue;
    }
    const clients: AwarenessChannelClients = {};
    for (const [key, encoded] of Object.entries(
      rawClients as Record<string, unknown>
    )) {
      if (typeof encoded === "string" && parseClientId(key) !== null) {
        clients[key] = encoded;
      }
    }
    if (Object.keys(clients).length > 0) {
      result[channel] = clients;
    }
  }
  return result;
}

export function extractChannelAwareness(
  value: unknown,
  channel: string
): AwarenessChannelClients {
  const all = normalizeAwarenessMap(value);
  return all[channel] ?? {};
}

export function mergeChannelAwareness(
  existing: unknown,
  channel: string,
  clients: AwarenessChannelClients
): AwarenessChannelMap {
  const next = normalizeAwarenessMap(existing);
  const cleaned: AwarenessChannelClients = {};
  for (const [key, encoded] of Object.entries(clients)) {
    if (typeof encoded === "string" && parseClientId(key) !== null) {
      cleaned[key] = encoded;
    }
  }
  if (Object.keys(cleaned).length === 0) {
    delete next[channel];
  } else {
    next[channel] = cleaned;
  }
  return next;
}

export class YjsSync {
  readonly doc: Y.Doc;
  readonly awareness: Awareness;
  readonly channel: string;
  private readonly client: GatewayClient;
  private readonly readOnly: boolean;
  private readonly stateHost: ExtraStateHost | null;
  private readonly ownsDoc: boolean;
  private readonly stream: StreamChannel<StreamPayload>;
  private readonly peerAwareness = new Map<string, Set<number>>();
  private offs: Array<() => void> = [];
  private started = false;
  private pendingUpdates: Uint8Array[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;

  constructor(options: YjsSyncOptions) {
    this.client = options.client;
    this.channel = options.channel;
    this.readOnly = options.readOnly === true;
    this.stateHost = options.stateHost ?? null;
    this.ownsDoc = !options.doc;
    this.doc = options.doc ?? new Y.Doc();
    this.awareness = options.awareness ?? new Awareness(this.doc);
    this.stream = new StreamChannel<StreamPayload>(this.client, this.channel, {
      maxRows: options.maxRows ?? 100,
      // Rely on the gateway's default compaction size instead of sending a
      // stream.config request on every connection (keeps rooms under rate limits).
      configure: false,
      handlers: {
        onSnapshot: (snapshot) => {
          if (snapshot && typeof snapshot.state === "string") {
            this.applyRemoteUpdate(snapshot.state);
          }
        },
        onEntry: (entry) => {
          if (entry.data && typeof entry.data.update === "string") {
            this.applyRemoteUpdate(entry.data.update);
          }
        },
        getSnapshot: () =>
          this.readOnly
            ? null
            : { state: b64encode(Y.encodeStateAsUpdate(this.doc)) },
      },
    });
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    const docUpdate = (update: Uint8Array, origin: unknown): void => {
      if (origin === "remote" || this.readOnly) return;
      this.queueUpdate(update);
    };
    this.doc.on("update", docUpdate);
    this.offs.push(() => this.doc.off("update", docUpdate));

    const awarenessUpdate = (
      changes: { added: number[]; updated: number[]; removed: number[] },
      origin: unknown
    ): void => {
      if (origin === "remote") return;
      const changed = [
        ...changes.added,
        ...changes.updated,
        ...changes.removed,
      ];
      if (changed.length === 0) return;
      this.publishAwareness();
    };
    this.awareness.on("update", awarenessUpdate);
    this.offs.push(() => this.awareness.off("update", awarenessUpdate));

    this.offs.push(
      this.client.on("peers", (msg) => {
        this.clearRemoteAwareness();
        for (const peer of msg.peers ?? []) {
          this.applyPeerState(peer.id, peer.state);
        }
      }),
      this.client.on("state", (msg) => {
        this.applyPeerState(msg.id, msg.data);
      }),
      this.client.on("state-leave", (msg) => {
        this.removePeerAwareness(msg.id);
      }),
      this.client.on("hello", () => {
        this.publishAwareness();
      })
    );

    this.publishAwareness();
    this.stream.start();
  }

  private queueUpdate(update: Uint8Array): void {
    this.pendingUpdates.push(update);
    this.scheduleFlush(60);
  }

  private scheduleFlush(delay: number): void {
    if (!this.started || this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushUpdates();
    }, delay);
  }

  private async flushUpdates(): Promise<void> {
    if (!this.started) return;
    if (this.flushing) {
      this.scheduleFlush(10);
      return;
    }
    if (this.pendingUpdates.length === 0) return;
    const updates = this.pendingUpdates.splice(0);
    let merged: Uint8Array;
    try {
      merged = updates.length === 1 ? updates[0] : Y.mergeUpdates(updates);
    } catch {
      merged = updates[updates.length - 1];
    }
    this.flushing = true;
    try {
      await this.client.pub(this.channel, { update: b64encode(merged) }, true);
    } catch {
      this.pendingUpdates.unshift(merged);
      if (this.started) this.scheduleFlush(1000);
    } finally {
      this.flushing = false;
      if (this.pendingUpdates.length > 0 && this.started) {
        this.scheduleFlush(60);
      }
    }
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingUpdates = [];
    this.stream.stop();
    for (const off of this.offs.splice(0)) off();
  }

  destroy(): void {
    this.stop();
    this.clearRemoteAwareness();
    if (this.ownsDoc) {
      this.doc.destroy();
    }
  }

  private applyRemoteUpdate(encoded: string): void {
    try {
      Y.applyUpdate(this.doc, b64decode(encoded), "remote");
    } catch {
      // ignore malformed updates from peers
    }
  }

  private readAwarenessMap(): AwarenessChannelMap {
    if (this.stateHost) {
      if (typeof this.stateHost.getExtraState === "function") {
        return normalizeAwarenessMap(
          this.stateHost.getExtraState("awareness")
        );
      }
      return normalizeAwarenessMap(hostAwarenessMirror.get(this.stateHost));
    }
    return normalizeAwarenessMap(clientAwarenessMirror.get(this.client));
  }

  private publishAwareness(): void {
    if (!this.client.isOpen) return;
    const clientId = this.awareness.clientID;
    const channelClients: AwarenessChannelClients = {};
    if (this.awareness.getStates().has(clientId)) {
      const update = encodeAwarenessUpdate(this.awareness, [clientId]);
      channelClients[String(clientId)] = b64encode(update);
    }
    const merged = mergeChannelAwareness(
      this.readAwarenessMap(),
      this.channel,
      channelClients
    );
    if (this.stateHost) {
      if (typeof this.stateHost.getExtraState !== "function") {
        hostAwarenessMirror.set(this.stateHost, merged);
      }
      this.stateHost.setExtraState("awareness", merged);
      return;
    }
    clientAwarenessMirror.set(this.client, merged);
    void this.client.setState({ awareness: merged }).catch(() => {});
  }

  private applyPeerState(id: string, state: unknown): void {
    const previous = this.peerAwareness.get(id) ?? new Set<number>();
    const current = new Set<number>();
    const root =
      state && typeof state === "object"
        ? (state as { awareness?: unknown }).awareness
        : undefined;
    const clients = extractChannelAwareness(root, this.channel);
    for (const [key, encoded] of Object.entries(clients)) {
      const clientId = Number(key);
      if (!Number.isInteger(clientId)) continue;
      if (clientId === this.awareness.clientID) continue;
      try {
        applyAwarenessUpdate(this.awareness, b64decode(encoded), "remote");
        current.add(clientId);
      } catch {
        // ignore malformed awareness update
      }
    }
    for (const oldId of previous) {
      if (!current.has(oldId)) {
        try {
          removeAwarenessStates(this.awareness, [oldId], "remote");
        } catch {
          // ignore
        }
      }
    }
    if (current.size > 0) {
      this.peerAwareness.set(id, current);
    } else {
      this.peerAwareness.delete(id);
    }
  }

  private removePeerAwareness(id: string): void {
    const ids = this.peerAwareness.get(id);
    if (!ids) return;
    this.peerAwareness.delete(id);
    if (ids.size > 0) {
      try {
        removeAwarenessStates(this.awareness, [...ids], "remote");
      } catch {
        // ignore
      }
    }
  }

  private clearRemoteAwareness(): void {
    const all = new Set<number>();
    for (const ids of this.peerAwareness.values()) {
      for (const id of ids) all.add(id);
    }
    this.peerAwareness.clear();
    if (all.size > 0) {
      try {
        removeAwarenessStates(this.awareness, [...all], "remote");
      } catch {
        // ignore
      }
    }
  }
}
