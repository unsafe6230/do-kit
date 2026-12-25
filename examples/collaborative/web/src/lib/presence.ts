import type { GatewayClient } from "./gateway";

export interface Profile {
  name: string;
  color: string;
}

export type PresenceTab = "form" | "code" | "text" | "chat";

export interface PresenceState {
  user?: Profile;
  active?: PresenceTab;
  file?: string;
  field?: string;
  typing?: boolean;
  awareness?: Record<string, string>;
  [key: string]: unknown;
}

export interface PresencePatch {
  user?: Profile;
  active?: PresenceTab;
  file?: string;
  field?: string | null;
  typing?: boolean;
  [key: string]: unknown;
}

export interface PresencePeer {
  id: string;
  state: PresenceState;
}

const PROFILE_KEY = "do-collab-profile";
const TABS: PresenceTab[] = ["form", "code", "text", "chat"];

export function colorFor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return `hsl(${hash % 360} 70% 45%)`;
}

function storageAvailable(): boolean {
  return typeof localStorage !== "undefined";
}

export function loadProfile(): Profile {
  if (storageAvailable()) {
    try {
      const raw = localStorage.getItem(PROFILE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<Profile>;
        if (typeof parsed.name === "string" && parsed.name.trim()) {
          return {
            name: parsed.name.trim(),
            color:
              typeof parsed.color === "string" && parsed.color
                ? parsed.color
                : colorFor(parsed.name.trim()),
          };
        }
      }
    } catch {
      // ignore malformed stored profile
    }
  }
  const name = `User-${Math.floor(1000 + Math.random() * 9000)}`;
  return { name, color: colorFor(name) };
}

export function saveProfile(profile: Profile): void {
  if (!storageAvailable()) return;
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify(profile));
  } catch {
    // storage may be unavailable
  }
}

export interface ExtraStateHost {
  setExtraState(key: string, value: unknown): void;
  getExtraState?(key: string): unknown;
}

export class Presence implements ExtraStateHost {
  readonly profile: Profile;
  private readonly client: GatewayClient;
  private peers = new Map<string, PresenceState>();
  private listeners = new Set<() => void>();
  private offs: Array<() => void> = [];
  private extra: Record<string, unknown> = {};
  private active: PresenceTab = "form";
  private file: string | undefined;
  private field: string | undefined;
  private typing = false;
  private ownId: string | null = null;
  private staleOwnId: string | null = null;
  private started = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private stateDirty = false;
  private lastSentState = "";

  constructor(client: GatewayClient, profile?: Profile) {
    this.client = client;
    this.profile = profile ?? loadProfile();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.offs.push(
      this.client.on("hello", () => {
        this.becomePeer();
        this.lastSentState = "";
        this.flush();
      }),
      this.client.on("peers", (msg) => {
        this.peers.clear();
        for (const peer of msg.peers ?? []) {
          if (
            peer &&
            typeof peer.id === "string" &&
            peer.id !== this.ownId &&
            peer.id !== this.staleOwnId &&
            isState(peer.state)
          ) {
            this.peers.set(peer.id, peer.state);
          }
        }
        this.emit();
      }),
      this.client.on("state", (msg) => {
        if (msg.id === this.ownId || msg.id === this.staleOwnId) return;
        if (isState(msg.data)) {
          this.peers.set(msg.id, msg.data);
        } else {
          this.peers.delete(msg.id);
        }
        this.emit();
      }),
      this.client.on("state-leave", (msg) => {
        if (msg.id === this.ownId) return;
        if (msg.id === this.staleOwnId) this.staleOwnId = null;
        if (this.peers.delete(msg.id)) this.emit();
      })
    );
    if (this.client.hasHello) this.flush();
  }

  stop(): void {
    this.started = false;
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.stateDirty = false;
    this.lastSentState = "";
    for (const off of this.offs.splice(0)) off();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  list(): PresencePeer[] {
    return [...this.peers.entries()]
      .filter(([id]) => id !== this.ownId)
      .map(([id, state]) => ({ id, state }))
      .sort((a, b) =>
        (a.state.user?.name ?? "").localeCompare(b.state.user?.name ?? "")
      );
  }

  update(patch: PresencePatch): void {
    const { user, active, file, field, typing, ...rest } = patch;
    if (user) this.setProfile(user);
    if (typeof active === "string" && TABS.includes(active)) {
      this.active = active;
    }
    if ("file" in patch) this.file = file;
    if ("field" in patch) {
      this.field =
        typeof field === "string" && field ? field : undefined;
    }
    if (typeof typing === "boolean") this.typing = typing;
    for (const [key, value] of Object.entries(rest)) {
      if (value === undefined) {
        delete this.extra[key];
      } else {
        this.extra[key] = value;
      }
    }
    this.flush();
  }

  setProfile(profile: Profile): void {
    const name = profile.name.trim() || this.profile.name;
    this.profile.name = name;
    this.profile.color = profile.color || colorFor(name);
    saveProfile(this.profile);
    this.flush();
  }

  getExtraState(key: string): unknown {
    return this.extra[key];
  }

  setExtraState(key: string, value: unknown): void {
    if (value === undefined) {
      delete this.extra[key];
    } else {
      this.extra[key] = value;
    }
    this.flush();
  }

  private becomePeer(): void {
    // A reconnect creates a fresh peer id on the server.
    if (this.ownId) this.staleOwnId = this.ownId;
    this.ownId = null;
    if (this.peers.size > 0) {
      this.peers.clear();
      this.emit();
    }
  }

  private localState(): PresenceState {
    const state: PresenceState = {
      user: { ...this.profile },
      active: this.active,
      ...this.extra,
    };
    if (this.file !== undefined) state.file = this.file;
    if (this.field !== undefined) state.field = this.field;
    if (this.typing) state.typing = true;
    return state;
  }

  private flush(): void {
    this.emit();
    if (!this.client.isOpen) return;
    this.stateDirty = true;
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.sendState();
    }, 35);
  }

  private sendState(): void {
    if (!this.stateDirty || !this.client.isOpen) return;
    this.stateDirty = false;
    const state = this.localState();
    const serialized = JSON.stringify(state);
    if (serialized === this.lastSentState) return;
    this.lastSentState = serialized;
    void this.client
      .setState(state)
      .then((res) => {
        if (!res || typeof res.id !== "string") return;
        const previous = this.ownId;
        this.ownId = res.id;
        let changed = false;
        if (this.peers.delete(res.id)) changed = true;
        if (previous && previous !== res.id && this.peers.delete(previous)) {
          changed = true;
        }
        if (changed) this.emit();
        if (this.stateDirty && this.flushTimer === null) this.flush();
      })
      .catch(() => {
        if (!this.started) return;
        this.lastSentState = "";
        this.stateDirty = true;
        if (this.flushTimer === null) {
          this.flushTimer = setTimeout(() => {
            this.flushTimer = null;
            this.sendState();
          }, 500);
        }
      });
  }

  private emit(): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch (err) {
        console.warn("presence listener error", err);
      }
    }
  }
}

function isState(value: unknown): value is PresenceState {
  return Boolean(value) && typeof value === "object";
}
