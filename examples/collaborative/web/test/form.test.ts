import { expect, test } from "bun:test";
import {
  HISTORY_LIMIT,
  buildFinalizePayload,
  createFormHistory,
  fieldStorageKey,
  normalizeFieldRecord,
  normalizeFormData,
  normalizeFormMeta,
  pushFormHistory,
  redoFormHistory,
  undoFormHistory,
  validateForm,
  type FormFieldRecord,
} from "../src/lib/form";

function rec(
  value: string,
  by = "Ana",
  at = 1000
): FormFieldRecord {
  return { value, by, at };
}

test("validateForm requires name and a basic email", () => {
  const empty = validateForm({ name: "", email: "", role: "", notes: "" });
  expect(empty.name).toBeTruthy();
  expect(empty.email).toBeTruthy();
  expect(empty.role).toBe("");
  expect(empty.notes).toBe("");

  const bad = validateForm({
    name: "Ada",
    email: "not-an-email",
    role: "Engineer",
    notes: "hi",
  });
  expect(bad.name).toBe("");
  expect(bad.email).toBeTruthy();

  const ok = validateForm({
    name: "  Ada Lovelace ",
    email: " ada@example.com ",
    role: "",
    notes: "Optional notes",
  });
  expect(ok).toEqual({ name: "", email: "", role: "", notes: "" });
});

test("normalizeFieldRecord and normalizeFormMeta validate payloads", () => {
  expect(normalizeFieldRecord(null)).toBeNull();
  expect(normalizeFieldRecord({ value: 1, by: "Ana", at: 1 })).toBeNull();
  expect(normalizeFieldRecord({ value: "Ada", by: "Ana", at: Number.NaN })).toBeNull();
  expect(normalizeFieldRecord({ value: "Ada", by: "Ana", at: 5 })).toEqual({
    value: "Ada",
    by: "Ana",
    at: 5,
  });

  expect(normalizeFormMeta({ status: "other", createdAt: 1 })).toBeNull();
  expect(normalizeFormMeta({ status: "draft", createdAt: 1 })).toEqual({
    status: "draft",
    createdAt: 1,
  });
  expect(
    normalizeFormMeta({ status: "finalized", createdAt: 1, finalizedAt: 2 })
  ).toEqual({ status: "finalized", createdAt: 1, finalizedAt: 2 });
  expect(
    normalizeFormMeta({ status: "finalized", createdAt: 1, finalizedAt: "x" })
  ).toBeNull();
});

test("normalizeFormData and buildFinalizePayload normalize field payloads", () => {
  expect(
    normalizeFormData({ name: "Ada", email: 42, role: null, notes: "Note" })
  ).toEqual({ name: "Ada", email: "", role: "", notes: "Note" });
  expect(
    buildFinalizePayload({
      name: "  Ada ",
      email: " ada@example.com ",
      role: "Engineer",
      notes: "Keep spacing ",
    })
  ).toEqual({
    name: "Ada",
    email: "ada@example.com",
    role: "Engineer",
    notes: "Keep spacing ",
  });
  expect(fieldStorageKey("notes")).toBe("form:f:notes");
});

test("undo and redo stack track before/after and clear future on new edit", () => {
  let state = createFormHistory();
  const first = {
    field: "name" as const,
    before: null,
    after: rec("Ada", "Ana", 10),
  };
  const second = {
    field: "name" as const,
    before: rec("Ada", "Ana", 10),
    after: rec("Ada Lovelace", "Ana", 20),
  };

  state = pushFormHistory(state, first);
  state = pushFormHistory(state, second);
  expect(state.past).toHaveLength(2);
  expect(state.past[0].before).toBeNull();
  expect(state.past[1].before).toEqual(first.after);

  const undone = undoFormHistory(state);
  expect(undone?.entry).toEqual(second);
  expect(undone?.entry.before?.value).toBe("Ada");
  state = undone!.state;
  expect(state.past).toHaveLength(1);
  expect(state.future).toHaveLength(1);

  const redone = redoFormHistory(state);
  expect(redone?.entry).toEqual(second);
  expect(redone?.entry.after?.value).toBe("Ada Lovelace");
  state = redone!.state;
  expect(state.past).toHaveLength(2);
  expect(state.future).toHaveLength(0);

  const branch = {
    field: "email" as const,
    before: null,
    after: rec("ada@example.com", "Ana", 30),
  };
  state = undoFormHistory(state)!.state;
  state = pushFormHistory(state, branch);
  expect(state.future).toHaveLength(0);
  expect(state.past.map((entry) => entry.field)).toEqual(["name", "email"]);
});

test("history is bounded to the configured limit", () => {
  let state = createFormHistory();
  for (let i = 0; i < HISTORY_LIMIT + 7; i += 1) {
    state = pushFormHistory(state, {
      field: "notes",
      before: i === 0 ? null : rec(`v${i - 1}`, "Ana", i),
      after: rec(`v${i}`, "Ana", i + 1),
    });
  }
  expect(state.past).toHaveLength(HISTORY_LIMIT);
  expect(state.past[0].after?.value).toBe(`v7`);
  expect(state.past.at(-1)?.after?.value).toBe(`v${HISTORY_LIMIT + 6}`);

  expect(undoFormHistory(createFormHistory())).toBeNull();
  expect(redoFormHistory(createFormHistory())).toBeNull();
});
