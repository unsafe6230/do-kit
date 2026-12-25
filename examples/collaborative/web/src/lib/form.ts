export type FieldKey = "name" | "email" | "role" | "notes";

export const FIELD_KEYS: FieldKey[] = ["name", "email", "role", "notes"];

export interface FieldDef {
  key: FieldKey;
  label: string;
  required: boolean;
  multiline: boolean;
  type?: string;
  autocomplete?: string;
  placeholder?: string;
}

export const FORM_FIELDS: FieldDef[] = [
  {
    key: "name",
    label: "Full name",
    required: true,
    multiline: false,
    type: "text",
    autocomplete: "name",
    placeholder: "Ada Lovelace",
  },
  {
    key: "email",
    label: "Email address",
    required: true,
    multiline: false,
    type: "email",
    autocomplete: "email",
    placeholder: "ada@example.com",
  },
  {
    key: "role",
    label: "Role",
    required: false,
    multiline: false,
    type: "text",
    autocomplete: "organization-title",
    placeholder: "Product engineer",
  },
  {
    key: "notes",
    label: "Notes",
    required: false,
    multiline: true,
    placeholder: "Anything else the team should know…",
  },
];

export const FORM_META_KEY = "form:meta";
export const FORM_FIELD_PREFIX = "form:f:";

export interface FormFieldRecord {
  value: string;
  by: string;
  at: number;
}

export interface FormMeta {
  status: "draft" | "finalized";
  createdAt: number;
  finalizedAt?: number;
}

export type FormValues = Record<FieldKey, string>;
export type FormErrors = Record<FieldKey, string>;

export interface FormHistoryEntry {
  field: FieldKey;
  before: FormFieldRecord | null;
  after: FormFieldRecord | null;
}

export interface FormHistoryState {
  past: FormHistoryEntry[];
  future: FormHistoryEntry[];
}

export const HISTORY_LIMIT = 50;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isFieldKey(value: string): value is FieldKey {
  return (FIELD_KEYS as string[]).includes(value);
}

export function fieldStorageKey(field: FieldKey): string {
  return `${FORM_FIELD_PREFIX}${field}`;
}

export function emptyFieldValues(): FormValues {
  return { name: "", email: "", role: "", notes: "" };
}

export function emptyFieldErrors(): FormErrors {
  return { name: "", email: "", role: "", notes: "" };
}

export function extractFormValues(
  records: Record<FieldKey, FormFieldRecord | null>
): FormValues {
  const values = emptyFieldValues();
  for (const key of FIELD_KEYS) {
    values[key] = records[key]?.value ?? "";
  }
  return values;
}

export function validateForm(values: FormValues): FormErrors {
  const errors = emptyFieldErrors();
  if (!values.name.trim()) {
    errors.name = "Full name is required.";
  }
  const email = values.email.trim();
  if (!email) {
    errors.email = "Email address is required.";
  } else if (!EMAIL_RE.test(email)) {
    errors.email = "Enter a valid email address.";
  }
  return errors;
}

export function isFormValid(errors: FormErrors): boolean {
  return FIELD_KEYS.every((key) => !errors[key]);
}

export function normalizeFieldRecord(raw: unknown): FormFieldRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Partial<FormFieldRecord>;
  if (
    typeof record.value !== "string" ||
    typeof record.by !== "string" ||
    typeof record.at !== "number" ||
    !Number.isFinite(record.at)
  ) {
    return null;
  }
  return { value: record.value, by: record.by, at: record.at };
}

export function normalizeFormMeta(raw: unknown): FormMeta | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const meta = raw as Partial<FormMeta>;
  if (meta.status !== "draft" && meta.status !== "finalized") return null;
  if (typeof meta.createdAt !== "number" || !Number.isFinite(meta.createdAt)) {
    return null;
  }
  if (
    meta.finalizedAt !== undefined &&
    (typeof meta.finalizedAt !== "number" || !Number.isFinite(meta.finalizedAt))
  ) {
    return null;
  }
  return {
    status: meta.status,
    createdAt: meta.createdAt,
    ...(meta.finalizedAt !== undefined ? { finalizedAt: meta.finalizedAt } : {}),
  };
}

export function normalizeFormData(raw: unknown): FormValues {
  const values = emptyFieldValues();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return values;
  const data = raw as Record<string, unknown>;
  for (const key of FIELD_KEYS) {
    const value = data[key];
    values[key] = typeof value === "string" ? value : "";
  }
  return values;
}

export function buildFinalizePayload(values: FormValues): FormValues {
  return {
    name: values.name.trim(),
    email: values.email.trim(),
    role: values.role,
    notes: values.notes,
  };
}

export function createFormHistory(): FormHistoryState {
  return { past: [], future: [] };
}

export function pushFormHistory(
  state: FormHistoryState,
  entry: FormHistoryEntry,
  limit = HISTORY_LIMIT
): FormHistoryState {
  const past = [...state.past, entry];
  if (past.length > limit) {
    past.splice(0, past.length - limit);
  }
  return { past, future: [] };
}

export function undoFormHistory(
  state: FormHistoryState
): { state: FormHistoryState; entry: FormHistoryEntry } | null {
  const entry = state.past[state.past.length - 1];
  if (!entry) return null;
  return {
    entry,
    state: {
      past: state.past.slice(0, -1),
      future: [...state.future, entry],
    },
  };
}

export function redoFormHistory(
  state: FormHistoryState
): { state: FormHistoryState; entry: FormHistoryEntry } | null {
  const entry = state.future[state.future.length - 1];
  if (!entry) return null;
  return {
    entry,
    state: {
      past: [...state.past, entry],
      future: state.future.slice(0, -1),
    },
  };
}
