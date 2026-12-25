import { parseResponse } from "./api";

export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

export interface RoomFile {
  id: string;
  roomId: string;
  name: string;
  mime: string;
  size: number;
  uploadedBy: string;
  createdAt: number;
}

export interface FileUploadResponse {
  file: RoomFile;
}

export interface FileListResponse {
  files: RoomFile[];
}

const SAFE_INLINE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/pdf",
  "text/plain",
]);

const IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

function baseMime(mime: string): string {
  return mime.split(";")[0].trim().toLowerCase();
}

export function isSafeInlineMime(mime: string): boolean {
  return SAFE_INLINE_MIMES.has(baseMime(mime));
}

export function isImageMime(mime: string): boolean {
  return IMAGE_MIMES.has(baseMime(mime));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  const fixed = value >= 10 ? value.toFixed(1) : value.toFixed(2);
  const trimmed = fixed.replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
  return `${trimmed} ${units[unit]}`;
}

export function formatFileTime(at: number): string {
  if (!at || !Number.isFinite(at)) return "--:--";
  const date = new Date(at);
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

export function fileUrl(
  roomId: string,
  fileId: string,
  share: string,
  inline = false
): string {
  const params = new URLSearchParams({ share });
  if (inline) params.set("inline", "1");
  return `/api/rooms/${encodeURIComponent(roomId)}/files/${encodeURIComponent(fileId)}?${params.toString()}`;
}

export async function listFiles(
  roomId: string,
  share: string
): Promise<RoomFile[]> {
  const qs = new URLSearchParams({ share });
  const res = await fetch(
    `/api/rooms/${encodeURIComponent(roomId)}/files?${qs.toString()}`
  );
  const data = await parseResponse<FileListResponse>(res);
  return Array.isArray(data?.files) ? data.files : [];
}

export async function uploadFile(
  roomId: string,
  share: string,
  file: File,
  uploadedBy: string
): Promise<RoomFile> {
  const form = new FormData();
  form.set("share", share);
  if (uploadedBy.trim()) form.set("uploadedBy", uploadedBy.trim());
  form.set("file", file);
  const res = await fetch(
    `/api/rooms/${encodeURIComponent(roomId)}/files`,
    { method: "POST", body: form }
  );
  const data = await parseResponse<FileUploadResponse>(res);
  return data.file;
}

export async function deleteFile(
  roomId: string,
  share: string,
  fileId: string
): Promise<void> {
  const qs = new URLSearchParams({ share });
  const res = await fetch(
    `/api/rooms/${encodeURIComponent(roomId)}/files/${encodeURIComponent(fileId)}?${qs.toString()}`,
    { method: "DELETE" }
  );
  await parseResponse<{ ok: boolean }>(res);
}
