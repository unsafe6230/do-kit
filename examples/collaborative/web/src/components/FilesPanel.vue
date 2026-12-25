<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import {
  MAX_UPLOAD_BYTES,
  deleteFile,
  fileUrl,
  formatBytes,
  formatFileTime,
  isImageMime,
  isSafeInlineMime,
  listFiles,
  uploadFile,
  type RoomFile,
} from "../lib/files";
import { useRoomContext } from "../lib/room-context";
import { StreamChannel } from "../lib/stream";

interface FileEvent {
  action?: string;
  id?: string;
}

interface PendingUpload {
  key: string;
  name: string;
  size: number;
  status: "uploading" | "error";
  error?: string;
}

const ctx = useRoomContext();
const files = ref<RoomFile[]>([]);
const pendingUploads = ref<PendingUpload[]>([]);
const loading = ref(true);
const loadError = ref("");
const deleteError = ref("");
const deletingIds = ref<string[]>([]);
const copiedId = ref("");
const dragActive = ref(false);

let channel: StreamChannel<FileEvent> | null = null;
let offHello: (() => void) | null = null;
let reloadTimer: ReturnType<typeof setTimeout> | null = null;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
let copyTimer: ReturnType<typeof setTimeout> | null = null;
let generation = 0;
let pendingSeq = 0;

const readOnly = computed(() => ctx.readOnly.value);
const uploading = computed(() =>
  pendingUploads.value.some((item) => item.status === "uploading")
);

function downloadUrl(file: RoomFile): string {
  return fileUrl(ctx.roomId.value, file.id, ctx.share.value, false);
}

function inlineUrl(file: RoomFile): string {
  return fileUrl(ctx.roomId.value, file.id, ctx.share.value, true);
}

function canPreviewInline(file: RoomFile): boolean {
  return isSafeInlineMime(file.mime);
}

function canPreviewImage(file: RoomFile): boolean {
  return isSafeInlineMime(file.mime) && isImageMime(file.mime);
}

function fileBadge(file: RoomFile): string {
  const dot = file.name.lastIndexOf(".");
  if (dot <= 0 || dot === file.name.length - 1) return "FILE";
  return file.name.slice(dot + 1, dot + 5).toUpperCase();
}

function isDeleting(id: string): boolean {
  return deletingIds.value.includes(id);
}

function cancelScheduledReload(): void {
  if (reloadTimer !== null) {
    clearTimeout(reloadTimer);
    reloadTimer = null;
  }
}

function scheduleReload(delay = 120): void {
  cancelScheduledReload();
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    void loadFiles();
  }, delay);
}

async function loadFiles(): Promise<void> {
  const gen = generation;
  const room = ctx.roomId.value;
  const share = ctx.share.value;
  if (!room || !share) return;
  try {
    const next = await listFiles(room, share);
    if (gen !== generation) return;
    files.value = next;
    loadError.value = "";
  } catch (err) {
    if (gen !== generation) return;
    loadError.value =
      err instanceof Error && err.message
        ? err.message
        : "Failed to load files";
  } finally {
    if (gen === generation) loading.value = false;
  }
}

async function publishFileEvent(
  action: "uploaded" | "deleted",
  id: string
): Promise<void> {
  if (readOnly.value) return;
  const client = ctx.client.value;
  if (!client) return;
  try {
    await client.pub("files", { action, id }, true);
  } catch {
    // The list reload still reflects the server state.
  }
}

function uploaderName(): string {
  return (
    ctx.profile.value?.name ||
    ctx.presence.value?.profile.name ||
    "Guest"
  );
}

function pushUploadError(name: string, message: string): void {
  pendingSeq += 1;
  pendingUploads.value = [
    ...pendingUploads.value,
    {
      key: `local-${Date.now()}-${pendingSeq}`,
      name,
      size: 0,
      status: "error",
      error: message,
    },
  ];
}

function dismissPending(key: string): void {
  pendingUploads.value = pendingUploads.value.filter((item) => item.key !== key);
}

async function processFiles(list: File[]): Promise<void> {
  if (readOnly.value || list.length === 0) return;
  deleteError.value = "";
  const gen = generation;
  for (const file of list) {
    if (gen !== generation || readOnly.value) break;
    if (file.size === 0) {
      pushUploadError(file.name, "File is empty.");
      continue;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      pushUploadError(file.name, "File exceeds the 15 MB limit.");
      continue;
    }
    pendingSeq += 1;
    const key = `upload-${Date.now()}-${pendingSeq}`;
    pendingUploads.value = [
      ...pendingUploads.value,
      {
        key,
        name: file.name,
        size: file.size,
        status: "uploading",
      },
    ];
    try {
      const uploaded = await uploadFile(
        ctx.roomId.value,
        ctx.share.value,
        file,
        uploaderName()
      );
      if (gen !== generation) return;
      pendingUploads.value = pendingUploads.value.filter(
        (item) => item.key !== key
      );
      void publishFileEvent("uploaded", uploaded.id);
      cancelScheduledReload();
      await loadFiles();
    } catch (err) {
      if (gen !== generation) return;
      const message =
        err instanceof Error && err.message
          ? err.message
          : "Upload failed";
      pendingUploads.value = pendingUploads.value.map((item) =>
        item.key === key ? { ...item, status: "error", error: message } : item
      );
    }
  }
}

function onFileInputChange(event: Event): void {
  const input = event.target as HTMLInputElement | null;
  if (!input) return;
  const selected = input.files ? Array.from(input.files) : [];
  input.value = "";
  void processFiles(selected);
}

function onDrop(event: DragEvent): void {
  dragActive.value = false;
  if (readOnly.value) return;
  const dropped = event.dataTransfer?.files;
  if (!dropped || dropped.length === 0) return;
  void processFiles(Array.from(dropped));
}

async function removeFile(file: RoomFile): Promise<void> {
  if (readOnly.value || isDeleting(file.id)) return;
  if (!window.confirm(`Delete "${file.name}"? This cannot be undone.`)) {
    return;
  }
  deleteError.value = "";
  deletingIds.value = [...deletingIds.value, file.id];
  const gen = generation;
  try {
    await deleteFile(ctx.roomId.value, ctx.share.value, file.id);
    if (gen !== generation) return;
    deletingIds.value = deletingIds.value.filter((id) => id !== file.id);
    void publishFileEvent("deleted", file.id);
    cancelScheduledReload();
    await loadFiles();
  } catch (err) {
    if (gen !== generation) return;
    deletingIds.value = deletingIds.value.filter((id) => id !== file.id);
    deleteError.value =
      err instanceof Error && err.message
        ? err.message
        : "Failed to delete file";
  }
}

async function copyLink(file: RoomFile): Promise<void> {
  const link = `${window.location.origin}${downloadUrl(file)}`;
  try {
    await navigator.clipboard.writeText(link);
    copiedId.value = file.id;
    if (copyTimer !== null) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copyTimer = null;
      if (copiedId.value === file.id) copiedId.value = "";
    }, 1500);
  } catch {
    copiedId.value = "";
  }
}

function stopSync(): void {
  generation += 1;
  cancelScheduledReload();
  if (refreshTimer !== null) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  if (channel) {
    channel.stop();
    channel = null;
  }
  if (offHello) {
    offHello();
    offHello = null;
  }
  if (copyTimer !== null) {
    clearTimeout(copyTimer);
    copyTimer = null;
  }
  files.value = [];
  pendingUploads.value = [];
  loading.value = true;
  loadError.value = "";
  deleteError.value = "";
  deletingIds.value = [];
  copiedId.value = "";
  dragActive.value = false;
}

function startSync(): void {
  const client = ctx.client.value;
  if (!client) return;
  generation += 1;
  const next = new StreamChannel<FileEvent>(client, "files", {
    maxRows: 100,
    handlers: {
      onEntry: () => scheduleReload(),
      onEvent: () => scheduleReload(),
      onLog: () => scheduleReload(),
    },
  });
  channel = next;
  offHello = client.on("hello", () => scheduleReload(0));
  next.start();
  void loadFiles();
  refreshTimer = setInterval(() => {
    if (
      ctx.activeTab.value === "form" &&
      document.visibilityState !== "hidden"
    ) {
      void loadFiles();
    }
  }, 3000);
}

watch(
  () => [ctx.client.value, ctx.roomId.value, ctx.share.value] as const,
  ([client]) => {
    stopSync();
    if (client) startSync();
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  stopSync();
});
</script>

<template>
  <section class="files-panel" data-testid="files-panel">
    <div
      v-if="readOnly"
      class="form-banner info files-readonly"
      data-testid="files-readonly"
      role="note"
    >
      Read-only — viewers can list and download files, but only editors can
      upload or delete.
    </div>

    <div
      v-if="!readOnly"
      class="file-upload-zone"
      :class="{ dragging: dragActive }"
      data-testid="files-dropzone"
      @dragenter.prevent="dragActive = true"
      @dragover.prevent="dragActive = true"
      @dragleave.prevent="dragActive = false"
      @drop.prevent="onDrop"
    >
      <input
        id="files-upload-input"
        class="file-upload-input"
        type="file"
        multiple
        data-testid="files-upload-input"
        aria-label="Upload files"
        :disabled="uploading"
        @change="onFileInputChange"
      />
      <span class="file-upload-title">
        {{ uploading ? "Uploading…" : "Choose files" }}
      </span>
      <span class="muted small">
        or drag and drop · 15 MB max per file · multiple files upload one by one
      </span>
    </div>

    <ul
      v-if="pendingUploads.length > 0"
      class="file-pending-list"
      aria-label="Upload progress"
      aria-live="polite"
    >
      <li
        v-for="item in pendingUploads"
        :key="item.key"
        class="file-pending-row"
        :class="item.status"
        data-testid="file-pending-row"
        :data-file-name="item.name"
      >
        <span class="file-pending-name">{{ item.name }}</span>
        <span v-if="item.status === 'uploading'" class="muted small">
          Uploading{{ item.size ? ` · ${formatBytes(item.size)}` : "" }}…
        </span>
        <template v-else>
          <span class="error-text" role="alert">{{ item.error }}</span>
          <button
            class="secondary-button file-action"
            type="button"
            @click="dismissPending(item.key)"
          >
            Dismiss
          </button>
        </template>
      </li>
    </ul>

    <div v-if="loadError" class="error-banner form-error-row" role="alert">
      <span>{{ loadError }}</span>
      <button class="secondary-button" type="button" @click="loadFiles">
        Retry
      </button>
    </div>
    <div v-if="deleteError" class="error-banner form-error-row" role="alert">
      <span>{{ deleteError }}</span>
    </div>

    <div v-if="loading && files.length === 0" class="files-empty muted">
      Loading files…
    </div>
    <div
      v-else-if="files.length === 0"
      class="files-empty"
      data-testid="files-empty"
    >
      <p>No files yet.</p>
      <p class="muted small">
        {{
          readOnly
            ? "Files shared by editors will appear here."
            : "Upload a file to share it with everyone in this room."
        }}
      </p>
    </div>

    <ul v-else class="files-list" data-testid="files-list" aria-label="Room files">
      <li
        v-for="file in files"
        :key="file.id"
        class="file-row"
        data-testid="file-row"
        :data-file-name="file.name"
      >
        <div class="file-thumb">
          <a
            v-if="canPreviewImage(file)"
            :href="inlineUrl(file)"
            target="_blank"
            rel="noopener"
            :aria-label="`Open ${file.name} in a new tab`"
          >
            <img
              :src="inlineUrl(file)"
              :alt="`Preview of ${file.name}`"
              loading="lazy"
              data-testid="file-thumbnail"
            />
          </a>
          <span v-else class="file-badge" aria-hidden="true">
            {{ fileBadge(file) }}
          </span>
        </div>

        <div class="file-info">
          <div class="file-name-line">
            <span class="file-name" data-testid="file-name">{{ file.name }}</span>
            <span class="muted small file-uploader">
              by {{ file.uploadedBy }}
            </span>
          </div>
          <div class="file-meta muted small">
            <span>{{ formatBytes(file.size) }}</span>
            <span aria-hidden="true">·</span>
            <span>{{ formatFileTime(file.createdAt) }}</span>
            <span aria-hidden="true">·</span>
            <span class="file-mime">{{ file.mime || "application/octet-stream" }}</span>
          </div>
        </div>

        <div class="file-actions">
          <a
            v-if="canPreviewInline(file)"
            class="secondary-button file-action"
            :href="inlineUrl(file)"
            target="_blank"
            rel="noopener"
            data-testid="file-open"
            :aria-label="`Open ${file.name} in a new tab`"
          >
            Open
          </a>
          <a
            class="secondary-button file-action"
            :href="downloadUrl(file)"
            :download="file.name"
            data-testid="file-download"
            :aria-label="`Download ${file.name}`"
          >
            Download
          </a>
          <button
            class="secondary-button file-action"
            type="button"
            data-testid="file-copy"
            :aria-label="`Copy link to ${file.name}`"
            @click="copyLink(file)"
          >
            {{ copiedId === file.id ? "Copied" : "Copy link" }}
          </button>
          <button
            v-if="!readOnly"
            class="secondary-button file-action danger"
            type="button"
            data-testid="file-delete"
            :disabled="isDeleting(file.id)"
            :aria-label="`Delete ${file.name}`"
            @click="removeFile(file)"
          >
            {{ isDeleting(file.id) ? "Deleting…" : "Delete" }}
          </button>
        </div>
      </li>
    </ul>
  </section>
</template>
