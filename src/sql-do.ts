import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  LIMITS, bad, errorPayload, normalizeError, statusFor, utf8Bytes,
  fromWire, toWire, estimateWireBytes, type Stmt,
} from "./common";

export interface SqlDOEnv {
  ALLOW_DDL?: string;
}

const READ_ONLY_LEADING = new Set(["SELECT", "WITH", "VALUES"]);
const BLOCKED_LEADING = new Set([
  "ATTACH", "DETACH", "PRAGMA", "VACUUM", "REINDEX", "ANALYZE",
  "BEGIN", "COMMIT", "ROLLBACK", "END", "SAVEPOINT", "RELEASE",
]);
const DDL_LEADING = new Set(["CREATE", "ALTER", "DROP"]);
const WRITE_KEYWORDS_RE =
  /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|ANALYZE|TRIGGER|RETURNING|LOAD_EXTENSION)\b|\bREPLACE\s+INTO\b/i;
const INTERNAL_REF_RE =
  /(?:^|[^a-z0-9_])(_stream_cfg|_stream_snap|_stream|_idem|_meta|_nonce|_cf_[a-z0-9_]+|__cf_[a-z0-9_]+|pragma_[a-z0-9_]+)(?=$|[^a-z0-9_])/i;
const WRITE_OPCODES = new Set([
  "OpenWrite", "Clear", "CreateBtree", "Destroy", "DropTable", "DropIndex",
  "DropTrigger", "CreateTable", "CreateIndex", "ParseSchema", "SetCookie",
  "Vacuum", "Attach", "Detach", "VUpdate", "VCreate", "VDestroy",
  "JournalMode", "LoadAnalysis", "Analyze",
]);

function isSingleStatement(sql: string): boolean {
  const n = sql.length;
  let i = 0;
  let inS = false, inD = false, inB = false, inLine = false, inBlock = false;
  while (i < n) {
    const c = sql[i], d = sql[i + 1];
    if (inLine) { if (c === "\n") inLine = false; i++; continue; }
    if (inBlock) {
      if (c === "*" && d === "/") { inBlock = false; i += 2; continue; }
      i++; continue;
    }
    if (inS) {
      if (c === "'") { if (d === "'") { i += 2; continue; } inS = false; }
      i++; continue;
    }
    if (inD) {
      if (c === '"') { if (d === '"') { i += 2; continue; } inD = false; }
      i++; continue;
    }
    if (inB) { if (c === "`") inB = false; i++; continue; }
    if (c === "-" && d === "-") { inLine = true; i += 2; continue; }
    if (c === "/" && d === "*") { inBlock = true; i += 2; continue; }
    if (c === "'") { inS = true; i++; continue; }
    if (c === '"') { inD = true; i++; continue; }
    if (c === "`") { inB = true; i++; continue; }
    if (c === ";") {
      let j = i + 1;
      while (j < n) {
        if (/\s/.test(sql[j])) { j++; continue; }
        if (sql[j] === "-" && sql[j + 1] === "-") {
          const nl = sql.indexOf("\n", j);
          j = nl === -1 ? n : nl + 1;
          continue;
        }
        if (sql[j] === "/" && sql[j + 1] === "*") {
          const end = sql.indexOf("*/", j + 2);
          j = end === -1 ? n : end + 2;
          continue;
        }
        break;
      }
      if (j < n) return false;
    }
    i++;
  }
  return true;
}

function leadingSqlKeyword(sql: string): string {
  let s = sql;
  while (true) {
    s = s.replace(/^\s+/, "");
    if (s.startsWith("--")) {
      const nl = s.indexOf("\n");
      s = nl === -1 ? "" : s.slice(nl + 1);
      continue;
    }
    if (s.startsWith("/*")) {
      const end = s.indexOf("*/");
      s = end === -1 ? "" : s.slice(end + 2);
      continue;
    }
    break;
  }
  const m = s.match(/^([A-Za-z]+)/);
  return (m?.[1] ?? "").toUpperCase();
}

function stripCommentsAndStrings(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i], d = sql[i + 1];
    if (c === "-" && d === "-") {
      const nl = sql.indexOf("\n", i + 2);
      i = nl === -1 ? sql.length : nl + 1;
      out += " ";
      continue;
    }
    if (c === "/" && d === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += " ";
      continue;
    }
    if (c === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      out += " ";
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function stripQuotedIdentifiers(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === '"' || c === "`") {
      const quote = c;
      i++;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      out += " ";
      continue;
    }
    if (c === "[") {
      const end = sql.indexOf("]", i + 1);
      i = end === -1 ? sql.length : end + 1;
      out += " ";
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function assertNoInternalRefs(sql: string): void {
  const stripped = stripCommentsAndStrings(sql);
  if (INTERNAL_REF_RE.test(stripped)) {
    throw bad("forbidden", "access to internal tables is not allowed");
  }
}

// User SQL runs in its own per-key SQLite database, isolated from GenericDO.
export class SqlDO {
  private state: DurableObjectState;
  private env: SqlDOEnv;
  private sql: SqlStorage;

  constructor(state: DurableObjectState, env: SqlDOEnv) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
  }

  private allowDdl(): boolean {
    return this.env.ALLOW_DDL === "1";
  }

  private checkReadOnlyOpcodes(sql: string, bind: any[]): void {
    const explain = this.sql.exec(`EXPLAIN ${sql}`, ...bind);
    try {
      for (const row of explain) {
        const opcode = String((row as any)?.opcode ?? "");
        if (WRITE_OPCODES.has(opcode)) {
          throw bad("forbidden", "query must be read-only");
        }
      }
    } finally {
      explain.close();
    }
  }

  private runStmt(
    stmt: Stmt,
    opts: { maxRows?: number; readOnly: boolean; budget: { remaining: number } }
  ) {
    if (!stmt || typeof stmt.sql !== "string" || !stmt.sql.trim()) {
      throw bad("invalid", "missing sql");
    }
    const sql = stmt.sql;
    if (utf8Bytes(sql) > LIMITS.sql) {
      throw bad("payload_too_large", "sql too long");
    }
    if (!isSingleStatement(sql)) {
      throw bad("invalid", "only one SQL statement is allowed");
    }
    assertNoInternalRefs(sql);
    const kw = leadingSqlKeyword(sql);
    if (BLOCKED_LEADING.has(kw)) {
      throw bad("forbidden", `${kw} is not allowed`);
    }
    if (opts.readOnly) {
      if (!READ_ONLY_LEADING.has(kw)) {
        throw bad("forbidden", "query must be read-only");
      }
      const stripped = stripQuotedIdentifiers(stripCommentsAndStrings(sql));
      if (WRITE_KEYWORDS_RE.test(stripped)) {
        throw bad("forbidden", "query must be read-only");
      }
    } else if (DDL_LEADING.has(kw) && !this.allowDdl()) {
      throw bad("forbidden", "DDL is disabled (set ALLOW_DDL=1 to allow)");
    }
    if (stmt.bind != null && !Array.isArray(stmt.bind)) {
      throw bad("invalid", "bind must be an array");
    }
    const bindRaw = (stmt.bind as unknown[]) ?? [];
    if (bindRaw.length > LIMITS.bind) {
      throw bad("invalid", `too many bind parameters (max ${LIMITS.bind})`);
    }
    const bind = bindRaw.map(fromWire);
    if (opts.readOnly) this.checkReadOnlyOpcodes(sql, bind as any[]);

    const cursor = this.sql.exec(sql, ...(bind as any[]));
    const maxRows = opts.maxRows ?? LIMITS.queryRows;
    const rows: any[] = [];
    let truncated = false;
    let rowsWritten = 0;
    let seen = 0;
    try {
      const iter = cursor[Symbol.iterator]();
      while (true) {
        const next = iter.next();
        if (next.done) break;
        if (seen >= maxRows) { truncated = true; break; }
        const row = next.value as any;
        if (estimateWireBytes(row) > opts.budget.remaining) {
          throw bad("payload_too_large", "response too large");
        }
        const wire = toWire(row);
        const rowBytes = utf8Bytes(JSON.stringify(wire)) + 1;
        if (rowBytes > opts.budget.remaining) {
          throw bad("payload_too_large", "response too large");
        }
        opts.budget.remaining -= rowBytes;
        rows.push(wire);
        seen++;
      }
    } finally {
      rowsWritten = (cursor as { rowsWritten?: number }).rowsWritten ?? 0;
      cursor.close();
    }
    return { rows, rowsWritten, truncated };
  }

  private runAction(body: Record<string, any>): Record<string, any> {
    const action = body.action;
    if (action === "query") {
      let maxRows = LIMITS.queryRows;
      if (body.limit != null) {
        if (!Number.isInteger(body.limit) || body.limit < 1) {
          throw bad("invalid", "limit must be a positive integer");
        }
        maxRows = Math.min(body.limit, LIMITS.queryRows);
      }
      const r = this.runStmt(body as Stmt, {
        maxRows,
        readOnly: true,
        budget: { remaining: LIMITS.queryResponse },
      });
      return { rows: r.rows, truncated: r.truncated };
    }
    if (action === "exec") {
      const budget = { remaining: LIMITS.mutationResponse };
      const r = this.state.storage.transactionSync(() =>
        this.runStmt(body as Stmt, { readOnly: false, budget })
      );
      return { rows: r.rows, rowsWritten: r.rowsWritten, truncated: r.truncated };
    }
    if (action === "tx") {
      if (!Array.isArray(body.stmts) || body.stmts.length === 0) {
        throw bad("invalid", "stmts must be a non-empty array");
      }
      if (body.stmts.length > LIMITS.stmts) {
        throw bad("invalid", `too many statements (max ${LIMITS.stmts})`);
      }
      const budget = { remaining: LIMITS.mutationResponse };
      const results = this.state.storage.transactionSync(() =>
        (body.stmts as Stmt[]).map((s) =>
          this.runStmt(s, { readOnly: false, budget })
        )
      );
      return { results };
    }
    throw bad("invalid", `unknown action: ${String(action)}`);
  }

  async fetch(req: Request): Promise<Response> {
    if (req.method !== "POST") {
      return Response.json(errorPayload(bad("not_found", "not found")), { status: 404 });
    }
    let body: Record<string, any>;
    try {
      body = await req.json() as Record<string, any>;
    } catch {
      return Response.json(errorPayload(bad("invalid", "body must be JSON")), { status: 400 });
    }
    try {
      const payload = this.runAction(body);
      return Response.json(payload, { status: 200 });
    } catch (err) {
      const normalized = normalizeError(err);
      return Response.json({ error: normalized }, { status: statusFor(normalized.code) });
    }
  }
}
