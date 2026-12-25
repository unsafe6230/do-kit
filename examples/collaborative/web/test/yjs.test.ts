import { expect, test } from "bun:test";
import * as Y from "yjs";
import {
  Awareness,
  encodeAwarenessUpdate,
} from "y-protocols/awareness";
import {
  b64decode,
  b64encode,
  extractChannelAwareness,
  mergeChannelAwareness,
  normalizeAwarenessMap,
  YjsSync,
} from "../src/lib/yjs";
import type { GatewayClient } from "../src/lib/gateway";

type Listener = (payload: unknown) => void;

class FakeClient {
  isOpen = true;
  hasHello = true;
  published: Array<{ channel: string; data: unknown; persist?: boolean }> = [];
  stateCalls: unknown[] = [];
  private listeners = new Map<string, Set<Listener>>();

  on(event: string, handler: Listener): () => void {
    const set = this.listeners.get(event) ?? new Set<Listener>();
    set.add(handler);
    this.listeners.set(event, set);
    return () => set.delete(handler);
  }

  emit(event: string, payload: unknown): void {
    for (const handler of Array.from(this.listeners.get(event) ?? [])) {
      handler(payload);
    }
  }

  pub(channel: string, data: unknown, persist?: boolean): Promise<unknown> {
    this.published.push({ channel, data, persist });
    return Promise.resolve({ channel, seq: 1, persisted: true });
  }

  setState(data: unknown): Promise<{ id: string }> {
    this.stateCalls.push(data);
    return Promise.resolve({ id: "state-1" });
  }

  sub(channel: string): Promise<{ channel: string; subscribed: boolean }> {
    return Promise.resolve({ channel, subscribed: true });
  }

  unsub(channel: string): Promise<{ channel: string; subscribed: boolean }> {
    return Promise.resolve({ channel, subscribed: false });
  }

  streamConfig(
    channel: string,
    maxRows: number
  ): Promise<{ channel: string; maxRows: number }> {
    return Promise.resolve({ channel, maxRows });
  }

  streamRead(channel: string): Promise<unknown> {
    return Promise.resolve({ channel, snapshot: null, entries: [], lastSeq: 0 });
  }

  streamSnapshot(channel: string): Promise<unknown> {
    return Promise.resolve({ channel, upTo: 0, rev: 0 });
  }
}

function encodeClientState(
  awareness: Awareness,
  clientId = awareness.clientID
): string {
  return b64encode(encodeAwarenessUpdate(awareness, [clientId]));
}

test("base64 round trip preserves bytes", () => {
  const bytes = new Uint8Array([0, 1, 127, 128, 255, 42]);
  expect(Array.from(b64decode(b64encode(bytes)))).toEqual(Array.from(bytes));
});

test("awareness maps merge per channel without dropping other docs", () => {
  const first = mergeChannelAwareness(undefined, "code:main.ts", {
    "1": "abc",
  });
  const second = mergeChannelAwareness(first, "doc:main", {
    "2": "def",
  });
  expect(second).toEqual({
    "code:main.ts": { "1": "abc" },
    "doc:main": { "2": "def" },
  });

  const updated = mergeChannelAwareness(second, "code:main.ts", {
    "3": "ghi",
  });
  expect(extractChannelAwareness(updated, "code:main.ts")).toEqual({
    "3": "ghi",
  });
  expect(extractChannelAwareness(updated, "doc:main")).toEqual({ "2": "def" });

  const cleared = mergeChannelAwareness(updated, "code:main.ts", {});
  expect(cleared).toEqual({ "doc:main": { "2": "def" } });
  expect(normalizeAwarenessMap("bad")).toEqual({});
});

test("undo manager only undoes local edits and preserves remote edits", () => {
  const docA = new Y.Doc();
  const docB = new Y.Doc();
  const localOrigin = { name: "local" };
  const textA = docA.getText("content");
  const undo = new Y.UndoManager(textA, {
    trackedOrigins: new Set<unknown>([localOrigin]),
    captureTimeout: 0,
  });

  docA.transact(() => textA.insert(0, "local"), localOrigin);
  expect(undo.canUndo()).toBe(true);

  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), "remote");
  docB.transact(
    () => docB.getText("content").insert(5, " remote"),
    "b-local"
  );
  const updateFromB = Y.encodeStateAsUpdate(
    docB,
    Y.encodeStateVector(docA)
  );
  Y.applyUpdate(docA, updateFromB, "remote");

  expect(textA.toString()).toBe("local remote");
  undo.undo();
  expect(textA.toString()).toBe(" remote");
  expect(undo.canUndo()).toBe(false);
  undo.undo();
  expect(textA.toString()).toBe(" remote");
});

test("remote updates never enter the local undo stack", () => {
  const doc = new Y.Doc();
  const peer = new Y.Doc();
  const text = doc.getText("content");
  const undo = new Y.UndoManager(text, {
    trackedOrigins: new Set<unknown>(),
    captureTimeout: 0,
  });
  peer.getText("content").insert(0, "from peer");
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer), "remote");
  expect(text.toString()).toBe("from peer");
  expect(undo.canUndo()).toBe(false);
});

test("YjsSync multiplexes awareness per channel and removes leaving peers", async () => {
  const client = new FakeClient();
  const host = {
    extra: {} as Record<string, unknown>,
    setExtraState(key: string, value: unknown) {
      this.extra[key] = value;
    },
    getExtraState(key: string) {
      return this.extra[key];
    },
  };

  const docA = new Y.Doc();
  const docB = new Y.Doc();
  const awarenessA = new Awareness(docA);
  const awarenessB = new Awareness(docB);
  awarenessA.setLocalStateField("user", { name: "A", color: "red" });
  awarenessB.setLocalStateField("user", { name: "B", color: "blue" });

  const syncA = new YjsSync({
    client: client as unknown as GatewayClient,
    channel: "code:main.ts",
    doc: docA,
    awareness: awarenessA,
    stateHost: host,
    maxRows: 200,
  });
  const syncB = new YjsSync({
    client: client as unknown as GatewayClient,
    channel: "doc:main",
    doc: docB,
    awareness: awarenessB,
    stateHost: host,
    maxRows: 200,
  });
  syncA.start();
  syncB.start();

  const published = normalizeAwarenessMap(host.extra.awareness);
  expect(Object.keys(published).sort()).toEqual(["code:main.ts", "doc:main"]);
  expect(Object.keys(published["code:main.ts"])).toEqual([
    String(awarenessA.clientID),
  ]);
  expect(Object.keys(published["doc:main"])).toEqual([
    String(awarenessB.clientID),
  ]);

  const peerDocA = new Y.Doc();
  const peerAwA = new Awareness(peerDocA);
  peerAwA.setLocalStateField("user", { name: "Peer A", color: "green" });
  const peerClientA = peerAwA.clientID;
  const peerDocB = new Y.Doc();
  const peerAwB = new Awareness(peerDocB);
  peerAwB.setLocalStateField("user", { name: "Peer B", color: "purple" });
  const peerClientB = peerAwB.clientID;

  client.emit("peers", {
    type: "peers",
    peers: [
      {
        id: "peer-1",
        state: {
          awareness: {
            "code:main.ts": {
              [String(peerClientA)]: encodeClientState(peerAwA),
            },
            "doc:main": {
              [String(peerClientB)]: encodeClientState(peerAwB),
            },
          },
        },
      },
    ],
  });

  expect(awarenessA.getStates().has(peerClientA)).toBe(true);
  expect(awarenessA.getStates().has(peerClientB)).toBe(false);
  expect(awarenessB.getStates().has(peerClientB)).toBe(true);
  expect(awarenessB.getStates().has(peerClientA)).toBe(false);

  client.emit("state-leave", { type: "state-leave", id: "peer-1" });
  expect(awarenessA.getStates().has(peerClientA)).toBe(false);
  expect(awarenessB.getStates().has(peerClientB)).toBe(false);

  docA.getText("content").insert(0, "hello");
  // YjsSync batches rapid local updates before publishing them.
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(client.published.at(-1)?.channel).toBe("code:main.ts");
  expect(client.published.at(-1)?.persist).toBe(true);

  const before = client.published.length;
  Y.applyUpdate(
    docA,
    Y.encodeStateAsUpdate(docA),
    "remote"
  );
  expect(client.published.length).toBe(before);

  syncA.destroy();
  syncB.destroy();
  peerAwA.destroy();
  peerAwB.destroy();
});
