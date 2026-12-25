import { expect, test } from "bun:test";
import {
  buildFormExport,
  safeFilename,
  wrapHtmlDocument,
} from "../src/lib/export";

test("wrapHtmlDocument escapes the title and includes HTML body", () => {
  const html = wrapHtmlDocument("<p>Hello</p>", "<My & Doc>");
  expect(html).toContain("<!doctype html>");
  expect(html).toContain("<title>&lt;My &amp; Doc&gt;</title>");
  expect(html).toContain("<p>Hello</p>");
  expect(wrapHtmlDocument("<p>x</p>")).toContain(
    "<title>Exported document</title>"
  );
});

test("buildFormExport includes fields, room id, and ISO finalized timestamp", () => {
  const payload = buildFormExport(
    { name: "Ada", email: "ada@example.com", role: "Engineer", notes: "Hi" },
    Date.UTC(2024, 0, 2, 3, 4, 5),
    "room-1"
  );
  expect(payload).toEqual({
    name: "Ada",
    email: "ada@example.com",
    role: "Engineer",
    notes: "Hi",
    finalizedAt: "2024-01-02T03:04:05.000Z",
    roomId: "room-1",
  });
  expect(
    buildFormExport(
      { name: "", email: "", role: "", notes: "" },
      undefined,
      "room-2"
    ).finalizedAt
  ).toBeNull();
});

test("safeFilename removes unsafe characters and keeps fallback", () => {
  expect(safeFilename("main.ts")).toBe("main.ts");
  expect(safeFilename("form room/1!.json")).toBe("form-room-1-.json");
  expect(safeFilename("///", "download")).toBe("download");
  expect(safeFilename("")).toBe("download");
});
