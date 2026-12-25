import { expect, test } from "bun:test";
import {
  MAX_UPLOAD_BYTES,
  fileUrl,
  formatBytes,
  formatFileTime,
  isImageMime,
  isSafeInlineMime,
} from "../src/lib/files";

test("formatBytes formats byte sizes with units", () => {
  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(-1)).toBe("0 B");
  expect(formatBytes(Number.NaN)).toBe("0 B");
  expect(formatBytes(512)).toBe("512 B");
  expect(formatBytes(1024)).toBe("1 KB");
  expect(formatBytes(1536)).toBe("1.5 KB");
  expect(formatBytes(15 * 1024 * 1024)).toBe("15 MB");
  expect(formatBytes(MAX_UPLOAD_BYTES + 1)).toBe("15 MB");
  expect(formatBytes(10 * 1024 * 1024)).toBe("10 MB");
});

test("formatFileTime formats local HH:MM and handles invalid input", () => {
  const at = new Date(2024, 0, 1, 9, 5, 0).getTime();
  expect(formatFileTime(at)).toBe("09:05");
  expect(formatFileTime(0)).toBe("--:--");
  expect(formatFileTime(Number.NaN)).toBe("--:--");
});

test("isSafeInlineMime allows only safe preview types", () => {
  for (const mime of [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "text/plain",
    "text/plain; charset=utf-8",
    "application/pdf",
    "IMAGE/PNG",
  ]) {
    expect(isSafeInlineMime(mime)).toBe(true);
  }
  for (const mime of [
    "image/svg+xml",
    "text/html",
    "application/xhtml+xml",
    "application/javascript",
    "application/octet-stream",
    "",
  ]) {
    expect(isSafeInlineMime(mime)).toBe(false);
  }
});

test("isImageMime recognizes safe raster images only", () => {
  expect(isImageMime("image/png")).toBe(true);
  expect(isImageMime("image/jpeg")).toBe(true);
  expect(isImageMime("image/svg+xml")).toBe(false);
  expect(isImageMime("application/pdf")).toBe(false);
});

test("fileUrl builds download and inline URLs with encoded ids", () => {
  expect(fileUrl("room-1", "file-a", "tok en")).toBe(
    "/api/rooms/room-1/files/file-a?share=tok+en"
  );
  expect(fileUrl("room-1", "file-a", "tok en", true)).toBe(
    "/api/rooms/room-1/files/file-a?share=tok+en&inline=1"
  );
  expect(fileUrl("r/1", "f/2", "abc", false)).toBe(
    "/api/rooms/r%2F1/files/f%2F2?share=abc"
  );
});
