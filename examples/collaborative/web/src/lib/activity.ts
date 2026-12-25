import { FORM_FIELDS, FORM_FIELD_PREFIX, FORM_META_KEY } from "./form";

export type ActivityKind = "presence" | "form" | "follow" | "system";

export interface ActivityEntry {
  id: string;
  at: number;
  kind: ActivityKind;
  text: string;
  color?: string;
}

export type ActivityInput = {
  id?: string;
  at?: number;
  kind: ActivityKind;
  text: string;
  color?: string;
};

export interface ChangeLike {
  op?: unknown;
  body?: Record<string, unknown>;
}

export interface ActivityPeer {
  id: string;
  name: string;
  color?: string;
}

export const ACTIVITY_LIMIT = 30;

let idSequence = 0;

function nextId(at: number): string {
  idSequence = (idSequence + 1) % 1_000_000;
  return `activity-${at}-${idSequence}`;
}

export function createActivityEntry(input: ActivityInput): ActivityEntry {
  const at =
    typeof input.at === "number" && Number.isFinite(input.at)
      ? input.at
      : Date.now();
  const text = input.text.trim() || "Activity";
  const entry: ActivityEntry = {
    id: input.id || nextId(at),
    at,
    kind: input.kind,
    text,
  };
  if (input.color) entry.color = input.color;
  return entry;
}

export function appendActivity(
  entries: ActivityEntry[],
  entry: ActivityEntry,
  limit = ACTIVITY_LIMIT
): ActivityEntry[] {
  const next = [...entries, entry];
  if (next.length > limit) next.splice(0, next.length - limit);
  return next;
}

export function latestActivities(
  entries: ActivityEntry[],
  limit = ACTIVITY_LIMIT
): ActivityEntry[] {
  return [...entries].reverse().slice(0, limit);
}

export function formatActivityTime(at: number): string {
  if (!at || !Number.isFinite(at)) return "--:--";
  const date = new Date(at);
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

export function fieldLabelForKey(key: string): string | null {
  const field = key.startsWith(FORM_FIELD_PREFIX)
    ? key.slice(FORM_FIELD_PREFIX.length)
    : key;
  const def = FORM_FIELDS.find((entry) => entry.key === field);
  return def ? def.label : null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function activityFromChange(change: ChangeLike): ActivityInput | null {
  const body = change.body ?? {};
  const op =
    typeof change.op === "string"
      ? change.op
      : typeof body.op === "string"
        ? body.op
        : "";
  if (op !== "kv.put" && op !== "kv.delete") return null;
  const key = typeof body.key === "string" ? body.key : "";
  if (!key) return null;

  if (key === FORM_META_KEY) {
    if (op !== "kv.put") return null;
    const value = body.value;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return null;
    }
    const meta = value as Record<string, unknown>;
    if (meta.status !== "finalized") return null;
    const name =
      nonEmptyString(meta.by) ??
      nonEmptyString(meta.finalizedBy) ??
      "Someone";
    return { kind: "form", text: `${name} finalized the form` };
  }

  if (key.startsWith(FORM_FIELD_PREFIX)) {
    const label = fieldLabelForKey(key);
    if (!label) return null;
    const value = body.value;
    let name = "Someone";
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const by = nonEmptyString((value as Record<string, unknown>).by);
      if (by) name = by;
    }
    return { kind: "form", text: `${name} edited ${label}` };
  }

  return null;
}

export function diffPeers(
  previous: ReadonlyMap<string, ActivityPeer> | null,
  peers: ActivityPeer[]
): {
  next: Map<string, ActivityPeer>;
  joined: ActivityPeer[];
  left: ActivityPeer[];
} {
  const next = new Map(peers.map((peer) => [peer.id, peer]));
  if (previous === null) {
    return { next, joined: [], left: [] };
  }
  const joined = peers.filter((peer) => !previous.has(peer.id));
  const left = [...previous.values()].filter((peer) => !next.has(peer.id));
  return { next, joined, left };
}
