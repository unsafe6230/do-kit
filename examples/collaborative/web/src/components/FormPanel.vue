<script setup lang="ts">
import {
  computed,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
  type Ref,
} from "vue";
import {
  finalizeForm,
  getFinalizedForm,
  type FormRecord,
} from "../lib/api";
import {
  FIELD_KEYS,
  FORM_FIELDS,
  FORM_FIELD_PREFIX,
  FORM_META_KEY,
  buildFinalizePayload,
  createFormHistory,
  emptyFieldErrors,
  extractFormValues,
  fieldStorageKey,
  isFieldKey,
  isFormValid,
  normalizeFormData,
  normalizeFieldRecord,
  normalizeFormMeta,
  pushFormHistory,
  redoFormHistory,
  undoFormHistory,
  validateForm,
  type FieldKey,
  type FormFieldRecord,
  type FormHistoryState,
  type FormMeta,
} from "../lib/form";
import { colorFor } from "../lib/presence";
import { useRoomContext } from "../lib/room-context";
import type { GatewayEvents } from "../lib/gateway";
import FilesPanel from "./FilesPanel.vue";
import {
  buildFormExport,
  copyTextToClipboard,
  downloadTextFile,
  safeFilename,
} from "../lib/export";

const props = defineProps<{
  readOnly: boolean;
  finalized: boolean;
}>();

const ctx = useRoomContext();

const fields = ref<Record<FieldKey, FormFieldRecord | null>>({
  name: null,
  email: null,
  role: null,
  notes: null,
});
const meta = ref<FormMeta>({ status: "draft", createdAt: Date.now() });
const history = ref<FormHistoryState>(createFormHistory());
const touched = ref<Record<FieldKey, boolean>>({
  name: false,
  email: false,
  role: false,
  notes: false,
});
const finalizeAttempted = ref(false);
const focusedField = ref<FieldKey | null>(null);
const saveError = ref("");
const loadError = ref("");
const finalizeError = ref("");
const finalizing = ref(false);
const activeWrites = ref(0);
const exportFeedback = ref("");
const exportError = ref("");

const savedRecords: Record<FieldKey, FormFieldRecord | null> = {
  name: null,
  email: null,
  role: null,
  notes: null,
};
const pendingFields = new Set<FieldKey>();
const timers = new Map<FieldKey, ReturnType<typeof setTimeout>>();
const inFlight = new Map<FieldKey, Promise<boolean>>();

let formGeneration = 0;
let hydrateRun = 0;
let stopGatewayListeners: Array<() => void> = [];
let mounted = false;
let feedbackTimer: ReturnType<typeof setTimeout> | null = null;

const readOnly = computed(() => props.readOnly);
const finalized = computed(
  () => props.finalized || meta.value.status === "finalized"
);
const locked = computed(() => readOnly.value || finalized.value);
const values = computed(() => extractFormValues(fields.value));
const errors = computed(() => validateForm(values.value));
const valid = computed(() => isFormValid(errors.value));
const saving = computed(() => activeWrites.value > 0 || finalizing.value);
const canFinalize = computed(
  () => !locked.value && !saving.value && valid.value
);
const canUndo = computed(
  () =>
    !locked.value &&
    !saving.value &&
    history.value.past.length > 0
);
const canRedo = computed(
  () =>
    !locked.value &&
    !saving.value &&
    history.value.future.length > 0
);

function currentProfileName(): string {
  return ctx.profile.value?.name || ctx.presence.value?.profile.name || "Editor";
}

function formatTime(at: number): string {
  if (!at) return "--:--";
  return new Date(at).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function formatTimestamp(at: number): string {
  if (!at) return "";
  const date = new Date(at);
  return `${date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  })} at ${formatTime(at)}`;
}

function attribution(record: FormFieldRecord | null): string {
  if (!record || !record.by) return "Not set yet";
  return `Edited by ${record.by} · ${formatTime(record.at)}`;
}

function showExportFeedback(message: string): void {
  exportFeedback.value = message;
  if (feedbackTimer !== null) clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => {
    feedbackTimer = null;
    exportFeedback.value = "";
  }, 1800);
}

function finalizedJson(): string {
  const payload = buildFormExport(
    values.value,
    meta.value.finalizedAt,
    ctx.roomId.value
  );
  return JSON.stringify(payload, null, 2);
}

async function copyJson(): Promise<void> {
  exportError.value = "";
  try {
    const ok = await copyTextToClipboard(finalizedJson());
    if (!ok) throw new Error("clipboard unavailable");
    showExportFeedback("Copied JSON");
  } catch {
    exportError.value = "Could not copy the finalized data.";
  }
}

function downloadJson(): void {
  exportError.value = "";
  const base = safeFilename(`form-${ctx.roomId.value}`, "form");
  const ok = downloadTextFile(
    `${base}.json`,
    finalizedJson(),
    "application/json;charset=utf-8"
  );
  if (ok) {
    showExportFeedback("Downloaded JSON");
  } else {
    exportError.value = "Could not download the finalized data.";
  }
}

function inputId(key: FieldKey): string {
  return `form-field-${key}`;
}

function fieldError(key: FieldKey): string {
  return errors.value[key];
}

function showFieldError(key: FieldKey): boolean {
  return Boolean(fieldError(key)) && (touched.value[key] || finalizeAttempted.value);
}

function peersOnField(field: FieldKey) {
  return ctx.peers.value.filter((peer) => peer.state.field === field);
}

function peerLabel(peer: { state: { user?: { name?: string } } }): string {
  return peer.state.user?.name || "Guest";
}

function peerColor(peer: { state: { user?: { name?: string; color?: string } } }): string {
  const name = peer.state.user?.name || "Guest";
  return peer.state.user?.color || colorFor(name);
}

function clearPresenceField(): void {
  if (mounted) {
    ctx.presence.value?.update({ field: undefined });
  }
}

function clearFocusedField(): void {
  if (focusedField.value !== null) {
    focusedField.value = null;
    clearPresenceField();
  }
}

function onFieldFocus(key: FieldKey): void {
  if (locked.value) return;
  focusedField.value = key;
  ctx.presence.value?.update({ field: key });
}

function cancelTimer(key: FieldKey): void {
  const timer = timers.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    timers.delete(key);
  }
}

function cancelAllTimers(): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
}

function scheduleField(key: FieldKey): void {
  cancelTimer(key);
  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key);
      void flushField(key);
    }, 350)
  );
}

function onFieldInput(key: FieldKey, event: Event): void {
  if (locked.value) return;
  const target = event.target as HTMLInputElement | HTMLTextAreaElement | null;
  const value = target?.value ?? "";
  const saved = savedRecords[key];

  if ((saved?.value ?? "") === value) {
    cancelTimer(key);
    pendingFields.delete(key);
    fields.value = { ...fields.value, [key]: saved ?? null };
    return;
  }

  fields.value = {
    ...fields.value,
    [key]: { value, by: currentProfileName(), at: Date.now() },
  };
  pendingFields.add(key);
  scheduleField(key);
}

function onFieldBlur(key: FieldKey): void {
  touched.value = { ...touched.value, [key]: true };
  if (focusedField.value === key) {
    focusedField.value = null;
    clearPresenceField();
  }
  if (!locked.value) void flushField(key);
}

function currentValue(key: FieldKey): string {
  return fields.value[key]?.value ?? "";
}

function savedValue(key: FieldKey): string {
  return savedRecords[key]?.value ?? "";
}

async function flushField(key: FieldKey): Promise<boolean> {
  cancelTimer(key);
  const existing = inFlight.get(key);
  if (existing) return existing;

  const gen = formGeneration;
  if (locked.value) {
    pendingFields.delete(key);
    return true;
  }

  const record = fields.value[key];
  const current = record?.value ?? "";
  const saved = savedRecords[key];
  if ((saved?.value ?? "") === current) {
    pendingFields.delete(key);
    if (saved && record && record.value === saved.value) {
      if (record.by !== saved.by || record.at !== saved.at) {
        fields.value = { ...fields.value, [key]: saved };
      }
    } else if (!saved && record && record.value === "") {
      fields.value = { ...fields.value, [key]: null };
    }
    return true;
  }

  if (!record) {
    pendingFields.delete(key);
    return true;
  }

  const client = ctx.client.value;
  if (!client) {
    saveError.value = "Not connected to the room";
    return false;
  }

  const before = saved ?? null;
  const after: FormFieldRecord = {
    value: current,
    by: currentProfileName(),
    at: Date.now(),
  };

  const holder: { promise?: Promise<boolean> } = {};
  const promise = (async (): Promise<boolean> => {
    activeWrites.value += 1;
    try {
      await client.doOp({
        op: "kv.put",
        key: fieldStorageKey(key),
        value: after,
      });
      if (gen !== formGeneration) return false;
      savedRecords[key] = after;
      if (currentValue(key) === after.value) {
        pendingFields.delete(key);
        fields.value = { ...fields.value, [key]: after };
      } else {
        scheduleField(key);
      }
      if (!locked.value) {
        history.value = pushFormHistory(history.value, {
          field: key,
          before,
          after,
        });
      }
      saveError.value = "";
      return true;
    } catch (err) {
      if (gen === formGeneration) {
        saveError.value =
          err instanceof Error && err.message
            ? err.message
            : "Failed to save field";
      }
      return false;
    } finally {
      if (holder.promise && inFlight.get(key) === holder.promise) {
        inFlight.delete(key);
      }
      if (gen === formGeneration) {
        activeWrites.value = Math.max(0, activeWrites.value - 1);
      }
    }
  })();
  holder.promise = promise;

  inFlight.set(key, promise);
  return promise;
}

async function flushPending(): Promise<boolean> {
  const gen = formGeneration;
  for (const key of timers.keys()) cancelTimer(key);
  let ok = true;
  for (let pass = 0; pass < 10; pass += 1) {
    if (gen !== formGeneration) return false;
    const keys = FIELD_KEYS.filter(
      (key) => pendingFields.has(key) && currentValue(key) !== savedValue(key)
    );
    if (keys.length === 0) {
      pendingFields.clear();
      return ok;
    }
    for (const key of keys) {
      const success = await flushField(key);
      if (!success) ok = false;
    }
    if (!ok) return false;
  }
  return ok;
}

function applyHistoryRecord(field: FieldKey, record: FormFieldRecord | null): void {
  savedRecords[field] = record;
  fields.value = { ...fields.value, [field]: record };
}

async function applyRestoredRecord(
  field: FieldKey,
  record: FormFieldRecord | null
): Promise<boolean> {
  const client = ctx.client.value;
  if (!client || locked.value) return false;
  const gen = formGeneration;
  const next: FormFieldRecord | null = record
    ? { value: record.value, by: currentProfileName(), at: Date.now() }
    : null;

  activeWrites.value += 1;
  try {
    if (next) {
      await client.doOp({
        op: "kv.put",
        key: fieldStorageKey(field),
        value: next,
      });
    } else {
      await client.doOp({ op: "kv.delete", key: fieldStorageKey(field) });
    }
    if (gen !== formGeneration) return false;
    cancelTimer(field);
    pendingFields.delete(field);
    applyHistoryRecord(field, next);
    saveError.value = "";
    return true;
  } catch (err) {
    if (gen === formGeneration) {
      saveError.value =
        err instanceof Error && err.message
          ? err.message
          : "Failed to restore field";
    }
    return false;
  } finally {
    if (gen === formGeneration) {
      activeWrites.value = Math.max(0, activeWrites.value - 1);
    }
  }
}

async function undo(): Promise<void> {
  if (locked.value || saving.value) return;
  if (pendingFields.size > 0) {
    const flushed = await flushPending();
    if (!flushed) return;
  }
  const previous = history.value;
  const result = undoFormHistory(previous);
  if (!result) return;
  history.value = result.state;
  const ok = await applyRestoredRecord(result.entry.field, result.entry.before);
  if (!ok) history.value = previous;
}

async function redo(): Promise<void> {
  if (locked.value || saving.value) return;
  const previous = history.value;
  const result = redoFormHistory(previous);
  if (!result) return;
  history.value = result.state;
  const ok = await applyRestoredRecord(result.entry.field, result.entry.after);
  if (!ok) history.value = previous;
}

function applyFinalizedRecord(record: FormRecord): void {
  const data = normalizeFormData(record.data);
  const next = { ...fields.value };
  for (const key of FIELD_KEYS) {
    const existing = fields.value[key];
    const value = data[key];
    const fieldRecord: FormFieldRecord = {
      value,
      by: existing?.by || "Finalized",
      at: existing?.at || record.finalizedAt,
    };
    next[key] = fieldRecord;
    savedRecords[key] = fieldRecord;
  }
  fields.value = next;
  cancelAllTimers();
  pendingFields.clear();
}

async function onFinalize(): Promise<void> {
  if (locked.value || finalizing.value) return;
  finalizeAttempted.value = true;
  finalizeError.value = "";
  const gen = formGeneration;
  finalizing.value = true;
  try {
    const flushed = await flushPending();
    if (!flushed) return;
    if (!valid.value) return;

    const response = await finalizeForm(
      ctx.roomId.value,
      ctx.share.value,
      buildFinalizePayload(values.value)
    );
    if (gen !== formGeneration) return;
    const record = response.record;
    applyFinalizedRecord(record);
    const finalizedAt = record.finalizedAt || Date.now();
    const nextMeta: FormMeta = {
      status: "finalized",
      createdAt: meta.value.createdAt || Date.now(),
      finalizedAt,
    };
    meta.value = nextMeta;
    ctx.setFinalized(true);

    const client = ctx.client.value;
    if (!readOnly.value && client) {
      try {
        await client.doOp({
          op: "kv.put",
          key: FORM_META_KEY,
          value: nextMeta,
        });
      } catch (err) {
        if (gen === formGeneration) {
          finalizeError.value =
            "Form finalized, but syncing the final status failed: " +
            (err instanceof Error ? err.message : "unknown error");
        }
      }
    }
  } catch (err) {
    if (gen === formGeneration) {
      finalizeError.value =
        err instanceof Error && err.message
          ? err.message
          : "Failed to finalize form";
    }
  } finally {
    if (gen === formGeneration) finalizing.value = false;
  }
}

async function reloadFinalized(): Promise<void> {
  const client = ctx.client.value;
  if (!client) return;
  const gen = formGeneration;
  try {
    const record = await getFinalizedForm(ctx.roomId.value, ctx.share.value);
    if (gen !== formGeneration) return;
    applyFinalizedRecord(record);
    ctx.setFinalized(true);
    const nextMeta: FormMeta = {
      ...meta.value,
      status: "finalized",
      finalizedAt: meta.value.finalizedAt || record.finalizedAt,
    };
    meta.value = nextMeta;
  } catch {
    // Another peer may have updated KV metadata first; SQLite stays source.
  }
}

function handleChange(msg: GatewayEvents["change"]): void {
  if (!msg.body) {
    void hydrate();
    return;
  }
  const body = msg.body;
  const key = typeof body.key === "string" ? body.key : "";
  if (!key.startsWith("form:")) return;

  if (msg.op === "kv.put") {
    if (key === FORM_META_KEY) {
      const incoming = normalizeFormMeta(body.value);
      if (!incoming) return;
      meta.value = incoming;
      if (incoming.status === "finalized") {
        ctx.setFinalized(true);
        void reloadFinalized();
      }
      return;
    }
    if (key.startsWith(FORM_FIELD_PREFIX)) {
      const field = key.slice(FORM_FIELD_PREFIX.length);
      if (!isFieldKey(field)) return;
      const incoming = normalizeFieldRecord(body.value);
      if (!incoming) return;
      if (pendingFields.has(field)) return;
      if (
        focusedField.value === field &&
        currentValue(field) !== savedValue(field)
      ) {
        return;
      }
      savedRecords[field] = incoming;
      fields.value = { ...fields.value, [field]: incoming };
    }
    return;
  }

  if (msg.op === "kv.delete") {
    if (key === FORM_META_KEY) return;
    if (!key.startsWith(FORM_FIELD_PREFIX)) return;
    const field = key.slice(FORM_FIELD_PREFIX.length);
    if (!isFieldKey(field)) return;
    if (pendingFields.has(field)) return;
    savedRecords[field] = null;
    fields.value = { ...fields.value, [field]: null };
  }
}

function stopGatewayListenersNow(): void {
  for (const off of stopGatewayListeners.splice(0)) off();
}

function resetFormState(): void {
  formGeneration += 1;
  hydrateRun += 1;
  cancelAllTimers();
  pendingFields.clear();
  inFlight.clear();
  for (const key of FIELD_KEYS) savedRecords[key] = null;
  fields.value = { name: null, email: null, role: null, notes: null };
  meta.value = { status: "draft", createdAt: Date.now() };
  history.value = createFormHistory();
  touched.value = { name: false, email: false, role: false, notes: false };
  finalizeAttempted.value = false;
  saveError.value = "";
  loadError.value = "";
  finalizeError.value = "";
  finalizing.value = false;
  activeWrites.value = 0;
  focusedField.value = null;
  clearPresenceField();
}

async function hydrate(): Promise<void> {
  const client = ctx.client.value;
  if (!client) return;
  const gen = formGeneration;
  const run = ++hydrateRun;
  const room = ctx.roomId.value;
  const share = ctx.share.value;
  if (!room || !share) return;
  loadError.value = "";

  try {
    const [metaRes, listRes, finalizedRes] = await Promise.all([
      client.doOp<{ found?: boolean; value?: unknown }>({
        op: "kv.get",
        key: FORM_META_KEY,
      }),
      client.doOp<{
        entries?: Array<{ key?: string; value?: unknown }>;
      }>({
        op: "kv.list",
        prefix: FORM_FIELD_PREFIX,
      }),
      getFinalizedForm(room, share).catch(() => null),
    ]);

    if (
      gen !== formGeneration ||
      run !== hydrateRun ||
      client !== ctx.client.value
    ) {
      return;
    }

    const rawMeta = metaRes?.found ? normalizeFormMeta(metaRes.value) : null;
    const now = Date.now();
    let finalizedFromServer = false;
    let finalizedAt: number | undefined;
    if (finalizedRes && typeof finalizedRes.finalizedAt === "number") {
      finalizedFromServer = true;
      finalizedAt = finalizedRes.finalizedAt;
    }
    if (rawMeta?.status === "finalized") {
      finalizedFromServer = true;
      finalizedAt = rawMeta.finalizedAt ?? finalizedAt;
    }

    let nextMeta: FormMeta;
    if (rawMeta) {
      nextMeta = { ...rawMeta };
      if (finalizedFromServer) {
        nextMeta = {
          ...nextMeta,
          status: "finalized",
          finalizedAt: nextMeta.finalizedAt ?? finalizedAt ?? now,
        };
      }
    } else if (finalizedFromServer) {
      nextMeta = {
        status: "finalized",
        createdAt: now,
        finalizedAt: finalizedAt ?? now,
      };
    } else {
      nextMeta = { status: "draft", createdAt: now };
    }
    if (nextMeta.status === "finalized" && nextMeta.finalizedAt === undefined) {
      nextMeta = { ...nextMeta, finalizedAt: finalizedAt ?? now };
    }

    const metaNeedsWrite =
      !rawMeta ||
      (nextMeta.status === "finalized" &&
        (rawMeta.status !== "finalized" ||
          rawMeta.finalizedAt !== nextMeta.finalizedAt));

    meta.value = nextMeta;
    if (nextMeta.status === "finalized") {
      ctx.setFinalized(true);
    }

    const kvFields: Record<FieldKey, FormFieldRecord | null> = {
      name: null,
      email: null,
      role: null,
      notes: null,
    };
    for (const entry of listRes?.entries ?? []) {
      if (!entry || typeof entry.key !== "string") continue;
      if (!entry.key.startsWith(FORM_FIELD_PREFIX)) continue;
      const field = entry.key.slice(FORM_FIELD_PREFIX.length);
      if (!isFieldKey(field)) continue;
      const record = normalizeFieldRecord(entry.value);
      if (record) kvFields[field] = record;
    }

    const remoteFields: Record<FieldKey, FormFieldRecord | null> = {
      ...kvFields,
    };
    if (finalizedRes) {
      const data = normalizeFormData(finalizedRes.data);
      for (const key of FIELD_KEYS) {
        const existing = kvFields[key];
        remoteFields[key] = {
          value: data[key],
          by: existing?.by || "Finalized",
          at: existing?.at ?? finalizedRes.finalizedAt,
        };
      }
    }

    const nextFields = { ...fields.value };
    for (const key of FIELD_KEYS) {
      const remote = remoteFields[key];
      savedRecords[key] = remote;
      if (pendingFields.has(key)) {
        if (!nextFields[key]) nextFields[key] = remote;
      } else {
        nextFields[key] = remote;
      }
    }
    fields.value = nextFields;

    if (metaNeedsWrite && !readOnly.value) {
      try {
        await client.doOp({
          op: "kv.put",
          key: FORM_META_KEY,
          value: nextMeta,
        });
      } catch (err) {
        if (gen === formGeneration && run === hydrateRun) {
          loadError.value =
            err instanceof Error && err.message
              ? err.message
              : "Failed to sync form metadata";
        }
      }
    }
  } catch (err) {
    if (gen === formGeneration && run === hydrateRun) {
      loadError.value =
        err instanceof Error && err.message
          ? err.message
          : "Failed to load form";
    }
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (ctx.activeTab.value !== "form") return;
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
  const target = event.target as HTMLElement | null;
  if (target) {
    const tag = target.tagName;
    if (
      tag === "INPUT" ||
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      target.isContentEditable
    ) {
      return;
    }
  }
  const key = event.key.toLowerCase();
  if (key === "z") {
    event.preventDefault();
    if (event.shiftKey) void redo();
    else void undo();
  } else if (key === "y") {
    event.preventDefault();
    void redo();
  }
}

watch(
  () => [ctx.client.value, ctx.roomId.value, ctx.share.value] as const,
  ([client]) => {
    stopGatewayListenersNow();
    resetFormState();
    if (!client) return;
    stopGatewayListeners.push(
      client.on("hello", () => {
        void hydrate().then(() => {
          if (pendingFields.size > 0) void flushPending();
        });
      }),
      client.on("change", handleChange)
    );
    if (client.hasHello) {
      void hydrate().then(() => {
        if (pendingFields.size > 0) void flushPending();
      });
    }
  },
  { immediate: true }
);

watch(finalized, (isFinalized) => {
  if (!isFinalized) return;
  cancelAllTimers();
  pendingFields.clear();
  history.value = createFormHistory();
  clearFocusedField();
});

watch(
  () => ctx.activeTab.value,
  (tab) => {
    if (tab !== "form") clearFocusedField();
  }
);

onMounted(() => {
  mounted = true;
  window.addEventListener("keydown", onKeydown);
});

onBeforeUnmount(() => {
  mounted = false;
  window.removeEventListener("keydown", onKeydown);
  stopGatewayListenersNow();
  clearPresenceField();
  cancelAllTimers();
  if (feedbackTimer !== null) {
    clearTimeout(feedbackTimer);
    feedbackTimer = null;
  }
  formGeneration += 1;
});
</script>

<template>
  <section class="panel card form-panel" data-testid="form-panel">
    <div class="panel-head">
      <div>
        <h2>Form</h2>
        <p class="muted small">
          Collaborative form draft and finalize workflow.
        </p>
      </div>
      <div class="form-badges">
        <span class="role-badge" :class="readOnly ? 'viewer' : 'editor'">
          {{ readOnly ? "Read-only" : "Editable" }}
        </span>
        <span v-if="finalized" class="role-badge finalized">Finalized</span>
      </div>
    </div>

    <div v-if="finalized" class="form-banner success" data-testid="form-finalized" role="status">
      <strong>Form finalized</strong>
      <span v-if="meta.finalizedAt" class="muted small">
        {{ formatTimestamp(meta.finalizedAt) }}
      </span>
      <div class="form-export-actions">
        <button
          class="secondary-button form-export-button"
          type="button"
          data-testid="form-copy-json"
          aria-label="Copy finalized form data as JSON"
          @click="copyJson"
        >
          Copy JSON
        </button>
        <button
          class="secondary-button form-export-button"
          type="button"
          data-testid="form-download-json"
          aria-label="Download finalized form data as JSON"
          @click="downloadJson"
        >
          Download JSON
        </button>
        <span class="export-feedback" role="status" aria-live="polite">
          {{ exportFeedback }}
        </span>
      </div>
    </div>
    <p v-if="exportError" class="error-text" role="alert">{{ exportError }}</p>

    <div v-if="readOnly" class="form-banner info" data-testid="form-readonly" role="note">
      Read-only — viewers can't edit or finalize this form.
    </div>

    <div v-if="loadError" class="error-banner form-error-row" role="alert">
      <span>{{ loadError }}</span>
      <button
        class="secondary-button"
        type="button"
        @click="hydrate"
      >
        Retry
      </button>
    </div>

    <div v-if="saveError" class="error-banner form-error-row" role="alert">
      <span>{{ saveError }}</span>
      <button
        class="secondary-button"
        type="button"
        :disabled="saving || locked"
        @click="flushPending"
      >
        Retry save
      </button>
    </div>

    <div v-if="finalizeError" class="error-banner form-error-row" role="alert">
      <span>{{ finalizeError }}</span>
      <button
        class="secondary-button"
        type="button"
        :disabled="saving || locked"
        @click="onFinalize"
      >
        Retry finalize
      </button>
    </div>

    <div class="form-toolbar">
      <div class="form-toolbar-group">
        <button
          class="secondary-button"
          type="button"
          data-testid="form-undo"
          :disabled="!canUndo"
          title="Undo (Ctrl/Cmd+Z)"
          @click="undo"
        >
          Undo
        </button>
        <button
          class="secondary-button"
          type="button"
          data-testid="form-redo"
          :disabled="!canRedo"
          title="Redo (Ctrl/Cmd+Shift+Z or Ctrl/Cmd+Y)"
          @click="redo"
        >
          Redo
        </button>
      </div>
      <div class="form-toolbar-group">
        <span v-if="saving" class="muted small" aria-live="polite">
          {{ finalizing ? "Finalizing…" : "Saving…" }}
        </span>
        <button
          class="primary-button"
          type="button"
          data-testid="form-finalize"
          :disabled="!canFinalize"
          @click="onFinalize"
        >
          {{ finalizing ? "Finalizing…" : "Finalize" }}
        </button>
      </div>
    </div>

    <form class="form-grid" novalidate @submit.prevent="onFinalize">
      <div
        v-for="def in FORM_FIELDS"
        :key="def.key"
        class="form-field"
        :class="{
          invalid: showFieldError(def.key),
          focused: focusedField === def.key,
          wide: def.multiline,
        }"
      >
        <div class="form-field-head">
          <label :for="inputId(def.key)">
            {{ def.label }}
            <span v-if="def.required" class="form-required" aria-hidden="true">*</span>
            <span v-if="def.required" class="sr-only">(required)</span>
          </label>
          <div
            v-if="peersOnField(def.key).length > 0"
            class="field-presence"
            :aria-label="`Peers editing ${def.label}`"
          >
            <span
              v-for="peer in peersOnField(def.key)"
              :key="peer.id"
              class="field-presence-chip"
              :style="{ backgroundColor: peerColor(peer) }"
              :title="`${peerLabel(peer)} is focused on ${def.label}`"
            >
              {{ peerLabel(peer) }}
            </span>
          </div>
        </div>

        <textarea
          v-if="def.multiline"
          :id="inputId(def.key)"
          :name="def.key"
          rows="4"
          :value="fields[def.key]?.value ?? ''"
          :placeholder="def.placeholder"
          :disabled="locked"
          :readonly="locked"
          :aria-invalid="showFieldError(def.key) ? 'true' : 'false'"
          :aria-describedby="
            showFieldError(def.key)
              ? `${inputId(def.key)}-error ${inputId(def.key)}-meta`
              : `${inputId(def.key)}-meta`
          "
          @input="onFieldInput(def.key, $event)"
          @focus="onFieldFocus(def.key)"
          @blur="onFieldBlur(def.key)"
        />
        <input
          v-else
          :id="inputId(def.key)"
          :name="def.key"
          :type="def.type ?? 'text'"
          :autocomplete="def.autocomplete"
          :value="fields[def.key]?.value ?? ''"
          :placeholder="def.placeholder"
          :disabled="locked"
          :readonly="locked"
          :aria-invalid="showFieldError(def.key) ? 'true' : 'false'"
          :aria-describedby="
            showFieldError(def.key)
              ? `${inputId(def.key)}-error ${inputId(def.key)}-meta`
              : `${inputId(def.key)}-meta`
          "
          @input="onFieldInput(def.key, $event)"
          @focus="onFieldFocus(def.key)"
          @blur="onFieldBlur(def.key)"
        />

        <p
          v-if="showFieldError(def.key)"
          :id="`${inputId(def.key)}-error`"
          class="error-text form-field-error"
          role="alert"
        >
          {{ fieldError(def.key) }}
        </p>
        <p :id="`${inputId(def.key)}-meta`" class="muted small form-attribution">
          {{ attribution(fields[def.key]) }}
        </p>
      </div>
    </form>

    <section
      class="form-attachments"
      data-testid="form-attachments"
      aria-labelledby="form-attachments-title"
    >
      <div class="form-attachments-head">
        <div>
          <h3 id="form-attachments-title">Attachments</h3>
          <p class="muted small">
            Shared room files stored on the app server. Files sync live across
            editors and viewers.
          </p>
        </div>
        <span class="role-badge" :class="readOnly ? 'viewer' : 'editor'">
          {{ readOnly ? "Read-only" : "Editable" }}
        </span>
      </div>
      <FilesPanel :key="`${ctx.roomId.value}:${ctx.share.value}`" />
    </section>
  </section>
</template>
