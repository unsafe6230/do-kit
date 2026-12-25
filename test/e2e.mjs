import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { readFileSync } from "node:fs";

function readDevVars() {
  const out = {};
  try {
    const raw = readFileSync(new URL("../.dev.vars", import.meta.url), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!m) continue;
      const v = m[2];
      out[m[1]] = (v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))
        ? v.slice(1, -1)
        : v;
    }
  } catch {}
  return out;
}

const DEV = readDevVars();
const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8787";
const TOKEN = process.env.API_TOKEN ?? DEV.API_TOKEN ?? "dev-secret-token";
const RO_TOKEN = process.env.RO_TOKEN ?? DEV.RO_TOKEN ?? "readonly-token";
const WS_SECRET = process.env.WS_TICKET_SECRET ?? DEV.WS_TICKET_SECRET ?? "dev-ws-ticket-secret";
const ALARM_PORT = Number(process.env.ALARM_PORT ?? 8799);
const ALARM_TOKEN = process.env.ALARM_TOKEN ?? DEV.ALARM_TOKEN ?? "dev-alarm-token";
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MIN ?? DEV.RATE_LIMIT_PER_MIN ?? 120);

async function callRaw(key, payload, { token = TOKEN, headers = {} } = {}) {
  const res = await fetch(`${BASE}/o/${encodeURIComponent(key)}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, text };
}

async function call(key, payload, { token = TOKEN, headers = {} } = {}) {
  const res = await fetch(`${BASE}/o/${encodeURIComponent(key)}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

function mintRawTicket(payload, secret = WS_SECRET) {
  const b64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(b64).digest("base64url");
  return `${b64}.${sig}`;
}

function mintTicket(key, opts = {}) {
  const ttlMs = opts.ttlMs ?? 60_000;
  const payload = {
    k: key,
    e: Date.now() + ttlMs,
    n: opts.nonce ?? crypto.randomUUID(),
    ...(opts.role ? { r: opts.role } : {}),
  };
  return mintRawTicket(payload, opts.secret ?? WS_SECRET);
}

function wsURL(key, ticket) {
  return BASE.replace(/^http/, "ws") + `/ws/${encodeURIComponent(key)}?ticket=${encodeURIComponent(ticket)}`;
}

function openWS(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    const waiters = [];
    let closed = false;

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (waiters.length > 0) waiters.shift().resolve(msg);
      else messages.push(msg);
    });
    ws.addEventListener("open", () => {
      resolve({
        ws,
        next(timeoutMs = 5000) {
          if (messages.length > 0) return Promise.resolve(messages.shift());
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error("ws timeout")), timeoutMs);
            waiters.push({
              resolve(msg) { clearTimeout(timer); res(msg); },
              reject: rej,
            });
          });
        },
        send(obj) { ws.send(JSON.stringify(obj)); },
        close() { try { ws.close(); } catch {} },
      });
    });
    ws.addEventListener("error", () => {
      if (!closed) { closed = true; reject(new Error("ws connect error")); }
    });
  });
}

async function openReady(key, opts = {}) {
  const url = opts.ticket
    ? wsURL(key, opts.ticket)
    : wsURL(key, mintTicket(key, opts));
  const c = await openWS(url);
  const hello = await c.next();
  assert.equal(hello.type, "hello");
  const peers = await c.next();
  assert.equal(peers.type, "peers");
  return { c, hello, peers: peers.peers };
}

async function expectWSRejected(url) {
  try {
    const c = await openWS(url);
    c.close();
  } catch {
    return;
  }
  throw new Error("websocket should have been rejected: " + url);
}

async function expectNoMessage(c, timeoutMs = 300) {
  try {
    const msg = await c.next(timeoutMs);
    throw new Error("unexpected ws message: " + JSON.stringify(msg));
  } catch (err) {
    if (err.message === "ws timeout") return;
    throw err;
  }
}

function startAlarmReceiver() {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      received.push({ headers: req.headers, body: JSON.parse(body || "{}") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  return new Promise((resolve) => {
    server.listen(ALARM_PORT, "127.0.0.1", () => resolve({ server, received }));
  });
}

async function run() {
  const ts = Date.now();

  // CORE-03: dependency guard — workerd 1.20261223.1 embeds SQLite 3.56.0.
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.devDependencies.workerd, "1.20261223.1", "workerd must not be downgraded");
  assert.equal(pkg.overrides.workerd, "1.20261223.1");

  // CORE-15: health/version GET/HEAD only, origin checked when present.
  assert.equal((await fetch(`${BASE}/health`)).status, 200);
  const version = await (await fetch(`${BASE}/version`)).json();
  assert.equal(version.name, "do-kit");
  assert.equal((await fetch(`${BASE}/health`, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${BASE}/version`, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${BASE}/health`, { method: "OPTIONS" })).status, 405);
  assert.equal((await fetch(`${BASE}/health`, { method: "HEAD" })).status, 200);
  assert.equal((await fetch(`${BASE}/version`, { method: "HEAD" })).status, 200);
  assert.equal((await fetch(`${BASE}/health`, { headers: { origin: "http://evil.example" } })).status, 403);
  assert.equal((await fetch(`${BASE}/version`, { headers: { origin: "http://evil.example" } })).status, 403);
  assert.equal((await fetch(`${BASE}/health`, { headers: { origin: "http://127.0.0.1:3001" } })).status, 200);

  const evil = await call("origin:test", { op: "query", sql: "SELECT 1" }, {
    headers: { origin: "http://evil.example" },
  });
  assert.equal(evil.status, 403, "foreign origin must be 403");
  assert.equal(evil.body.error.code, "forbidden");
  const allowedOrigin = await call("origin:test", { op: "query", sql: "SELECT 1" }, {
    headers: { origin: "http://127.0.0.1:3001" },
  });
  assert.equal(allowedOrigin.status, 200, "allowed origin must be 200");

  assert.equal((await call("room:a", { op: "query", sql: "SELECT 1" }, { token: null })).status, 401);
  assert.equal((await call("room:a", { op: "query", sql: "SELECT 1" }, { token: "wrong" })).status, 401);
  const badKey = await call("bad key!", { op: "query", sql: "SELECT 1" });
  assert.equal(badKey.status, 400, "invalid key -> 400");

  const roKey = `ro:${ts}`;
  const roSetup = await call(roKey, {
    op: "tx",
    opId: "ro-setup",
    stmts: [
      { sql: "CREATE TABLE IF NOT EXISTS ro_items (id INTEGER PRIMARY KEY, v TEXT)" },
      { sql: "INSERT INTO ro_items (id, v) VALUES (1, 'a')" },
    ],
  });
  assert.equal(roSetup.status, 200, JSON.stringify(roSetup.body));
  const roQuery = await call(roKey, { op: "query", sql: "SELECT 1 AS x" }, { token: RO_TOKEN });
  assert.equal(roQuery.status, 200, JSON.stringify(roQuery.body));
  const roSelect = await call(roKey, { op: "query", sql: "SELECT COUNT(*) AS n FROM ro_items" }, { token: RO_TOKEN });
  assert.equal(roSelect.status, 200);
  assert.equal(roSelect.body.rows[0].n, 1);
  const roExpr = await call(roKey, {
    op: "query",
    sql: "SELECT CASE WHEN 1 THEN replace('abc', 'a', 'x') END AS v",
  }, { token: RO_TOKEN });
  assert.equal(roExpr.status, 200, JSON.stringify(roExpr.body));
  assert.equal(roExpr.body.rows[0].v, "xbc");
  const roWriteSqls = [
    "INSERT INTO ro_items (id, v) VALUES (2, 'x')",
    "INSERT INTO ro_items (id, v) VALUES (2, 'x') RETURNING id",
    "UPDATE ro_items SET v = 'x' WHERE id = 1",
    "DELETE FROM ro_items WHERE id = 1",
    "REPLACE INTO ro_items (id, v) VALUES (1, 'r')",
    "CREATE TABLE ro_x (x)",
    "ALTER TABLE ro_items ADD z TEXT",
    "DROP TABLE ro_items",
    "WITH x AS (SELECT 1) INSERT INTO ro_items (id, v) SELECT 2, 'w'",
    "ATTACH DATABASE ':memory:' AS extra",
    "DETACH DATABASE main",
    "PRAGMA table_info(ro_items)",
  ];
  for (const sql of roWriteSqls) {
    const r = await call(roKey, { op: "query", sql }, { token: RO_TOKEN });
    assert.equal(r.status, 403, `read-only query must reject: ${sql} -> ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error.code, "forbidden");
  }
  const roCntAfter = await call(roKey, { op: "query", sql: "SELECT COUNT(*) AS n FROM ro_items" }, { token: TOKEN });
  assert.equal(roCntAfter.body.rows[0].n, 1, "read-only query writes must not mutate data");
  const roExec = await call(roKey, { op: "exec", opId: "e1", sql: "CREATE TABLE IF NOT EXISTS t (x)" }, { token: RO_TOKEN });
  assert.equal(roExec.status, 403);
  assert.equal(roExec.body.error.code, "forbidden");
  const roKv = await call(roKey, { op: "kv.put", key: "a", value: 1 }, { token: RO_TOKEN });
  assert.equal(roKv.status, 403);
  const roAlarm = await call(roKey, { op: "alarm.set", at: Date.now() + 1000 }, { token: RO_TOKEN });
  assert.equal(roAlarm.status, 403);
  const roWrongKey = await call(`other:${ts}`, { op: "query", sql: "SELECT 1" }, { token: RO_TOKEN });
  assert.equal(roWrongKey.status, 403, "token with ro:* key pattern rejected on other keys");

  const key = `room:e2e-${ts}`;
  const setup = await call(key, {
    op: "tx",
    opId: "setup",
    stmts: [
      { sql: "CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, v TEXT)" },
      { sql: "INSERT INTO items (id, v) VALUES (?, ?)", bind: [1, "a"] },
    ],
  });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  assert.equal(setup.body.results.length, 2);
  const setupAgain = await call(key, {
    op: "tx",
    opId: "setup",
    stmts: [
      { sql: "CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, v TEXT)" },
      { sql: "INSERT INTO items (id, v) VALUES (?, ?)", bind: [1, "a"] },
    ],
  });
  assert.equal(setupAgain.status, 200);
  assert.equal(setupAgain.body.rev, setup.body.rev, "same opId -> same response (not re-executed)");
  const cnt = await call(key, { op: "query", sql: "SELECT COUNT(*) AS n FROM items" });
  assert.equal(cnt.body.rows[0].n, 1);

  const setupConflict = await call(key, {
    op: "tx",
    opId: "setup",
    stmts: [{ sql: "SELECT 1" }],
  });
  assert.equal(setupConflict.status, 409, JSON.stringify(setupConflict.body));
  assert.equal(setupConflict.body.error.code, "conflict");

  const noOpId = await call(key, { op: "exec", sql: "INSERT INTO items (id, v) VALUES (2, 'b')" });
  assert.equal(noOpId.status, 400);

  // CORE-04: idempotency replays do not emit duplicate change frames.
  const idemChangeKey = `idemchange:${ts}`;
  const iw = await openReady(idemChangeKey);
  const oneOp = { op: "exec", opId: "once", sql: "SELECT 1 AS v" };
  const fresh = await call(idemChangeKey, oneOp);
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  const freshChange = await iw.c.next();
  assert.equal(freshChange.type, "change");
  assert.equal(freshChange.op, "exec");
  assert.equal(freshChange.rev, fresh.body.rev);
  assert.equal(freshChange.body.opId, "once");
  const freshReplay = await call(idemChangeKey, oneOp);
  assert.equal(freshReplay.status, 200);
  assert.equal(freshReplay.body.rev, fresh.body.rev);
  await expectNoMessage(iw.c, 300);
  iw.c.close();

  // CORE-02: user SQL cannot read or mutate any gateway internal table.
  const secKey = `sec:${ts}`;
  await call(secKey, { op: "exec", opId: "sec-init", sql: "CREATE TABLE IF NOT EXISTS s (id INTEGER PRIMARY KEY, v TEXT)" });
  const internalTables = ["_idem", "_meta", "_nonce", "_stream", "_stream_snap", "_stream_cfg", "_cf_KV", "__cf_KV"];
  for (const [i, name] of internalTables.entries()) {
    const q = await call(secKey, { op: "query", sql: `SELECT * FROM ${name}` });
    assert.equal(q.status, 403, `query must reject ${name}: ${JSON.stringify(q.body)}`);
    assert.equal(q.body.error.code, "forbidden");
    const e = await call(secKey, { op: "exec", opId: `sec-e-${i}`, sql: `DELETE FROM ${name}` });
    assert.equal(e.status, 403, `exec must reject ${name}`);
    assert.equal(e.body.error.code, "forbidden");
    const t = await call(secKey, { op: "tx", opId: `sec-t-${i}`, stmts: [{ sql: `UPDATE ${name} SET v = 0` }] });
    assert.equal(t.status, 403, `tx must reject ${name}`);
    assert.equal(t.body.error.code, "forbidden");
  }
  for (const [i, sql] of [
    "INSERT INTO _meta (k, v) VALUES ('x', 1)",
    "UPDATE _meta SET v = 0 WHERE k LIKE 'rl:%'",
    "DELETE FROM _nonce",
    "DROP TABLE _idem",
  ].entries()) {
    const r = await call(secKey, { op: "exec", opId: `sec-extra-${i}`, sql });
    assert.equal(r.status, 403, `internal mutation must be rejected: ${sql}`);
    assert.equal(r.body.error.code, "forbidden");
  }

  const rollback = await call(key, {
    op: "tx",
    opId: "rollback",
    stmts: [
      { sql: "INSERT INTO items (id, v) VALUES (2, 'b')" },
      { sql: "INSERT INTO items (id, v) VALUES (1, 'dup')" },
    ],
  });
  assert.equal(rollback.status, 500);
  const cntAfter = await call(key, { op: "query", sql: "SELECT COUNT(*) AS n FROM items" });
  assert.equal(cntAfter.body.rows[0].n, 1, "failed tx must roll back");

  const ins = await call(key, {
    op: "exec",
    opId: "ins3",
    sql: "INSERT INTO items (id, v) VALUES (3, 'c'), (4, 'd')",
  });
  assert.equal(ins.status, 200);
  const bindConflict = await call(key, {
    op: "exec",
    opId: "ins3",
    sql: "INSERT INTO items (id, v) VALUES (?, ?)",
    bind: [9, "z"],
  });
  assert.equal(bindConflict.status, 409);
  assert.equal(bindConflict.body.error.code, "conflict");
  const cntAfterConflict = await call(key, { op: "query", sql: "SELECT COUNT(*) AS n FROM items" });
  assert.equal(cntAfterConflict.body.rows[0].n, 3, "conflicting opId must not execute");
  const limited = await call(key, { op: "query", sql: "SELECT id FROM items ORDER BY id", limit: 2 });
  assert.equal(limited.body.rows.length, 2);
  assert.equal(limited.body.truncated, true);

  assert.equal((await call(key, { op: "query", sql: "SELECT 1; SELECT 2" })).status, 400, "multi statement rejected");
  assert.equal((await call(key, { op: "query", sql: "SELECT ?", bind: "not-array" })).status, 400);
  const attach = await call(key, { op: "query", sql: "ATTACH DATABASE ':memory:' AS x" });
  assert.equal(attach.status, 403, "ATTACH always rejected");
  assert.equal(attach.body.error.code, "forbidden");
  const manyBind = await call(key, { op: "query", sql: "SELECT 1", bind: Array(101).fill(1) });
  assert.equal(manyBind.status, 400);
  const manyStmts = await call(key, {
    op: "tx",
    opId: "many",
    stmts: Array(101).fill({ sql: "SELECT 1" }),
  });
  assert.equal(manyStmts.status, 400);

  // CORE-05: bounded query materialization, response caps, tx rollback.
  const dosKey = `dos:${ts}`;
  const recur = await call(dosKey, {
    op: "query",
    limit: 1,
    sql: "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 200000) SELECT x FROM cnt",
  });
  assert.equal(recur.status, 200, JSON.stringify(recur.body));
  assert.equal(recur.body.rows.length, 1);
  assert.equal(recur.body.truncated, true);
  const zb = await callRaw(dosKey, { op: "query", limit: 1, sql: "SELECT zeroblob(2000000) AS b" });
  assert.equal(zb.status, 413);
  assert.equal(JSON.parse(zb.text).error.code, "payload_too_large");
  assert.ok(zb.text.length < 4096, "zeroblob must be rejected before base64 serialization");
  await call(dosKey, { op: "exec", opId: "dos-init", sql: "CREATE TABLE IF NOT EXISTS dos_items (id INTEGER PRIMARY KEY, v TEXT)" });
  const dosBigTx = await call(dosKey, {
    op: "tx",
    opId: "dos-big",
    stmts: [
      { sql: "INSERT INTO dos_items (id, v) VALUES (1, 'x')" },
      { sql: "SELECT zeroblob(600000) AS b" },
    ],
  });
  assert.equal(dosBigTx.status, 413, JSON.stringify(dosBigTx.body));
  assert.equal(dosBigTx.body.error.code, "payload_too_large");
  const dosCnt = await call(dosKey, { op: "query", sql: "SELECT COUNT(*) AS n FROM dos_items" });
  assert.equal(dosCnt.body.rows[0].n, 0, "oversized tx response must roll back writes");
  const kvListCapKey = `kvlistcap:${ts}`;
  for (let i = 0; i < 12; i++) {
    const r = await call(kvListCapKey, { op: "kv.put", key: `k:${String(i).padStart(2, "0")}`, value: "x".repeat(100000) });
    assert.equal(r.status, 200);
  }
  const listCap = await call(kvListCapKey, { op: "kv.list", prefix: "k:" });
  assert.equal(listCap.status, 413);
  assert.equal(listCap.body.error.code, "payload_too_large");

  // CORE-06: UTF-8 byte limits.
  const bytesKey = `bytes:${ts}`;
  assert.equal((await call(bytesKey, { op: "kv.put", key: "exact", value: "a".repeat(128 * 1024 - 2) })).status, 200);
  assert.equal((await call(bytesKey, { op: "kv.put", key: "over", value: "a".repeat(128 * 1024 - 1) })).status, 413);
  assert.equal((await call(bytesKey, { op: "kv.put", key: "euro-ok", value: "€".repeat(43690) })).status, 200);
  const euroOver = await call(bytesKey, { op: "kv.put", key: "euro-over", value: "€".repeat(80000) });
  assert.equal(euroOver.status, 413);
  assert.equal(euroOver.body.error.code, "payload_too_large");
  const euroGet = await call(bytesKey, { op: "kv.get", key: "euro-over" });
  assert.equal(euroGet.body.found, false, "oversized multibyte kv.put must not mutate");
  const bw = await openReady(bytesKey);
  bw.c.send({ op: "pub", reqId: "bigraw", channel: "ch:b", data: "€".repeat(120000) });
  const bigRawRes = await bw.c.next();
  assert.equal(bigRawRes.type, "res");
  assert.equal(bigRawRes.reqId, "bigraw");
  assert.equal(bigRawRes.ok, false);
  assert.equal(bigRawRes.error.code, "payload_too_large");
  bw.c.send({ op: "pub", reqId: "bigdata", channel: "ch:b", data: "€".repeat(44000) });
  const bigDataRes = await bw.c.next();
  assert.equal(bigDataRes.reqId, "bigdata");
  assert.equal(bigDataRes.error.code, "payload_too_large");
  bw.c.send({ op: "state.set", reqId: "bigstate", data: "€".repeat(10000) });
  const bigState = await bw.c.next();
  assert.equal(bigState.reqId, "bigstate");
  assert.equal(bigState.ok, false);
  assert.equal(bigState.error.code, "payload_too_large");
  bw.c.send({ op: "state.set", reqId: "nearstate", data: "a".repeat(16380) });
  const nearState = await bw.c.next();
  assert.equal(nearState.reqId, "nearstate");
  assert.equal(nearState.ok, false);
  assert.equal(nearState.error.code, "payload_too_large");
  bw.c.send({ op: "stream.snapshot", reqId: "bigsnap", channel: "snap:ch", data: "€".repeat(1398200), upTo: 0 });
  const bigSnap = await bw.c.next();
  assert.equal(bigSnap.reqId, "bigsnap");
  assert.equal(bigSnap.ok, false);
  assert.equal(bigSnap.error.code, "payload_too_large");
  // CORE-11: snapshot frames above messageBytes are accepted up to snapshotBytes.
  bw.c.send({ op: "stream.snapshot", reqId: "oksnap", channel: "snap:ch", data: "s".repeat(300000), upTo: 0 });
  const okSnap = await bw.c.next();
  assert.equal(okSnap.reqId, "oksnap");
  assert.equal(okSnap.ok, true, JSON.stringify(okSnap));
  assert.equal(okSnap.data.upTo, 0);
  assert.equal(typeof okSnap.data.rev, "number");
  bw.c.send({ op: "stream.read", reqId: "readsnap", channel: "snap:ch" });
  const readSnap = await bw.c.next();
  assert.equal(readSnap.reqId, "readsnap");
  assert.equal(readSnap.data.snapshot.length, 300000);
  bw.c.close();

  // CORE-08: validation and generic internal errors.
  const errKey = `err:${ts}`;
  const badSql = await call(errKey, { op: "query", sql: "SELECT * FROM no_such_table" });
  assert.equal(badSql.status, 500);
  assert.equal(typeof badSql.body.error.code, "string");
  assert.equal(badSql.body.error.code, "internal");
  assert.ok(!/no such|sqlite|table/i.test(badSql.body.error.message), JSON.stringify(badSql.body));
  const badB64 = await call(errKey, { op: "query", sql: "SELECT ?", bind: [{ $b64: "!!!" }] });
  assert.equal(badB64.status, 400);
  assert.equal(typeof badB64.body.error.code, "string");
  assert.equal(badB64.body.error.code, "invalid");
  const badB64Type = await call(errKey, { op: "query", sql: "SELECT ?", bind: [{ $b64: 123 }] });
  assert.equal(badB64Type.status, 400);
  assert.equal(badB64Type.body.error.code, "invalid");
  const emptyB64 = await call(errKey, { op: "query", sql: "SELECT length(?) AS n", bind: [{ $b64: "" }] });
  assert.equal(emptyB64.status, 200);
  assert.equal(emptyB64.body.rows[0].n, 0);
  const missingVal = await call(errKey, { op: "kv.put", key: "missing" });
  assert.equal(missingVal.status, 400);
  assert.equal(missingVal.body.error.code, "invalid");
  const nullVal = await call(errKey, { op: "kv.put", key: "nullval", value: null });
  assert.equal(nullVal.status, 200);
  const nullGet = await call(errKey, { op: "kv.get", key: "nullval" });
  assert.equal(nullGet.body.found, true);
  assert.equal(nullGet.body.value, null);
  const badKvB64 = await call(errKey, { op: "kv.put", key: "badb64", value: { $b64: "!!!" } });
  assert.equal(badKvB64.status, 400);
  assert.equal(badKvB64.body.error.code, "invalid");

  const kvKey = `kv:${ts}`;
  assert.equal((await call(kvKey, { op: "kv.put", key: "f:name", value: { value: "Alice", by: "u1" } })).status, 200);
  const kvGet = await call(kvKey, { op: "kv.get", key: "f:name" });
  assert.deepEqual(kvGet.body, { found: true, value: { value: "Alice", by: "u1" } });
  await call(kvKey, { op: "kv.put", key: "f:email", value: "a@b.c" });
  const kvList = await call(kvKey, { op: "kv.list", prefix: "f:" });
  assert.equal(kvList.body.entries.length, 2);
  const kvListPrefix = await call(kvKey, { op: "kv.list", prefix: "€".repeat(200) });
  assert.equal(kvListPrefix.status, 400);
  assert.equal(kvListPrefix.body.error.code, "invalid");
  assert.equal((await call(kvKey, { op: "kv.delete", key: "f:email" })).status, 200);
  const kvAfter = await call(kvKey, { op: "kv.list", prefix: "f:" });
  assert.equal(kvAfter.body.entries.length, 1);
  const tooBig = await call(kvKey, { op: "kv.put", key: "big", value: "x".repeat(140 * 1024) });
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.body.error.code, "payload_too_large");
  assert.equal((await call(kvKey, { op: "kv.put", key: "bad key!", value: 1 })).status, 400);

  const huge = await fetch(`${BASE}/o/huge:${ts}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ op: "query", sql: "SELECT 1", pad: "x".repeat(300 * 1024) }),
  });
  assert.equal(huge.status, 413);

  const rlKey = `rl:${ts}`;
  const msToNextMinute = 60_000 - (Date.now() % 60_000);
  if (msToNextMinute < 5_000) await new Promise((resolve) => setTimeout(resolve, msToNextMinute + 100));
  let limitedStatus = 0;
  let limitedBody = null;
  for (let i = 0; i < RATE_LIMIT * 2 + 10; i++) {
    const r = await call(rlKey, { op: "query", sql: "SELECT 1" });
    if (r.status === 429) { limitedStatus = 429; limitedBody = r.body; break; }
  }
  assert.equal(limitedStatus, 429, "must hit rate limit");
  assert.equal(limitedBody.error.code, "rate_limited");
  assert.equal(limitedBody.error.retryable, true);
  const limitedBucket = Math.floor(Date.now() / 60000);
  const sameBucket = () => Math.floor(Date.now() / 60000) === limitedBucket;
  const rlReadMeta = await call(rlKey, { op: "query", sql: "SELECT * FROM _meta" });
  assert.ok(rlReadMeta.status === 429 || rlReadMeta.status === 403);
  const rlReset = await call(rlKey, { op: "exec", opId: "rl-reset", sql: "UPDATE _meta SET v = 0 WHERE k LIKE 'rl:%'" });
  assert.ok(rlReset.status === 429 || rlReset.status === 403);
  if (sameBucket()) {
    assert.equal(rlReset.status, 429);
    assert.equal((await call(rlKey, { op: "query", sql: "SELECT 1" })).status, 429, "SQL must not reset rate limit");
  }

  const wsKey = `ws:${ts}`;
  await expectWSRejected(wsURL(wsKey, mintTicket(wsKey, { secret: "wrong-secret" })));
  await expectWSRejected(wsURL(wsKey, mintTicket(wsKey, { ttlMs: -1000 })));
  await expectWSRejected(wsURL(wsKey, mintTicket(wsKey, { ttlMs: 16 * 60 * 1000 })));
  await expectWSRejected(wsURL(wsKey, mintRawTicket({ k: wsKey, e: Date.now() + 10000 })));
  await expectWSRejected(wsURL(wsKey, mintTicket(`other:${ts}`)));
  const extraDot = mintTicket(wsKey);
  await expectWSRejected(wsURL(wsKey, extraDot + ".extra"));
  await expectWSRejected(wsURL(wsKey, "." + extraDot));
  await expectWSRejected(wsURL(wsKey, extraDot + "."));
  await expectWSRejected(wsURL(wsKey, extraDot.replace(".", "..")));

  const replayTicket = mintTicket(wsKey);
  const first = await openReady(wsKey, { ticket: replayTicket });
  const nonceDel = await call(wsKey, { op: "exec", opId: "del-nonce", sql: "DELETE FROM _nonce" });
  assert.equal(nonceDel.status, 403);
  assert.equal(nonceDel.body.error.code, "forbidden");
  const nonceSel = await call(wsKey, { op: "query", sql: "SELECT * FROM _nonce" });
  assert.equal(nonceSel.status, 403);
  await expectWSRejected(wsURL(wsKey, replayTicket));
  first.c.close();

  const a = await openReady(wsKey);
  const b = await openReady(wsKey);
  assert.ok(Array.isArray(b.peers));

  a.c.send({ op: "state.set", reqId: "st1", data: { name: "Ana", color: "#e11d48" } });
  const stRes = await a.c.next();
  assert.equal(stRes.type, "res");
  assert.equal(stRes.reqId, "st1");
  assert.equal(stRes.ok, true);
  const aId = stRes.data.id;

  const stateB = await b.c.next();
  assert.equal(stateB.type, "state");
  assert.equal(stateB.id, aId);
  assert.equal(stateB.data.name, "Ana");

  const cSock = await openReady(wsKey);
  const peerA = cSock.peers.find((p) => p.id === aId);
  assert.ok(peerA, "peer A must be in peers list");
  assert.equal(peerA.state.name, "Ana");

  b.c.send({ op: "query", reqId: "q1", sql: "SELECT ? AS v", bind: [7] });
  const qRes = await b.c.next();
  assert.equal(qRes.type, "res");
  assert.equal(qRes.reqId, "q1");
  assert.equal(qRes.ok, true);
  assert.equal(qRes.data.rows[0].v, 7);

  a.c.close();
  const leaveB = await b.c.next();
  assert.equal(leaveB.type, "state-leave");
  assert.equal(leaveB.id, aId);

  const v = await openReady(wsKey, { role: "viewer" });
  v.c.send({ op: "query", reqId: "vq", sql: "SELECT 1 AS x" });
  const vq = await v.c.next();
  assert.equal(vq.ok, true);
  const viewerWriteSqls = [
    "INSERT INTO items (id, v) VALUES (99, 'w')",
    "INSERT INTO items (id, v) VALUES (99, 'w') RETURNING id",
    "UPDATE items SET v = 'w' WHERE id = 1",
    "DELETE FROM items WHERE id = 1",
    "REPLACE INTO items (id, v) VALUES (1, 'r')",
    "CREATE TABLE viewer_x (x)",
    "DROP TABLE items",
    "ALTER TABLE items ADD z TEXT",
    "WITH x AS (SELECT 1) INSERT INTO items (id, v) SELECT 99, 'w'",
  ];
  for (const [i, sql] of viewerWriteSqls.entries()) {
    v.c.send({ op: "query", reqId: `vwq-${i}`, sql });
    const r = await v.c.next();
    assert.equal(r.reqId, `vwq-${i}`);
    assert.equal(r.ok, false, `viewer query must reject: ${sql}`);
    assert.equal(r.error.code, "forbidden");
  }
  v.c.send({ op: "kv.put", reqId: "vw", key: "x", value: 1 });
  const vw = await v.c.next();
  assert.equal(vw.ok, false);
  assert.equal(vw.error.code, "forbidden");
  v.c.send({ op: "pub", reqId: "vp", channel: "ch:v", data: 1 });
  const vp = await v.c.next();
  assert.equal(vp.ok, false);
  assert.equal(vp.error.code, "forbidden");
  v.c.send({ op: "state.set", reqId: "vs", data: { name: "Viewer" } });
  const vs = await v.c.next();
  assert.equal(vs.ok, true);
  v.c.send({ op: "stream.config", reqId: "vc", channel: "ch:v", maxRows: 5 });
  const vc = await v.c.next();
  assert.equal(vc.ok, false);
  assert.equal(vc.error.code, "forbidden");
  v.c.close();
  b.c.close();
  cSock.c.close();

  const stKey = `stream:${ts}`;
  const sA = await openReady(stKey);
  const sB = await openReady(stKey);
  const ch = "chat:1";

  sA.c.send({ op: "sub", reqId: "subA", channel: ch });
  const subResA = await sA.c.next();
  assert.equal(subResA.type, "res");
  assert.equal(subResA.reqId, "subA");
  assert.equal(subResA.ok, true);
  const logA = await sA.c.next();
  assert.equal(logA.type, "log");
  assert.equal(logA.channel, ch);
  assert.equal(logA.snapshot, null);
  assert.deepEqual(logA.entries, []);
  assert.equal(logA.lastSeq, 0);

  sA.c.send({ op: "pub", reqId: "p1", channel: ch, data: { n: 1 }, persist: true });
  const evA1 = await sA.c.next();
  assert.equal(evA1.type, "event");
  assert.equal(evA1.channel, ch);
  assert.equal(evA1.seq, 1);
  assert.deepEqual(evA1.data, { n: 1 });
  const pRes1 = await sA.c.next();
  assert.equal(pRes1.type, "res");
  assert.equal(pRes1.reqId, "p1");
  assert.equal(pRes1.data.seq, 1);
  sB.c.send({ op: "sub", reqId: "subB", channel: ch });
  const subResB = await sB.c.next();
  assert.equal(subResB.type, "res");
  assert.equal(subResB.reqId, "subB");
  const logB = await sB.c.next();
  assert.equal(logB.type, "log");
  assert.equal(logB.entries.length, 1);
  assert.equal(logB.entries[0].seq, 1);
  assert.deepEqual(logB.entries[0].data, { n: 1 });
  assert.equal(logB.lastSeq, 1);

  sB.c.send({ op: "pub", reqId: "p2", channel: ch, data: { n: 2 }, persist: true });
  const bEv = await sB.c.next();
  assert.equal(bEv.type, "event");
  assert.equal(bEv.seq, 2);
  const bPubRes = await sB.c.next();
  assert.equal(bPubRes.type, "res");
  assert.equal(bPubRes.reqId, "p2");
  const aEv2 = await sA.c.next();
  assert.equal(aEv2.type, "event");
  assert.equal(aEv2.seq, 2);

  sA.c.send({ op: "pub", reqId: "p3", channel: ch, data: { n: 3 } });
  const evA3 = await sA.c.next();
  assert.equal(evA3.type, "event");
  assert.ok(!("seq" in evA3) || evA3.seq == null);
  const pRes3 = await sA.c.next();
  assert.equal(pRes3.reqId, "p3");
  const evB3 = await sB.c.next();
  assert.equal(evB3.type, "event");
  assert.deepEqual(evB3.data, { n: 3 });

  sB.c.send({ op: "stream.read", reqId: "r1", channel: ch, since: 1 });
  const read1 = await sB.c.next();
  assert.equal(read1.type, "res");
  assert.equal(read1.reqId, "r1");
  assert.equal(read1.data.snapshot, null);
  assert.deepEqual(read1.data.entries.map((e) => e.seq), [2]);
  assert.equal(read1.data.lastSeq, 2);

  sB.c.send({ op: "unsub", reqId: "ub", channel: ch });
  const ubRes = await sB.c.next();
  assert.equal(ubRes.type, "res");
  sA.c.send({ op: "pub", reqId: "p4", channel: ch, data: { n: 4 }, persist: true });
  const evA4 = await sA.c.next();
  assert.equal(evA4.seq, 3);
  await sA.c.next(); // res p4
  sB.c.send({ op: "stream.read", reqId: "r2", channel: ch, since: 0 });
  const read2 = await sB.c.next();
  assert.equal(read2.type, "res", "B must not receive events after unsub");
  assert.equal(read2.reqId, "r2");
  assert.deepEqual(read2.data.entries.map((e) => e.seq), [1, 2, 3]);

  for (const sql of ["SELECT * FROM _stream", "SELECT * FROM _stream_snap", "SELECT * FROM _stream_cfg"]) {
    const r = await call(stKey, { op: "query", sql });
    assert.equal(r.status, 403, `stream internal table must be inaccessible: ${sql}`);
    assert.equal(r.body.error.code, "forbidden");
  }
  for (const [i, sql] of [
    "DELETE FROM _stream",
    "UPDATE _stream_snap SET up_to = 0",
    "DROP TABLE _stream_cfg",
  ].entries()) {
    const r = await call(stKey, { op: "exec", opId: `stream-int-${i}`, sql });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "forbidden");
  }

  sA.c.send({ op: "stream.config", reqId: "cfg", channel: ch, maxRows: 4 });
  const cfgRes = await sA.c.next();
  assert.equal(cfgRes.type, "res");
  assert.equal(cfgRes.ok, true);
  assert.equal(cfgRes.data.maxRows, 4);
  assert.equal(typeof cfgRes.data.rev, "number");

  sA.c.send({ op: "pub", reqId: "p5", channel: ch, data: { n: 5 }, persist: true });
  const ev5 = await sA.c.next();
  assert.equal(ev5.seq, 4);
  const res5 = await sA.c.next();
  assert.equal(res5.reqId, "p5");
  assert.equal(res5.data.rev, cfgRes.data.rev + 1, "stream.config must bump rev");
  const compactReq = await sA.c.next();
  assert.equal(compactReq.type, "stream.compact-request");
  assert.equal(compactReq.channel, ch);

  sA.c.send({
    op: "stream.snapshot",
    reqId: "snap1",
    channel: ch,
    data: { full: true, through: 4 },
    upTo: 4,
  });
  const compactedMsg = await sA.c.next(); // broadcast to subscriber (A is also a subscriber)
  assert.equal(compactedMsg.type, "stream.compacted");
  assert.equal(compactedMsg.channel, ch);
  assert.equal(compactedMsg.upTo, 4);
  const snapRes = await sA.c.next();
  assert.equal(snapRes.type, "res");
  assert.equal(snapRes.ok, true);
  assert.equal(snapRes.data.upTo, 4);

  sA.c.send({ op: "pub", reqId: "p6", channel: ch, data: { n: 6 }, persist: true });
  const ev6 = await sA.c.next();
  assert.equal(ev6.type, "event");
  assert.equal(ev6.seq, 5, "seq must not reset after compaction");
  await sA.c.next(); // res p6

  sB.c.send({ op: "sub", reqId: "subB2", channel: ch });
  const subResB2 = await sB.c.next();
  assert.equal(subResB2.type, "res");
  assert.equal(subResB2.reqId, "subB2");
  const logB2 = await sB.c.next();
  assert.equal(logB2.type, "log");
  assert.deepEqual(logB2.snapshot, { full: true, through: 4 });
  assert.deepEqual(logB2.entries.map((e) => e.seq), [5]);
  assert.equal(logB2.lastSeq, 5);

  sA.c.send({ op: "stream.snapshot", reqId: "snapOld", channel: ch, data: { x: 1 }, upTo: 2 });
  const oldSnap = await sA.c.next();
  assert.equal(oldSnap.type, "res");
  assert.equal(oldSnap.ok, false);
  assert.equal(oldSnap.error.code, "conflict");

  sA.c.send({ op: "stream.config", reqId: "cfgBad", channel: ch, maxRows: 10001 });
  const badCfg = await sA.c.next();
  assert.equal(badCfg.ok, false);
  assert.equal(badCfg.error.code, "invalid");

  sA.c.close();
  sB.c.close();

  const changeKey = `change:${ts}`;
  const watcher = await openReady(changeKey);
  const viewerWatcher = await openReady(changeKey, { role: "viewer" });
  const put = await call(changeKey, { op: "kv.put", key: "hello", value: "world" });
  assert.equal(put.status, 200);
  const ch1 = await watcher.c.next();
  assert.equal(ch1.type, "change");
  assert.equal(ch1.key, changeKey);
  assert.equal(ch1.op, "kv.put");
  assert.equal(ch1.rev, put.body.rev);
  assert.equal(ch1.body.key, "hello");
  assert.equal(ch1.body.value, "world");
  const vch1 = await viewerWatcher.c.next();
  assert.equal(vch1.type, "change");
  assert.equal(vch1.key, changeKey);
  assert.equal(vch1.op, "kv.put");
  assert.equal(vch1.rev, put.body.rev);
  assert.ok(!("body" in vch1), "viewer change events must be metadata-only");
  // CORE-12: alarm mutations bump rev inside transaction and broadcast it.
  const alarmAt = Date.now() + 3600000;
  const setChangeAlarm = await call(changeKey, { op: "alarm.set", at: alarmAt });
  assert.equal(setChangeAlarm.status, 200, JSON.stringify(setChangeAlarm.body));
  assert.equal(typeof setChangeAlarm.body.rev, "number");
  assert.ok(setChangeAlarm.body.rev > put.body.rev);
  const chAlarmSet = await watcher.c.next();
  assert.equal(chAlarmSet.type, "change");
  assert.equal(chAlarmSet.op, "alarm.set");
  assert.equal(chAlarmSet.rev, setChangeAlarm.body.rev);
  assert.equal(chAlarmSet.body.at, alarmAt);
  const vchAlarmSet = await viewerWatcher.c.next();
  assert.equal(vchAlarmSet.op, "alarm.set");
  assert.equal(vchAlarmSet.rev, setChangeAlarm.body.rev);
  assert.ok(!("body" in vchAlarmSet));
  const delChangeAlarm = await call(changeKey, { op: "alarm.delete" });
  assert.equal(delChangeAlarm.status, 200);
  assert.equal(delChangeAlarm.body.rev, setChangeAlarm.body.rev + 1);
  const chAlarmDel = await watcher.c.next();
  assert.equal(chAlarmDel.op, "alarm.delete");
  assert.equal(chAlarmDel.rev, delChangeAlarm.body.rev);
  const vchAlarmDel = await viewerWatcher.c.next();
  assert.equal(vchAlarmDel.op, "alarm.delete");
  assert.equal(vchAlarmDel.rev, delChangeAlarm.body.rev);
  assert.ok(!("body" in vchAlarmDel));

  // CORE-13: own __proto__ keys round-trip without prototype pollution.
  const protoKey = `proto:${ts}`;
  const protoVal = JSON.parse('{"__proto__":{"polluted":true},"safe":1}');
  assert.equal((await call(protoKey, { op: "kv.put", key: "p", value: protoVal })).status, 200);
  const pget = await call(protoKey, { op: "kv.get", key: "p" });
  assert.equal(pget.body.found, true);
  assert.equal(Object.prototype.hasOwnProperty.call(pget.body.value, "__proto__"), true);
  assert.deepEqual(Object.getOwnPropertyDescriptor(pget.body.value, "__proto__").value, { polluted: true });
  assert.equal(pget.body.value.safe, 1);
  const plist = await call(protoKey, { op: "kv.list", prefix: "" });
  const pentry = plist.body.entries.find((e) => e.key === "p");
  assert.ok(Object.prototype.hasOwnProperty.call(pentry.value, "__proto__"));
  assert.deepEqual(Object.getOwnPropertyDescriptor(pentry.value, "__proto__").value, { polluted: true });
  assert.equal(({}).polluted, undefined, "no global prototype pollution");
  const protoWS = await openReady(protoKey);
  protoWS.c.send({ op: "sub", reqId: "psub", channel: "proto:ch" });
  const pSubRes = await protoWS.c.next();
  assert.equal(pSubRes.type, "res");
  const pLog = await protoWS.c.next();
  assert.equal(pLog.type, "log");
  protoWS.c.send({ op: "pub", reqId: "ppub", channel: "proto:ch", data: protoVal, persist: true });
  const pEv = await protoWS.c.next();
  assert.equal(pEv.type, "event");
  assert.equal(Object.prototype.hasOwnProperty.call(pEv.data, "__proto__"), true);
  const pPubRes = await protoWS.c.next();
  assert.equal(pPubRes.type, "res");
  assert.equal(pPubRes.ok, true);
  protoWS.c.send({ op: "stream.read", reqId: "pread", channel: "proto:ch", since: 0 });
  const pRead = await protoWS.c.next();
  assert.equal(pRead.type, "res");
  const pStreamData = pRead.data.entries[0].data;
  assert.equal(Object.prototype.hasOwnProperty.call(pStreamData, "__proto__"), true);
  assert.deepEqual(Object.getOwnPropertyDescriptor(pStreamData, "__proto__").value, { polluted: true });
  assert.equal(pStreamData.safe, 1);
  assert.equal(({}).polluted, undefined);
  protoWS.c.close();
  viewerWatcher.c.close();
  watcher.c.close();

  const receiver = await startAlarmReceiver();
  try {
    const alarmKey = `alarm:${ts}`;
    const at = Date.now() + 700;
    const setAlarm = await call(alarmKey, { op: "alarm.set", at });
    assert.equal(setAlarm.status, 200, JSON.stringify(setAlarm.body));
    assert.equal(typeof setAlarm.body.rev, "number");
    const gotAlarm = await call(alarmKey, { op: "alarm.get" });
    assert.equal(gotAlarm.body.at, at);
    assert.equal(gotAlarm.body.rev, setAlarm.body.rev);

    const deadline = Date.now() + 6000;
    while (receiver.received.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const hook = receiver.received.find((h) => h.body.key === alarmKey);
    assert.ok(hook, "alarm webhook must be called");
    assert.equal(hook.headers["x-do-token"], ALARM_TOKEN);
    const delAlarm = await call(alarmKey, { op: "alarm.delete" });
    assert.equal(delAlarm.status, 200);
    assert.equal(delAlarm.body.rev, setAlarm.body.rev + 1);
    const gotAlarmAfter = await call(alarmKey, { op: "alarm.get" });
    assert.equal(gotAlarmAfter.body.rev, delAlarm.body.rev);
  } finally {
    receiver.server.close();
  }

  console.log("e2e: OK");
}

run().catch((err) => {
  console.error("e2e: FAILED");
  console.error(err);
  process.exit(1);
});
