export type GatewayError = Error & { code?: string; retryable?: boolean };

export interface Stmt {
  sql?: unknown;
  bind?: unknown;
}

const KB = 1024;
export const LIMITS = {
  body: 256 * KB,
  message: 256 * KB,
  messageHard: 4 * KB * KB + 16 * KB,
  sql: 100 * KB,
  bind: 100,
  stmts: 100,
  queryRows: 1000,
  queryResponse: KB * KB,
  mutationResponse: 512 * KB,
  kvListResponse: KB * KB,
  kvKey: 512,
  kvValue: 128 * KB,
  streamData: 128 * KB,
  snapshot: 4 * KB * KB,
  state: 16 * KB,
  subs: 50,
  connections: 200,
  streamMaxRowsHard: 10_000,
  idemEntries: 200,
};

export const IDEM_TTL_MS = 24 * 60 * 60 * 1000;

const CONTRACT_CODES = new Set([
  "invalid", "unauthorized", "forbidden", "not_found", "conflict",
  "payload_too_large", "rate_limited", "retryable", "internal",
  "method_not_allowed", "invalid_key", "invalid_ticket", "ws_disabled",
  "upgrade_required",
]);

export function bad(code: string, message: string, retryable = false): GatewayError {
  const err = new Error(message) as GatewayError;
  err.code = code;
  err.retryable = retryable;
  return err;
}

export function statusFor(code: string | undefined): number {
  switch (code) {
    case "invalid": return 400;
    case "unauthorized": return 401;
    case "forbidden": return 403;
    case "not_found": return 404;
    case "conflict": return 409;
    case "payload_too_large": return 413;
    case "rate_limited": return 429;
    case "retryable": return 503;
    default: return 500;
  }
}

export function normalizeError(err: unknown): {
  code: string;
  message: string;
  retryable: boolean;
} {
  const e = (err ?? {}) as { code?: unknown; message?: unknown; retryable?: unknown };
  const rawCode = typeof e.code === "string" ? e.code : "";
  const msg = typeof e.message === "string" ? e.message : "";
  if (/attachment/i.test(msg) && /(larger|size|bytes)/i.test(msg)) {
    return { code: "payload_too_large", message: "payload too large", retryable: false };
  }
  if (rawCode && CONTRACT_CODES.has(rawCode)) {
    if (rawCode === "internal") {
      return { code: "internal", message: "internal error", retryable: false };
    }
    return {
      code: rawCode,
      message: msg || rawCode,
      retryable: !!e.retryable,
    };
  }
  return { code: "internal", message: "internal error", retryable: false };
}

export function errorPayload(err: unknown) {
  return { error: normalizeError(err) };
}

const encoder = new TextEncoder();

export function utf8Bytes(s: string): number {
  return encoder.encode(s).byteLength;
}

export function jsonSize(v: unknown): number {
  try {
    const s = JSON.stringify(v);
    return s === undefined ? 0 : utf8Bytes(s);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function decodeBase64Strict(s: unknown): Uint8Array {
  if (typeof s !== "string" || !B64_RE.test(s)) {
    throw bad("invalid", "invalid base64");
  }
  let bin: string;
  try {
    bin = atob(s);
  } catch {
    throw bad("invalid", "invalid base64");
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function fromWire(v: any): any {
  if (v && typeof v === "object" && !Array.isArray(v) &&
      Object.prototype.hasOwnProperty.call(v, "$b64")) {
    return decodeBase64Strict(v.$b64);
  }
  if (Array.isArray(v)) return v.map(fromWire);
  return v;
}

function bytesToB64(bytes: Uint8Array): string {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(
      null,
      Array.from(bytes.subarray(i, Math.min(i + chunk, bytes.length)))
    );
  }
  return btoa(s);
}

export function toWire(v: any): any {
  if (v instanceof ArrayBuffer) v = new Uint8Array(v);
  if (ArrayBuffer.isView(v)) {
    const bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    return { $b64: bytesToB64(bytes) };
  }
  if (Array.isArray(v)) return v.map(toWire);
  if (v && typeof v === "object") {
    if (v instanceof Date) return v.toISOString();
    const o: Record<string, any> = Object.create(null);
    for (const k of Object.keys(v)) {
      Object.defineProperty(o, k, {
        value: toWire(v[k]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return o;
  }
  return v;
}

export function estimateWireBytes(v: any): number {
  if (v == null) return 4;
  if (typeof v === "string") return utf8Bytes(JSON.stringify(v));
  if (typeof v === "number" || typeof v === "boolean") return String(v).length;
  if (v instanceof ArrayBuffer) v = new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return 4 * Math.ceil(v.byteLength / 3) + 12;
  if (Array.isArray(v)) {
    let n = 2;
    for (const item of v) n += estimateWireBytes(item) + 1;
    return n;
  }
  if (typeof v === "object") {
    let n = 2;
    for (const k of Object.keys(v)) {
      n += utf8Bytes(JSON.stringify(k)) + 1 + estimateWireBytes(v[k]) + 1;
    }
    return n;
  }
  return 4;
}

export function canonicalJson(v: any): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(v).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
}

export async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(s));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
