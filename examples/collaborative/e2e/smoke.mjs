import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readDevVars() {
  const out = {};
  try {
    const raw = fs.readFileSync(path.resolve(ROOT, "../../.dev.vars"), "utf8");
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
const GATEWAY_URL = process.env.DO_KIT_URL ?? "http://127.0.0.1:8787";
const WS_SECRET = process.env.DO_WS_SECRET ?? DEV.WS_TICKET_SECRET ?? "dev-ws-ticket-secret";

async function loadPlaywright() {
  try {
    return await import("playwright");
  } catch {
    const globalRoot = path.join(
      process.env.BUN_INSTALL || path.join(os.homedir(), ".bun"),
      "install",
      "global",
      "node_modules"
    );
    const candidate = path.join(globalRoot, "playwright", "index.mjs");
    if (!fs.existsSync(candidate)) {
      throw new Error(
        `playwright is not installed locally or globally (checked ${candidate})`
      );
    }
    return await import(pathToFileURL(candidate).href);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(fn, label, timeout = 12000, interval = 100) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(interval);
  }
  const suffix = lastError ? ` (last error: ${lastError.message})` : "";
  throw new Error(`Timed out waiting for ${label}${suffix}`);
}

async function canListen(port) {
  return await new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => {
      srv.close(() => resolve(true));
    });
  });
}

async function pickPort() {
  // The gateway's ALLOWED_ORIGINS allows the app's usual local ports. Prefer
  // E2E_PORT/3000 and fall back to the Vite dev port when one is occupied.
  const candidates = [process.env.E2E_PORT, 3000, 5173]
    .filter(Boolean)
    .map(Number);
  for (const port of candidates) {
    if (Number.isInteger(port) && port > 0 && (await canListen(port))) {
      return port;
    }
  }
  throw new Error(
    "No free app port among E2E_PORT, 3000, or 5173 (must also be allowed by gateway ALLOWED_ORIGINS)"
  );
}

async function checkGateway() {
  try {
    const res = await fetch(`${GATEWAY_URL}/health`, {
      signal: AbortSignal.timeout(3000),
    });
    const body = await res.json();
    if (!res.ok || body?.ok !== true) throw new Error(`status ${res.status}`);
  } catch (err) {
    console.error(
      `Gateway is not running at ${GATEWAY_URL}/health (${err.message}).\n` +
        `Start it from the repo root with: bun run dev`
    );
    process.exit(1);
  }
}

async function waitForHealth(baseURL, timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${baseURL}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) return;
    } catch {
      // server still starting
    }
    await sleep(150);
  }
  throw new Error(`Go app server did not become healthy at ${baseURL}`);
}

const PROFILES = {
  alice: { name: "Alice", color: "hsl(10 70% 45%)" },
  bob: { name: "Bob", color: "hsl(200 70% 45%)" },
  vera: { name: "Vera", color: "hsl(120 70% 35%)" },
  late: { name: "Bob Late", color: "hsl(280 70% 45%)" },
};

const pageErrors = [];

async function openPage(browser, baseURL, profile, url, rememberedLinks) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    acceptDownloads: true,
  });
  await context
    .grantPermissions(["clipboard-read", "clipboard-write"], { origin: baseURL })
    .catch(() => {});
  await context.addInitScript(
    ({ profile, rememberedLinks, linksKey }) => {
      localStorage.setItem("do-collab-profile", JSON.stringify(profile));
      if (rememberedLinks && linksKey) {
        localStorage.setItem(linksKey, JSON.stringify(rememberedLinks));
      }
    },
    { profile, rememberedLinks, linksKey: rememberedLinks ? `collab:links:${rememberedLinks.roomId}` : null }
  );
  const page = await context.newPage();
  page.on("pageerror", (err) => {
    pageErrors.push(`${profile.name}: ${err.message}`);
  });



  await page.goto(url, { waitUntil: "domcontentloaded" });
  return { context, page };
}

async function waitRoomReady(page, label) {
  await page.locator('[data-testid="room-title"]').waitFor({
    state: "visible",
    timeout: 15000,
  });
  await waitUntil(
    async () => {
      const text =
        (await page.locator('[data-testid="room-status"]').textContent()) ?? "";
      return text.includes("Connected");
    },
    `${label} connected status`
  );
}

async function waitText(locator, expected, label, timeout = 12000) {
  await waitUntil(
    async () => {
      const text = (await locator.textContent()) ?? "";
      return text.includes(expected);
    },
    `${label} contains ${JSON.stringify(expected)}`,
    timeout
  );
}

async function waitValue(locator, expected, label, timeout = 12000) {
  await waitUntil(
    async () => (await locator.inputValue()) === expected,
    `${label} value ${JSON.stringify(expected)}`,
    timeout
  );
}

async function tab(page, id) {
  await page.locator(`[data-testid="tab-${id}"]`).click();
  await waitUntil(
    async () =>
      (await page.locator(`[data-testid="tab-${id}"]`).getAttribute("aria-selected")) ===
      "true",
    `${id} tab selected`
  );
}

async function main() {
  await checkGateway();
  const distIndex = path.join(ROOT, "web", "dist", "index.html");
  if (!fs.existsSync(distIndex)) {
    throw new Error(
      `Missing ${distIndex}. Build the frontend first: cd web && bun run build`
    );
  }

  const { chromium } = await loadPlaywright();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-e2e-"));
  const dbPath = path.join(tmpDir, "app.db");
  const uploadDir = path.join(tmpDir, "uploads");
  const noteContent = `Shared note ${Date.now()}\nHello from Alice\n`;
  const notePath = path.join(tmpDir, "smoke-note.txt");
  const pngPath = path.join(tmpDir, "pixel.png");
  fs.writeFileSync(notePath, noteContent, "utf8");
  fs.writeFileSync(
    pngPath,
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lP5nAAAAAElFTkSuQmCC",
      "base64"
    )
  );
  const port = await pickPort();
  const baseURL = `http://127.0.0.1:${port}`;
  let serverLog = "";
  const child = spawn("go", ["run", "."], {
    cwd: ROOT,
    env: {
      ...process.env,
      ADDR: `127.0.0.1:${port}`,
      MAIN_DB: dbPath,
      UPLOAD_DIR: uploadDir,
      WEB_DIR: path.join(ROOT, "web", "dist"),
      DO_KIT_URL: GATEWAY_URL,
      DO_WS_SECRET: WS_SECRET,
    },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => {
    serverLog += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    serverLog += chunk.toString();
  });

  let browser;
  const contexts = [];
  const stopServer = async () => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      // already gone
    }
    const stopped = await waitUntil(
      async () => {
        try {
          process.kill(-child.pid, 0);
          return false;
        } catch {
          return true;
        }
      },
      "Go server shutdown",
      4000,
      100
    ).catch(() => false);
    if (!stopped) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  };

  try {
    await waitForHealth(baseURL);
    console.log("PASS setup: gateway healthy and Go app server ready");

    // Create room via Node fetch.
    const createRes = await fetch(`${baseURL}/api/rooms`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Phase 5 Smoke Room" }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const roomId = created.room.id;
    const editorPath = created.links.editor;
    const viewerPath = created.links.viewer;
    const editorUrl = `${baseURL}${editorPath}`;
    const viewerUrl = `${baseURL}${viewerPath}`;
    const editorShare = new URL(editorUrl).searchParams.get("share");
    const viewerShare = new URL(viewerUrl).searchParams.get("share");
    assert.ok(editorShare && viewerShare && editorShare !== viewerShare);

    browser = await chromium.launch({ channel: "chrome", headless: true });

    const remembered = {
      roomId,
      editor: editorPath,
      viewer: viewerPath,
    };
    const alice = await openPage(browser, baseURL, PROFILES.alice, editorUrl, remembered);
    const bob = await openPage(browser, baseURL, PROFILES.bob, editorUrl, null);
    const vera = await openPage(browser, baseURL, PROFILES.vera, viewerUrl, null);
    contexts.push(alice.context, bob.context, vera.context);
    const alicePage = alice.page;
    const bobPage = bob.page;
    const veraPage = vera.page;

    await waitRoomReady(alicePage, "Alice");
    await waitRoomReady(bobPage, "Bob");
    await waitRoomReady(veraPage, "Vera");

    // a. Presence, viewer read-only, share modal.
    await waitText(
      alicePage.locator('[data-testid="room-title"]'),
      "Phase 5 Smoke Room",
      "Alice room title"
    );
    await alicePage
      .locator('[data-testid="peer-chip"][data-peer-name="Bob"]')
      .waitFor({ state: "visible", timeout: 12000 });
    await alicePage
      .locator('[data-testid="peer-chip"][data-peer-name="Vera"]')
      .waitFor({ state: "visible", timeout: 12000 });
    await bobPage
      .locator('[data-testid="peer-chip"][data-peer-name="Alice"]')
      .waitFor({ state: "visible", timeout: 12000 });
    await waitText(
      veraPage.locator('[data-testid="role-badge"]'),
      "Viewer",
      "Vera role badge"
    );
    await veraPage
      .locator('[data-testid="form-readonly"]')
      .waitFor({ state: "visible", timeout: 12000 });

    await alicePage.locator('[data-testid="share-button"]').click();
    await alicePage.locator('[data-testid="share-modal"]').waitFor({ state: "visible" });
    assert.equal(
      await alicePage.locator('[data-testid="share-editor-link"]').inputValue(),
      editorUrl
    );
    assert.equal(
      await alicePage.locator('[data-testid="share-viewer-link"]').inputValue(),
      viewerUrl
    );
    await alicePage.keyboard.press("Escape");
    await alicePage.locator('[data-testid="share-modal"]').waitFor({ state: "hidden" });
    console.log("PASS a: presence, viewer read-only badge, share modal links");

    // b. Form collaboration, local undo/redo, finalize, idempotency, reload.
    const aliceName = alicePage.locator("#form-field-name");
    const aliceEmail = alicePage.locator("#form-field-email");
    const aliceRole = alicePage.locator("#form-field-role");
    const bobName = bobPage.locator("#form-field-name");
    const bobEmail = bobPage.locator("#form-field-email");
    const bobRole = bobPage.locator("#form-field-role");
    const veraName = veraPage.locator("#form-field-name");

    await aliceName.fill("Alice");
    await aliceName.press("Tab");
    await waitValue(bobName, "Alice", "Bob sees Alice name");

    await aliceEmail.fill("alice@example.com");
    await aliceEmail.press("Tab");
    await waitValue(bobEmail, "alice@example.com", "Bob sees Alice email");

    await aliceRole.fill("Engineer");
    await aliceRole.press("Tab");
    await waitValue(bobRole, "Engineer", "Bob sees Alice role");
    await waitValue(aliceRole, "Engineer", "Alice role saved");

    await waitUntil(
      async () => await alicePage.locator('[data-testid="form-undo"]').isEnabled(),
      "Alice form undo enabled"
    );
    await alicePage.locator('[data-testid="form-undo"]').click();
    await waitValue(aliceRole, "", "Alice role after undo");
    await waitValue(bobRole, "", "Bob sees role undo");
    await waitValue(bobName, "Alice", "Bob still sees name after undo");
    await waitValue(bobEmail, "alice@example.com", "Bob still sees email after undo");

    await waitUntil(
      async () => await alicePage.locator('[data-testid="form-redo"]').isEnabled(),
      "Alice form redo enabled"
    );
    await alicePage.locator('[data-testid="form-redo"]').click();
    await waitValue(aliceRole, "Engineer", "Alice role after redo");
    await waitValue(bobRole, "Engineer", "Bob sees role redo");

    await waitUntil(
      async () => await alicePage.locator('[data-testid="form-finalize"]').isEnabled(),
      "Alice finalize enabled"
    );
    await alicePage.locator('[data-testid="form-finalize"]').click();
    await alicePage
      .locator('[data-testid="form-finalized"]')
      .waitFor({ state: "visible", timeout: 15000 });
    await alicePage
      .locator('[data-testid="finalized-badge"]')
      .waitFor({ state: "visible", timeout: 12000 });

    await bobPage
      .locator('[data-testid="form-finalized"]')
      .waitFor({ state: "visible", timeout: 15000 });
    await bobPage
      .locator('[data-testid="finalized-badge"]')
      .waitFor({ state: "visible", timeout: 12000 });
    await waitUntil(async () => await bobName.isDisabled(), "Bob form locked");
    await waitValue(bobName, "Alice", "Bob finalized name");
    await waitValue(bobEmail, "alice@example.com", "Bob finalized email");
    await waitValue(bobRole, "Engineer", "Bob finalized role");

    await veraPage
      .locator('[data-testid="form-finalized"]')
      .waitFor({ state: "visible", timeout: 15000 });
    await veraPage
      .locator('[data-testid="form-readonly"]')
      .waitFor({ state: "visible" });
    await waitUntil(async () => await veraName.isDisabled(), "Vera form read-only");
    await waitValue(veraName, "Alice", "Vera finalized name");

    const secondFinalizeRes = await fetch(
      `${baseURL}/api/forms/${encodeURIComponent(roomId)}/finalize`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          share: editorShare,
          data: { name: "Changed", email: "changed@example.com" },
        }),
      }
    );
    assert.equal(secondFinalizeRes.status, 200);
    const secondFinalize = await secondFinalizeRes.json();
    assert.equal(secondFinalize.created, false);
    assert.equal(secondFinalize.record.data.name, "Alice");
    assert.equal(secondFinalize.record.data.email, "alice@example.com");
    assert.equal(secondFinalize.record.data.role, "Engineer");

    const viewerFinalizeRes = await fetch(
      `${baseURL}/api/forms/${encodeURIComponent(roomId)}/finalize`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          share: viewerShare,
          data: { name: "Vera", email: "vera@example.com" },
        }),
      }
    );
    assert.equal(viewerFinalizeRes.status, 403);

    await alicePage.reload({ waitUntil: "domcontentloaded" });
    await waitRoomReady(alicePage, "Alice reload");
    await alicePage
      .locator('[data-testid="form-finalized"]')
      .waitFor({ state: "visible", timeout: 12000 });
    await waitValue(alicePage.locator("#form-field-name"), "Alice", "Alice reloaded name");
    await waitValue(
      alicePage.locator("#form-field-email"),
      "alice@example.com",
      "Alice reloaded email"
    );
    await waitValue(alicePage.locator("#form-field-role"), "Engineer", "Alice reloaded role");
    await waitUntil(
      async () => await alicePage.locator("#form-field-name").isDisabled(),
      "Alice reloaded form locked"
    );
    console.log("PASS b: form live sync, local undo/redo, finalize, viewer 403, reload");

    // c. Chat.
    const aliceChat = `Hello from Alice ${Date.now()}`;
    const bobChat = `Hi from Bob ${Date.now()}`;
    await tab(alicePage, "chat");
    await tab(bobPage, "chat");
    await tab(veraPage, "chat");

    await alicePage.locator('[data-testid="chat-input"]').fill(aliceChat);
    await alicePage.locator('[data-testid="chat-send"]').click();
    await waitText(
      bobPage.locator('[data-testid="chat-messages"]'),
      aliceChat,
      "Bob sees Alice chat"
    );
    await bobPage.locator('[data-testid="chat-input"]').fill(bobChat);
    await bobPage.locator('[data-testid="chat-send"]').click();
    await waitText(
      alicePage.locator('[data-testid="chat-messages"]'),
      bobChat,
      "Alice sees Bob chat"
    );
    await waitText(
      veraPage.locator('[data-testid="chat-messages"]'),
      aliceChat,
      "Vera sees Alice chat"
    );
    await waitText(
      veraPage.locator('[data-testid="chat-messages"]'),
      bobChat,
      "Vera sees Bob chat"
    );
    assert.equal(await veraPage.locator('[data-testid="chat-input"]').count(), 0);
    await veraPage.locator('[data-testid="chat-readonly"]').waitFor({ state: "visible" });
    assert.equal(await alicePage.locator('[data-testid="chat-input"]').count(), 1);

    await alicePage.reload({ waitUntil: "domcontentloaded" });
    await waitRoomReady(alicePage, "Alice chat reload");
    await tab(alicePage, "chat");
    await waitText(
      alicePage.locator('[data-testid="chat-messages"]'),
      aliceChat,
      "Alice chat restored after reload"
    );
    await waitText(
      alicePage.locator('[data-testid="chat-messages"]'),
      bobChat,
      "Alice sees Bob chat after reload"
    );
    console.log("PASS c: chat send/receive, viewer read-only, reload restore");

    // d. Code panel (CM6 + Yjs), undo isolation, tabs, viewer export.
    const aliceCode = "ALICE_CODE_MARKER";
    const bobCode = "BOB_CODE_MARKER";
    await tab(alicePage, "code");
    await tab(bobPage, "code");
    await tab(veraPage, "code");
    const aliceCM = alicePage.locator('[data-testid="code-editor-host"] .cm-content');
    const bobCM = bobPage.locator('[data-testid="code-editor-host"] .cm-content');
    const veraCM = veraPage.locator('[data-testid="code-editor-host"] .cm-content');
    await aliceCM.waitFor({ state: "visible", timeout: 15000 });
    await bobCM.waitFor({ state: "visible", timeout: 15000 });
    await veraCM.waitFor({ state: "visible", timeout: 15000 });

    await aliceCM.click();
    await alicePage.keyboard.press("Control+End");
    await alicePage.keyboard.type(aliceCode, { delay: 0 });
    await waitText(bobCM, aliceCode, "Bob sees Alice code");

    await bobCM.click();
    await bobPage.keyboard.press("Control+End");
    await bobPage.keyboard.type(bobCode, { delay: 0 });
    await waitText(aliceCM, bobCode, "Alice sees Bob code");

    await waitUntil(
      async () => await alicePage.locator('[data-testid="code-undo"]').isEnabled(),
      "Alice code undo enabled"
    );
    await alicePage.locator('[data-testid="code-undo"]').click();
    await waitUntil(
      async () => {
        const text = (await aliceCM.textContent()) ?? "";
        return !text.includes(aliceCode) && text.includes(bobCode);
      },
      "Alice code undo removes only Alice edit"
    );
    await waitUntil(
      async () => {
        const text = (await bobCM.textContent()) ?? "";
        return !text.includes(aliceCode) && text.includes(bobCode);
      },
      "Bob sees Alice code undo with his edit intact"
    );
    await waitUntil(
      async () => await alicePage.locator('[data-testid="code-redo"]').isEnabled(),
      "Alice code redo enabled"
    );
    await alicePage.locator('[data-testid="code-redo"]').click();
    await waitText(aliceCM, aliceCode, "Alice code redo restored");
    await waitText(aliceCM, bobCode, "Alice code redo preserves Bob");
    await waitText(bobCM, aliceCode, "Bob receives Alice code redo");
    await waitText(bobCM, bobCode, "Bob code persists");

    await alicePage.locator('[data-testid="code-tab-notes.md"]').click();
    await waitUntil(
      async () =>
        (await alicePage
          .locator('[data-testid="code-tab-notes.md"]')
          .getAttribute("aria-selected")) === "true",
      "Alice switched to notes.md"
    );
    await waitUntil(
      async () => {
        const title =
          (await bobPage
            .locator('[data-testid="peer-chip"][data-peer-name="Alice"]')
            .getAttribute("title")) ?? "";
        return title.includes("notes.md");
      },
      "Bob presence shows Alice file notes.md"
    );
    await alicePage.locator('[data-testid="code-tab-main.ts"]').click();
    await waitText(aliceCM, aliceCode, "Alice main.ts still has code");

    assert.equal(await veraCM.getAttribute("contenteditable"), "false");
    await waitText(veraCM, aliceCode, "Vera sees Alice code");
    await waitText(veraCM, bobCode, "Vera sees Bob code");
    assert.ok(await veraPage.locator('[data-testid="code-copy"]').isEnabled());
    assert.ok(await veraPage.locator('[data-testid="code-download"]').isEnabled());
    const [codeDownload] = await Promise.all([
      veraPage.waitForEvent("download", { timeout: 8000 }),
      veraPage.locator('[data-testid="code-download"]').click(),
    ]);
    assert.ok(codeDownload.suggestedFilename().length > 0);
    console.log("PASS d: code sync, local undo/redo isolation, file presence, viewer read-only/download");

    // e. Text panel (TipTap + Yjs), undo isolation, viewer read-only and export.
    const aliceText = "Alice rich text marker";
    const bobText = "Bob rich text marker";
    await tab(alicePage, "text");
    await tab(bobPage, "text");
    await tab(veraPage, "text");
    const aliceTiptap = alicePage.locator('[data-testid="text-editor-wrap"] .tiptap');
    const bobTiptap = bobPage.locator('[data-testid="text-editor-wrap"] .tiptap');
    const veraTiptap = veraPage.locator('[data-testid="text-editor-wrap"] .tiptap');
    await aliceTiptap.waitFor({ state: "visible", timeout: 15000 });
    await bobTiptap.waitFor({ state: "visible", timeout: 15000 });
    await veraTiptap.waitFor({ state: "visible", timeout: 15000 });
    assert.equal(await aliceTiptap.getAttribute("contenteditable"), "true");

    await aliceTiptap.click();
    await alicePage.keyboard.press("Control+End");
    await alicePage.keyboard.type(aliceText, { delay: 0 });
    await waitText(bobTiptap, aliceText, "Bob sees Alice rich text");

    await bobTiptap.click();
    await bobPage.keyboard.press("Control+End");
    await bobPage.keyboard.type(bobText, { delay: 0 });
    await waitText(aliceTiptap, bobText, "Alice sees Bob rich text");

    await waitUntil(
      async () => await alicePage.locator('[data-testid="text-undo"]').isEnabled(),
      "Alice text undo enabled"
    );
    await alicePage.locator('[data-testid="text-undo"]').click();
    await waitUntil(
      async () => {
        const text = (await aliceTiptap.textContent()) ?? "";
        return !text.includes(aliceText) && text.includes(bobText);
      },
      "Alice text undo removes only Alice edit"
    );
    await waitUntil(
      async () => {
        const text = (await bobTiptap.textContent()) ?? "";
        return !text.includes(aliceText) && text.includes(bobText);
      },
      "Bob sees Alice text undo and keeps his edit"
    );
    await waitUntil(
      async () => await alicePage.locator('[data-testid="text-redo"]').isEnabled(),
      "Alice text redo enabled"
    );
    await alicePage.locator('[data-testid="text-redo"]').click();
    await waitText(aliceTiptap, aliceText, "Alice rich text redo restored");
    await waitText(aliceTiptap, bobText, "Alice rich text redo preserves Bob");
    await waitText(bobTiptap, aliceText, "Bob receives Alice rich text redo");

    assert.equal(await veraTiptap.getAttribute("contenteditable"), "false");
    await waitText(veraTiptap, aliceText, "Vera sees Alice rich text");
    await waitText(veraTiptap, bobText, "Vera sees Bob rich text");
    assert.ok(await veraPage.locator('[data-testid="text-bold"]').isDisabled());
    assert.ok(await veraPage.locator('[data-testid="text-undo"]').isDisabled());
    assert.ok(await veraPage.locator('[data-testid="text-copy"]').isEnabled());
    assert.ok(await veraPage.locator('[data-testid="text-export"]').isEnabled());
    const [textDownload] = await Promise.all([
      veraPage.waitForEvent("download", { timeout: 8000 }),
      veraPage.locator('[data-testid="text-export"]').click(),
    ]);
    assert.ok(textDownload.suggestedFilename().endsWith(".html"));
    console.log("PASS e: rich text sync, local undo/redo isolation, viewer read-only/export");

    // f. Profile, follow, activity.
    await alicePage.locator('[data-testid="profile-button"]').click();
    await alicePage.locator('[data-testid="profile-modal"]').waitFor({ state: "visible" });
    await alicePage.locator('[data-testid="profile-name-input"]').fill("Alice Cooper");
    await alicePage.locator('[data-testid="profile-save"]').click();
    await alicePage.locator('[data-testid="profile-modal"]').waitFor({ state: "hidden" });
    await waitText(
      alicePage.locator('[data-testid="me-chip"]'),
      "Alice Cooper",
      "Alice own chip updated"
    );
    await bobPage
      .locator('[data-testid="peer-chip"][data-peer-name="Alice Cooper"]')
      .waitFor({ state: "visible", timeout: 12000 });

    await tab(alicePage, "code");
    await waitUntil(
      async () => {
        const title =
          (await bobPage
            .locator('[data-testid="peer-chip"][data-peer-name="Alice Cooper"]')
            .getAttribute("title")) ?? "";
        return title.includes("Code");
      },
      "Bob sees Alice on Code tab"
    );
    await bobPage
      .locator('[data-testid="peer-chip"][data-peer-name="Alice Cooper"]')
      .click();
    await bobPage.locator('[data-testid="follow-banner"]').waitFor({
      state: "visible",
      timeout: 10000,
    });
    await waitUntil(
      async () =>
        (await bobPage.locator('[data-testid="tab-code"]').getAttribute("aria-selected")) ===
        "true",
      "Bob followed Alice to Code tab"
    );
    await bobPage.locator('[data-testid="follow-stop"]').click();
    await bobPage.locator('[data-testid="follow-banner"]').waitFor({ state: "hidden" });

    await bobPage.locator('[data-testid="activity-toggle"]').click();
    await bobPage.locator('[data-testid="activity-list"]').waitFor({ state: "visible" });
    await waitUntil(
      async () => (await bobPage.locator('[data-testid="activity-item"]').count()) > 0,
      "Bob activity feed non-empty"
    );
    const activityText = await bobPage.locator('[data-testid="activity-list"]').innerText();
    assert.match(activityText, /edited|finalized|following|joined/);
    console.log("PASS f: profile propagation, follow banner/tab sync, activity feed");

    // g. Full reload and late-joining peer restores all state.
    await alicePage.reload({ waitUntil: "domcontentloaded" });
    await waitRoomReady(alicePage, "Alice final reload");
    await alicePage
      .locator('[data-testid="form-finalized"]')
      .waitFor({ state: "visible", timeout: 12000 });
    await waitValue(alicePage.locator("#form-field-name"), "Alice", "final reload name");
    await waitValue(
      alicePage.locator("#form-field-email"),
      "alice@example.com",
      "final reload email"
    );
    await waitValue(alicePage.locator("#form-field-role"), "Engineer", "final reload role");

    await tab(alicePage, "code");
    const aliceCMReload = alicePage.locator('[data-testid="code-editor-host"] .cm-content');
    await aliceCMReload.waitFor({ state: "visible", timeout: 15000 });
    await waitText(aliceCMReload, aliceCode, "reload restores code Alice marker");
    await waitText(aliceCMReload, bobCode, "reload restores code Bob marker");

    await tab(alicePage, "text");
    const aliceTiptapReload = alicePage.locator(
      '[data-testid="text-editor-wrap"] .tiptap'
    );
    await aliceTiptapReload.waitFor({ state: "visible", timeout: 15000 });
    await waitText(aliceTiptapReload, aliceText, "reload restores rich text Alice");
    await waitText(aliceTiptapReload, bobText, "reload restores rich text Bob");

    await tab(alicePage, "chat");
    await waitText(
      alicePage.locator('[data-testid="chat-messages"]'),
      aliceChat,
      "reload restores chat Alice"
    );
    await waitText(
      alicePage.locator('[data-testid="chat-messages"]'),
      bobChat,
      "reload restores chat Bob"
    );

    const late = await openPage(
      browser,
      baseURL,
      PROFILES.late,
      editorUrl,
      null
    );
    contexts.push(late.context);
    await waitRoomReady(late.page, "Bob Late");
    await late.page
      .locator('[data-testid="form-finalized"]')
      .waitFor({ state: "visible", timeout: 12000 });
    await waitValue(late.page.locator("#form-field-name"), "Alice", "late peer form name");
    await waitValue(
      late.page.locator("#form-field-role"),
      "Engineer",
      "late peer form role"
    );
    await tab(late.page, "code");
    await waitText(
      late.page.locator('[data-testid="code-editor-host"] .cm-content'),
      aliceCode,
      "late peer sees Alice code"
    );
    await waitText(
      late.page.locator('[data-testid="code-editor-host"] .cm-content'),
      bobCode,
      "late peer sees Bob code"
    );
    await tab(late.page, "text");
    await waitText(
      late.page.locator('[data-testid="text-editor-wrap"] .tiptap'),
      aliceText,
      "late peer sees Alice text"
    );
    await waitText(
      late.page.locator('[data-testid="text-editor-wrap"] .tiptap'),
      bobText,
      "late peer sees Bob text"
    );
    await tab(late.page, "chat");
    await waitText(
      late.page.locator('[data-testid="chat-messages"]'),
      aliceChat,
      "late peer sees chat"
    );
    console.log("PASS g: full reload restores form/code/text/chat; late peer sees current state");

    // h. Shared files: editor upload, live list, viewer read-only download, delete sync.
    await tab(alicePage, "form");
    await tab(bobPage, "form");
    await tab(veraPage, "form");
    await alicePage.locator('[data-testid="form-attachments"]').waitFor({ state: "visible" });
    await alicePage.locator('[data-testid="files-dropzone"]').waitFor({ state: "visible" });
    await veraPage.locator('[data-testid="files-readonly"]').waitFor({ state: "visible" });
    assert.equal(await veraPage.locator('[data-testid="files-upload-input"]').count(), 0);
    assert.equal(await veraPage.locator('[data-testid="file-delete"]').count(), 0);
    assert.equal(await alicePage.locator('[data-testid="file-delete"]').count(), 0);

    await alicePage
      .locator('[data-testid="files-upload-input"]')
      .setInputFiles([notePath, pngPath]);
    await waitUntil(
      async () =>
        (await alicePage.locator('[data-testid="file-row"]').count()) === 2,
      "Alice sees two uploaded files"
    );
    await waitUntil(
      async () =>
        (await bobPage.locator('[data-testid="file-row"]').count()) === 2,
      "Bob sees uploaded files live"
    );
    await waitUntil(
      async () =>
        (await veraPage.locator('[data-testid="file-row"]').count()) === 2,
      "Vera sees uploaded files live"
    );
    assert.ok(
      await veraPage
        .locator('[data-testid="file-row"][data-file-name="smoke-note.txt"]')
        .locator('[data-testid="file-open"]')
        .count()
    );
    assert.ok(
      await alicePage
        .locator('[data-testid="file-row"][data-file-name="pixel.png"] [data-testid="file-thumbnail"]')
        .count()
    );

    const filesRes = await fetch(
      `${baseURL}/api/rooms/${encodeURIComponent(roomId)}/files?share=${encodeURIComponent(viewerShare)}`
    );
    assert.equal(filesRes.status, 200);
    const filesJson = await filesRes.json();
    assert.equal(filesJson.files.length, 2);
    const noteFile = filesJson.files.find((file) => file.name === "smoke-note.txt");
    assert.ok(noteFile);
    assert.ok(
      noteFile.uploadedBy === "Alice" || noteFile.uploadedBy === "Alice Cooper",
      `unexpected uploader ${noteFile.uploadedBy}`
    );
    const pngFile = filesJson.files.find((file) => file.name === "pixel.png");
    assert.ok(pngFile);
    assert.equal(pngFile.mime, "image/png");

    const downloadRes = await fetch(
      `${baseURL}/api/rooms/${encodeURIComponent(roomId)}/files/${encodeURIComponent(noteFile.id)}?share=${encodeURIComponent(viewerShare)}`
    );
    assert.equal(downloadRes.status, 200);
    assert.equal(await downloadRes.text(), noteContent);
    assert.equal(downloadRes.headers.get("x-content-type-options"), "nosniff");
    assert.match(downloadRes.headers.get("content-disposition") ?? "", /^attachment;/);
    const inlineRes = await fetch(
      `${baseURL}/api/rooms/${encodeURIComponent(roomId)}/files/${encodeURIComponent(noteFile.id)}?share=${encodeURIComponent(viewerShare)}&inline=1`
    );
    assert.equal(inlineRes.status, 200);
    assert.match(inlineRes.headers.get("content-disposition") ?? "", /^inline;/);

    const [viewerDownload] = await Promise.all([
      veraPage.waitForEvent("download", { timeout: 8000 }),
      veraPage
        .locator('[data-testid="file-row"][data-file-name="smoke-note.txt"] [data-testid="file-download"]')
        .click(),
    ]);
    assert.equal(viewerDownload.suggestedFilename(), "smoke-note.txt");
    const downloadedPath = await viewerDownload.path();
    assert.equal(fs.readFileSync(downloadedPath, "utf8"), noteContent);

    const forbiddenForm = new FormData();
    forbiddenForm.set("share", viewerShare);
    forbiddenForm.set("uploadedBy", "Vera");
    forbiddenForm.set(
      "file",
      new File(["should not upload"], "forbidden.txt", { type: "text/plain" })
    );
    const forbiddenUpload = await fetch(
      `${baseURL}/api/rooms/${encodeURIComponent(roomId)}/files`,
      { method: "POST", body: forbiddenForm }
    );
    assert.equal(forbiddenUpload.status, 403);
    const forbiddenDelete = await fetch(
      `${baseURL}/api/rooms/${encodeURIComponent(roomId)}/files/${encodeURIComponent(noteFile.id)}?share=${encodeURIComponent(viewerShare)}`,
      { method: "DELETE" }
    );
    assert.equal(forbiddenDelete.status, 403);

    for (const name of ["smoke-note.txt", "pixel.png"]) {
      alicePage.once("dialog", (dialog) => dialog.accept());
      await alicePage
        .locator(`[data-testid="file-row"][data-file-name="${name}"] [data-testid="file-delete"]`)
        .click();
      await waitUntil(
        async () =>
          (await alicePage
            .locator(`[data-testid="file-row"][data-file-name="${name}"]`)
            .count()) === 0,
        `Alice deleted ${name}`
      );
      await waitUntil(
        async () =>
          (await bobPage
            .locator(`[data-testid="file-row"][data-file-name="${name}"]`)
            .count()) === 0,
        `Bob no longer sees ${name}`
      );
      await waitUntil(
        async () =>
          (await veraPage
            .locator(`[data-testid="file-row"][data-file-name="${name}"]`)
            .count()) === 0,
        `Vera no longer sees ${name}`
      );
    }
    await bobPage.locator('[data-testid="files-empty"]').waitFor({ state: "visible" });
    assert.equal(fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir).length : 0, 0);
    console.log("PASS h: file upload, live list sync, viewer read-only download, delete sync");

    console.log("ALL PASS: collaborative browser smoke");
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join("; ")}`);
  } catch (err) {
    if (serverLog.trim()) {
      console.error("--- Go app server log ---");
      console.error(serverLog.trim());
      console.error("-------------------------");
    }
    if (pageErrors.length > 0) {
      console.error(`Page errors: ${pageErrors.join("; ")}`);
    }
    throw err;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    for (const context of contexts) {
      await context.close().catch(() => {});
    }
    await stopServer();
    await sleep(150);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`SMOKE FAILED: ${err.stack || err.message || err}`);
  process.exit(1);
});
