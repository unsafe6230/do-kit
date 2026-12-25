import { expect, test } from "bun:test";
import {
  ACTIVITY_LIMIT,
  activityFromChange,
  appendActivity,
  createActivityEntry,
  diffPeers,
  fieldLabelForKey,
  formatActivityTime,
  latestActivities,
  type ActivityPeer,
} from "../src/lib/activity";

test("createActivityEntry fills defaults and trims text", () => {
  const entry = createActivityEntry({
    kind: "presence",
    text: "  Ben joined the room  ",
    at: 1000,
    color: "red",
  });
  expect(entry.id).toBeTruthy();
  expect(entry.at).toBe(1000);
  expect(entry.kind).toBe("presence");
  expect(entry.text).toBe("Ben joined the room");
  expect(entry.color).toBe("red");

  const other = createActivityEntry({
    id: "custom",
    kind: "system",
    text: "   ",
    at: Number.NaN,
  });
  expect(other.id).toBe("custom");
  expect(other.text).toBe("Activity");
  expect(Number.isFinite(other.at)).toBe(true);
  expect(other.color).toBeUndefined();
});

test("appendActivity caps entries and latestActivities shows newest first", () => {
  let entries = [
    createActivityEntry({ id: "first", kind: "system", text: "first", at: 1 }),
  ];
  for (let i = 1; i <= ACTIVITY_LIMIT + 5; i += 1) {
    entries = appendActivity(
      entries,
      createActivityEntry({
        id: `entry-${i}`,
        kind: "form",
        text: `edit ${i}`,
        at: i,
      })
    );
  }
  expect(entries).toHaveLength(ACTIVITY_LIMIT);
  expect(entries[0].id).toBe("entry-6");
  expect(entries.at(-1)?.id).toBe(`entry-${ACTIVITY_LIMIT + 5}`);

  const latest = latestActivities(entries, 3);
  expect(latest.map((entry) => entry.id)).toEqual([
    `entry-${ACTIVITY_LIMIT + 5}`,
    `entry-${ACTIVITY_LIMIT + 4}`,
    `entry-${ACTIVITY_LIMIT + 3}`,
  ]);
});

test("field labels map form field keys", () => {
  expect(fieldLabelForKey("name")).toBe("Full name");
  expect(fieldLabelForKey("form:f:email")).toBe("Email address");
  expect(fieldLabelForKey("form:f:role")).toBe("Role");
  expect(fieldLabelForKey("form:f:notes")).toBe("Notes");
  expect(fieldLabelForKey("form:f:unknown")).toBeNull();
});

test("activityFromChange derives form edit and finalize entries", () => {
  expect(
    activityFromChange({
      op: "kv.put",
      body: {
        op: "kv.put",
        key: "form:f:email",
        value: { value: "ada@example.com", by: "Ana", at: 10 },
      },
    })
  ).toEqual({ kind: "form", text: "Ana edited Email address" });

  expect(
    activityFromChange({
      op: "kv.delete",
      body: { op: "kv.delete", key: "form:f:notes" },
    })
  ).toEqual({ kind: "form", text: "Someone edited Notes" });

  expect(
    activityFromChange({
      op: "kv.put",
      body: {
        op: "kv.put",
        key: "form:meta",
        value: { status: "finalized", createdAt: 1, finalizedAt: 2 },
      },
    })
  ).toEqual({ kind: "form", text: "Someone finalized the form" });

  expect(
    activityFromChange({
      body: {
        op: "kv.put",
        key: "form:meta",
        value: { status: "finalized", createdAt: 1, by: "Ben" },
      },
    })
  ).toEqual({ kind: "form", text: "Ben finalized the form" });

  expect(
    activityFromChange({
      op: "kv.put",
      body: { op: "kv.put", key: "form:meta", value: { status: "draft" } },
    })
  ).toBeNull();
  expect(
    activityFromChange({
      op: "kv.put",
      body: { op: "kv.put", key: "other:key", value: { status: "finalized" } },
    })
  ).toBeNull();
  expect(
    activityFromChange({
      op: "pub",
      body: { op: "pub", key: "form:f:name", value: { by: "Ana" } },
    })
  ).toBeNull();
});

test("diffPeers skips initial snapshot, then reports joins and leaves", () => {
  const initialPeers: ActivityPeer[] = [
    { id: "p1", name: "Ana", color: "red" },
    { id: "p2", name: "Ben", color: "blue" },
  ];
  const first = diffPeers(null, initialPeers);
  expect(first.joined).toEqual([]);
  expect(first.left).toEqual([]);
  expect([...first.next.keys()]).toEqual(["p1", "p2"]);

  const nextPeers: ActivityPeer[] = [
    { id: "p2", name: "Ben", color: "blue" },
    { id: "p3", name: "Cy", color: "green" },
  ];
  const second = diffPeers(first.next, nextPeers);
  expect(second.joined.map((peer) => peer.id)).toEqual(["p3"]);
  expect(second.left.map((peer) => peer.id)).toEqual(["p1"]);
  expect([...second.next.keys()]).toEqual(["p2", "p3"]);
});

test("formatActivityTime formats HH:MM", () => {
  const at = new Date(2024, 0, 1, 9, 5, 0).getTime();
  expect(formatActivityTime(at)).toBe("09:05");
  expect(formatActivityTime(0)).toBe("--:--");
});
