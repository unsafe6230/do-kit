import { expect, test } from "bun:test";
import {
  mergeChatMessages,
  normalizeChatMessage,
  normalizeChatSnapshot,
  sortChatMessages,
  type ChatMessage,
} from "../src/lib/chat";

function msg(id: string, at: number, text = id): ChatMessage {
  return {
    id,
    user: { name: "Ana", color: "hsl(10 70% 45%)" },
    text,
    at,
  };
}

test("normalizeChatMessage validates payloads", () => {
  expect(normalizeChatMessage(null)).toBeNull();
  expect(normalizeChatMessage({ id: "", text: "hi", at: 1 })).toBeNull();
  expect(normalizeChatMessage({ id: "a", text: 12, at: 1 })).toBeNull();
  expect(
    normalizeChatMessage({
      id: "a",
      user: { name: "Ana", color: "red" },
      text: "hi",
      at: 123,
    })
  ).toEqual({
    id: "a",
    user: { name: "Ana", color: "red" },
    text: "hi",
    at: 123,
  });
});

test("normalizeChatSnapshot sorts and limits messages", () => {
  const messages = Array.from({ length: 305 }, (_, i) =>
    msg(`m${i}`, i + 1)
  ).reverse();
  const normalized = normalizeChatSnapshot({ messages });
  expect(normalized).toHaveLength(300);
  expect(normalized[0].id).toBe("m5");
  expect(normalized[299].id).toBe("m304");
});

test("mergeChatMessages dedupes by id and sorts by at", () => {
  const base = [msg("b", 20), msg("a", 10)];
  const incoming = [msg("c", 15), msg("a", 10, "updated")];
  const merged = mergeChatMessages(base, incoming);
  expect(merged.map((m) => m.id)).toEqual(["a", "c", "b"]);
  expect(merged[0].text).toBe("updated");
  expect(merged).toHaveLength(3);
});

test("mergeChatMessages keeps the latest limit and does not duplicate", () => {
  const base = Array.from({ length: 300 }, (_, i) => msg(`m${i}`, i + 1));
  const merged = mergeChatMessages(base, [msg("m299", 300), msg("m300", 301)]);
  expect(merged).toHaveLength(300);
  expect(merged[0].id).toBe("m1");
  expect(merged[299].id).toBe("m300");
  expect(sortChatMessages(merged).at(-1)?.id).toBe("m300");
});
