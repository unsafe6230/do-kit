import { GenericDO } from "./generic-do";
import { SqlDO } from "./sql-do";

export { GenericDO, SqlDO };

export interface Env {
  API_TOKEN?: string;
  API_TOKENS?: string;
  WS_TICKET_SECRET?: string;
  ALLOWED_ORIGINS?: string;
  GENERIC: DurableObjectNamespace;
  SQL: DurableObjectNamespace;
}

const VERSION = "0.0.1";

const KEY_RE = /^[A-Za-z0-9_.:/-]{1,200}$/;

const READ_OPS = new Set(["query", "kv.get", "kv.list", "alarm.get"]);
const ALARM_OPS = new Set(["alarm.set", "alarm.delete"]);

const MAX_BODY_BYTES = 256 * 1024;
const MAX_TICKET_TTL_MS = 15 * 60 * 1000;

type Scope = "read" | "write" | "alarm" | "ws";

interface TokenInfo {
  scopes: Set<Scope>;
  keys: string[] | null;
}

function constantTimeEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}

async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function jsonError(
  status: number,
  code: string,
  message: string,
  retryable = false
): Response {
  return Response.json({ error: { code, message, retryable } }, { status });
}

export function matchKeyPattern(pattern: string, key: string): boolean {
  if (pattern === "*") return true;
  let p = 0;
  let k = 0;
  let star = -1;
  let starKey = 0;
  while (k < key.length) {
    if (p < pattern.length && pattern[p] === "*") {
      star = p++;
      starKey = k;
    } else if (p < pattern.length && pattern[p] === key[k]) {
      p++;
      k++;
    } else if (star !== -1) {
      p = star + 1;
      k = ++starKey;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}

async function resolveToken(token: string, env: Env): Promise<TokenInfo | null> {
  if (env.API_TOKEN && constantTimeEqual(token, env.API_TOKEN)) {
    return { scopes: new Set<Scope>(["read", "write", "alarm", "ws"]), keys: null };
  }
  if (env.API_TOKENS) {
    try {
      const list = JSON.parse(env.API_TOKENS) as Array<{
        tokenSha256?: string;
        scopes?: string[];
        keys?: string[];
      }>;
      if (Array.isArray(list)) {
        const hash = await sha256Hex(token);
        for (const entry of list) {
          if (typeof entry.tokenSha256 !== "string") continue;
          if (!constantTimeEqual(hash, entry.tokenSha256.toLowerCase())) continue;
          const scopes = new Set<Scope>();
          for (const s of entry.scopes ?? []) {
            if (s === "read" || s === "write" || s === "alarm" || s === "ws") scopes.add(s);
          }
          return {
            scopes,
            keys: Array.isArray(entry.keys) ? entry.keys.filter((k) => typeof k === "string") : null,
          };
        }
      }
    } catch {
    }
  }
  return null;
}

function originAllowed(req: Request, env: Env): boolean {
  const raw = (env.ALLOWED_ORIGINS ?? "").trim();
  if (!raw) return true;
  const allowed = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (allowed.includes("*")) return true;
  const origin = req.headers.get("origin");
  if (!origin) return true;
  return allowed.includes(origin);
}

function requiredScope(op: string): Scope {
  if (READ_OPS.has(op)) return "read";
  if (ALARM_OPS.has(op)) return "alarm";
  return "write";
}

function b64urlToBytes(s: string): Uint8Array {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

interface TicketPayload {
  k: string;
  e: number;
  n: string;
  r?: string;
}

async function verifyTicket(
  ticket: string,
  secret: string
): Promise<TicketPayload | null> {
  if (typeof ticket !== "string") return null;
  const parts = ticket.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [payloadB64, sigB64] = parts;

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );

  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      "HMAC",
      cryptoKey,
      b64urlToBytes(sigB64),
      new TextEncoder().encode(payloadB64)
    );
  } catch {
    return null;
  }
  if (!valid) return null;

  let payload: TicketPayload;
  try {
    payload = JSON.parse(
      new TextDecoder().decode(b64urlToBytes(payloadB64))
    ) as TicketPayload;
  } catch {
    return null;
  }
  if (typeof payload.k !== "string") return null;
  if (typeof payload.e !== "number" || payload.e < Date.now()) return null;
  if (payload.e > Date.now() + MAX_TICKET_TTL_MS) return null;
  if (typeof payload.n !== "string" || payload.n.length === 0 || payload.n.length > 200) {
    return null;
  }
  if (payload.r != null && payload.r !== "viewer" && payload.r !== "editor") return null;
  return payload;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/health" || url.pathname === "/version") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        return jsonError(405, "method_not_allowed", "use GET or HEAD");
      }
      if (!originAllowed(req, env)) {
        return jsonError(403, "forbidden", "origin not allowed");
      }
      const payload = url.pathname === "/health"
        ? { ok: true }
        : { name: "do-kit", version: VERSION };
      if (req.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return Response.json(payload);
    }

    if (!originAllowed(req, env)) {
      return jsonError(403, "forbidden", "origin not allowed");
    }

    const wsMatch = url.pathname.match(/^\/ws\/([^/]+)\/?$/);
    if (wsMatch) {
      if (req.method !== "GET") {
        return jsonError(405, "method_not_allowed", "use GET for websocket");
      }
      if (!env.WS_TICKET_SECRET) {
        return jsonError(503, "ws_disabled", "WS_TICKET_SECRET is not set");
      }
      if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return jsonError(426, "upgrade_required", "websocket upgrade required");
      }

      let key: string;
      try {
        key = decodeURIComponent(wsMatch[1]);
      } catch {
        return jsonError(400, "invalid_key", "key is not valid URI encoding");
      }
      if (!KEY_RE.test(key)) {
        return jsonError(400, "invalid_key", "key must match [A-Za-z0-9_.:/-]{1,200}");
      }

      const ticket = url.searchParams.get("ticket") ?? "";
      const payload = await verifyTicket(ticket, env.WS_TICKET_SECRET);
      if (!payload) {
        return jsonError(401, "invalid_ticket", "ticket is invalid or expired");
      }
      if (payload.k !== key) {
        return jsonError(401, "invalid_ticket", "ticket is for another key");
      }

      const headers = new Headers(req.headers);
      headers.set("x-do-role", payload.r === "viewer" ? "viewer" : "editor");
      headers.set("x-do-nonce", payload.n);
      headers.set("x-do-exp", String(payload.e));
      const fwd = new Request(req.url, { method: "GET", headers });

      const stub = env.GENERIC.get(env.GENERIC.idFromName(key));
      return stub.fetch(fwd);
    }

    const m = url.pathname.match(/^\/o\/([^/]+)\/?$/);
    if (!m) {
      return jsonError(404, "not_found", "use POST /o/<key>");
    }
    if (req.method !== "POST") {
      return jsonError(405, "method_not_allowed", "use POST");
    }

    let key: string;
    try {
      key = decodeURIComponent(m[1]);
    } catch {
      return jsonError(400, "invalid_key", "key is not valid URI encoding");
    }
    if (!KEY_RE.test(key)) {
      return jsonError(400, "invalid_key", "key must match [A-Za-z0-9_.:/-]{1,200}");
    }

    const header = req.headers.get("authorization") || "";
    const token = header.replace(/^Bearer\s+/i, "");
    if (!token) {
      return jsonError(401, "unauthorized", "missing token");
    }
    const info = await resolveToken(token, env);
    if (!info) {
      return jsonError(401, "unauthorized", "bad token");
    }
    if (info.keys && !info.keys.some((p) => matchKeyPattern(p, key))) {
      return jsonError(403, "forbidden", "token is not allowed for this key");
    }

    let buf: ArrayBuffer;
    try {
      buf = await req.arrayBuffer();
    } catch {
      return jsonError(400, "invalid", "cannot read body");
    }
    if (buf.byteLength > MAX_BODY_BYTES) {
      return jsonError(413, "payload_too_large", "body too large");
    }

    let body: Record<string, any>;
    try {
      body = JSON.parse(new TextDecoder().decode(buf)) as Record<string, any>;
    } catch {
      return jsonError(400, "invalid", "body must be JSON");
    }
    if (!body || typeof body.op !== "string") {
      return jsonError(400, "invalid", "missing op");
    }
    const scope = requiredScope(body.op);
    if (!info.scopes.has(scope)) {
      return jsonError(403, "forbidden", `token lacks scope: ${scope}`);
    }

    const stub = env.GENERIC.get(env.GENERIC.idFromName(key));
    return stub.fetch(
      new Request(req.url, { method: "POST", headers: req.headers, body: buf })
    );
  },
} satisfies ExportedHandler<Env>;
