import { expect, test } from "bun:test";
import { colorFor } from "../src/lib/presence";

test("colorFor is deterministic and returns an HSL color", () => {
  const first = colorFor("User-1234");
  const second = colorFor("User-1234");
  expect(first).toBe(second);
  expect(first).toMatch(/^hsl\(\d+ 70% 45%\)$/);
  expect(colorFor("User-1234")).not.toBe(colorFor("Another user"));
});

import { Presence, type PresenceState } from "../src/lib/presence";
import type { GatewayClient } from "../src/lib/gateway";

type Listener = (payload: unknown) => void;

class FakeClient {
  hasHello = true;
  isOpen = true;
  nextId = "self-1";
  setStateCalls: PresenceState[] = [];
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

  setState(data: PresenceState): Promise<{ id: string }> {
    this.setStateCalls.push(data);
    return Promise.resolve({ id: this.nextId });
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  // Presence coalesces rapid state updates before sending state.set.
  await new Promise((resolve) => setTimeout(resolve, 60));
}

test("Presence filters self, updates active and extra fields", async () => {
  const client = new FakeClient();
  const presence = new Presence(client as unknown as GatewayClient, {
    name: "Ana",
    color: "red",
  });
  const changes: number[] = [];
  presence.onChange(() => changes.push(presence.list().length));
  presence.start();
  await flushMicrotasks();

  expect(client.setStateCalls.at(-1)).toMatchObject({
    user: { name: "Ana", color: "red" },
    active: "form",
  });

  client.emit("peers", {
    type: "peers",
    peers: [
      { id: "self-1", state: { user: { name: "Ana", color: "red" } } },
      { id: "peer-1", state: { user: { name: "Ben", color: "blue" }, active: "code" } },
    ],
  });
  expect(presence.list().map((p) => p.id)).toEqual(["peer-1"]);

  client.emit("state", {
    type: "state",
    id: "self-1",
    data: { user: { name: "Ana", color: "red" } },
  });
  expect(presence.list().map((p) => p.id)).toEqual(["peer-1"]);

  presence.update({ active: "chat", following: "peer-1" });
  await flushMicrotasks();
  expect(client.setStateCalls.at(-1)).toMatchObject({
    active: "chat",
    following: "peer-1",
  });

  client.emit("state-leave", { type: "state-leave", id: "peer-1" });
  expect(presence.list()).toEqual([]);
  expect(changes.length).toBeGreaterThan(0);
});

test("Presence resets own id and re-sends local state on reconnect hello", async () => {
  const client = new FakeClient();
  const presence = new Presence(client as unknown as GatewayClient, {
    name: "Ana",
    color: "red",
  });
  presence.start();
  await flushMicrotasks();
  presence.update({ active: "text" });
  await flushMicrotasks();

  client.emit("peers", {
    type: "peers",
    peers: [
      { id: "peer-1", state: { user: { name: "Ben", color: "blue" } } },
    ],
  });
  expect(presence.list().map((p) => p.id)).toEqual(["peer-1"]);

  const callsBefore = client.setStateCalls.length;
  client.nextId = "self-2";
  client.emit("hello", { type: "hello", key: "room", rev: 2 });
  await flushMicrotasks();
  expect(presence.list()).toEqual([]);
  expect(client.setStateCalls.length).toBeGreaterThan(callsBefore);
  expect(client.setStateCalls.at(-1)).toMatchObject({ active: "text" });

  client.emit("peers", {
    type: "peers",
    peers: [
      { id: "self-2", state: { user: { name: "Ana", color: "red" } } },
      { id: "peer-2", state: { user: { name: "Ben", color: "blue" } } },
    ],
  });
  expect(presence.list().map((p) => p.id)).toEqual(["peer-2"]);
});


test("Presence.update exposes and clears the focused form field", async () => {
  const client = new FakeClient();
  const presence = new Presence(client as unknown as GatewayClient, {
    name: "Ana",
    color: "red",
  });
  presence.start();
  await flushMicrotasks();

  presence.update({ field: "email" });
  await flushMicrotasks();
  expect(client.setStateCalls.at(-1)).toMatchObject({ field: "email" });

  presence.update({ field: null });
  await flushMicrotasks();
  expect(client.setStateCalls.at(-1)).not.toHaveProperty("field");

  presence.update({ field: "notes" });
  await flushMicrotasks();
  presence.update({ field: undefined });
  await flushMicrotasks();
  expect(client.setStateCalls.at(-1)).not.toHaveProperty("field");
});
