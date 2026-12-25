<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import {
  EditorContent,
  Extension,
  useEditor,
} from "@tiptap/vue-3";
import StarterKit from "@tiptap/starter-kit";
import Collaboration from "@tiptap/extension-collaboration";
import CollaborationCursor from "@tiptap/extension-collaboration-cursor";
import Link from "@tiptap/extension-link";
import {
  defaultDeleteFilter,
  defaultProtectedNodes,
  ySyncPluginKey,
} from "y-prosemirror";
import { colorFor } from "../lib/presence";
import { useRoomContext } from "../lib/room-context";
import { YjsSync } from "../lib/yjs";
import {
  copyTextToClipboard,
  downloadTextFile,
  wrapHtmlDocument,
} from "../lib/export";

const props = defineProps<{ readOnly: boolean }>();
const ctx = useRoomContext();

const readOnly = computed(() => props.readOnly || ctx.readOnly.value);

const ydoc = new Y.Doc();
const awareness = new Awareness(ydoc);
const fragment = ydoc.getXmlFragment("default");
const undoManager = new Y.UndoManager(fragment, {
  trackedOrigins: new Set<unknown>([ySyncPluginKey]),
  deleteFilter: (item) => defaultDeleteFilter(item, defaultProtectedNodes),
  captureTimeout: 500,
});

function currentUser(): { name: string; color: string } {
  const profile = ctx.profile.value ?? ctx.presence.value?.profile;
  const name = profile?.name || "Guest";
  return {
    name,
    color: profile?.color || colorFor(name),
  };
}

awareness.setLocalStateField("user", currentUser());

const canUndo = ref(false);
const canRedo = ref(false);
const uiVersion = ref(0);
const exportFeedback = ref("");
const undoOffs: Array<() => void> = [];
let feedbackTimer: ReturnType<typeof setTimeout> | null = null;

function refreshUndo(): void {
  canUndo.value = !readOnly.value && undoManager.canUndo();
  canRedo.value = !readOnly.value && undoManager.canRedo();
}

for (const event of [
  "stack-item-added",
  "stack-item-popped",
  "stack-item-updated",
  "stack-cleared",
] as const) {
  const handler = () => refreshUndo();
  undoManager.on(event, handler);
  undoOffs.push(() => undoManager.off(event, handler));
}

function runUndo(): void {
  if (readOnly.value) return;
  if (undoManager.canUndo()) undoManager.undo();
  refreshUndo();
}

function runRedo(): void {
  if (readOnly.value) return;
  if (undoManager.canRedo()) undoManager.redo();
  refreshUndo();
}

const LocalHistoryKeymap = Extension.create({
  name: "localCollaborativeHistory",
  priority: 1001,
  addKeyboardShortcuts() {
    return {
      "Mod-z": () => {
        runUndo();
        return true;
      },
      "Shift-Mod-z": () => {
        runRedo();
        return true;
      },
      "Mod-y": () => {
        runRedo();
        return true;
      },
    };
  },
});

let sync: YjsSync | null = null;

function stopSync(): void {
  if (sync) {
    sync.destroy();
    sync = null;
  }
}

function startSync(): void {
  stopSync();
  const client = ctx.client.value;
  if (!client) return;
  sync = new YjsSync({
    client,
    channel: "doc:main",
    doc: ydoc,
    awareness,
    readOnly: readOnly.value,
    maxRows: 200,
    stateHost: ctx.presence.value,
  });
  sync.start();
}

onBeforeUnmount(() => {
  stopSync();
  if (feedbackTimer !== null) {
    clearTimeout(feedbackTimer);
    feedbackTimer = null;
  }
  for (const off of undoOffs.splice(0)) off();
});

const editor = useEditor({
  editable: !readOnly.value,
  extensions: [
    StarterKit.configure({ history: false }),
    Link.configure({
      openOnClick: false,
      autolink: true,
      HTMLAttributes: { rel: "noopener noreferrer", target: "_blank" },
    }),
    LocalHistoryKeymap,
    Collaboration.configure({
      document: ydoc,
      field: "default",
      yUndoOptions: { undoManager },
    }),
    CollaborationCursor.configure({
      provider: { awareness },
      user: currentUser(),
    }),
  ],
  editorProps: {
    attributes: {
      class: "tiptap-prose",
      "aria-label": "Collaborative rich text editor",
    },
  },
  onTransaction: () => {
    uiVersion.value += 1;
    refreshUndo();
  },
  onCreate: ({ editor: instance }) => {
    const user = currentUser();
    awareness.setLocalStateField("user", user);
    instance.commands.updateUser(user);
  },
});

onBeforeUnmount(() => {
  awareness.destroy();
  ydoc.destroy();
});

watch(
  [() => ctx.client.value, () => ctx.presence.value],
  () => {
    startSync();
  },
  { immediate: true }
);

watch(readOnly, (value) => {
  editor.value?.setEditable(!value);
  refreshUndo();
  startSync();
});

let lastProfileKey = "";
watch(
  () => ctx.profile.value,
  (profile) => {
    if (!profile) return;
    const key = `${profile.name}\u0000${profile.color}`;
    if (key === lastProfileKey) return;
    lastProfileKey = key;
    const user = currentUser();
    awareness.setLocalStateField("user", user);
    editor.value?.commands.updateUser(user);
  }
);

const activeStates = computed(() => {
  void uiVersion.value;
  const instance = editor.value;
  return {
    paragraph: !!instance?.isActive("paragraph"),
    heading1: !!instance?.isActive("heading", { level: 1 }),
    heading2: !!instance?.isActive("heading", { level: 2 }),
    bold: !!instance?.isActive("bold"),
    italic: !!instance?.isActive("italic"),
    strike: !!instance?.isActive("strike"),
    code: !!instance?.isActive("code"),
    blockquote: !!instance?.isActive("blockquote"),
    bulletList: !!instance?.isActive("bulletList"),
    orderedList: !!instance?.isActive("orderedList"),
    codeBlock: !!instance?.isActive("codeBlock"),
    link: !!instance?.isActive("link"),
  };
});

function setParagraph(): void {
  if (readOnly.value) return;
  editor.value?.chain().focus().setParagraph().run();
}

function setHeading(level: 1 | 2): void {
  if (readOnly.value) return;
  editor.value?.chain().focus().toggleHeading({ level }).run();
}

function toggleBold(): void {
  if (readOnly.value) return;
  editor.value?.chain().focus().toggleBold().run();
}

function toggleItalic(): void {
  if (readOnly.value) return;
  editor.value?.chain().focus().toggleItalic().run();
}

function toggleStrike(): void {
  if (readOnly.value) return;
  editor.value?.chain().focus().toggleStrike().run();
}

function toggleCode(): void {
  if (readOnly.value) return;
  editor.value?.chain().focus().toggleCode().run();
}

function toggleBlockquote(): void {
  if (readOnly.value) return;
  editor.value?.chain().focus().toggleBlockquote().run();
}

function toggleBulletList(): void {
  if (readOnly.value) return;
  editor.value?.chain().focus().toggleBulletList().run();
}

function toggleOrderedList(): void {
  if (readOnly.value) return;
  editor.value?.chain().focus().toggleOrderedList().run();
}

function toggleCodeBlock(): void {
  if (readOnly.value) return;
  editor.value?.chain().focus().toggleCodeBlock().run();
}

function setLink(): void {
  if (readOnly.value) return;
  const instance = editor.value;
  if (!instance) return;
  const previous = (instance.getAttributes("link").href as string | undefined) ?? "";
  const input = window.prompt("Link URL", previous);
  if (input === null) return;
  const trimmed = input.trim();
  if (!trimmed) {
    instance.chain().focus().extendMarkRange("link").unsetLink().run();
    return;
  }
  const href = /^(https?:|mailto:|tel:|#|\/)/i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  instance.chain().focus().extendMarkRange("link").setLink({ href }).run();
}

function exportHtmlText(): string {
  const html = editor.value?.getHTML() ?? "";
  return wrapHtmlDocument(html, "Exported document");
}

function showExportFeedback(message: string): void {
  exportFeedback.value = message;
  if (feedbackTimer !== null) clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => {
    feedbackTimer = null;
    exportFeedback.value = "";
  }, 1800);
}

function exportHtml(): void {
  const ok = downloadTextFile(
    "document.html",
    exportHtmlText(),
    "text/html;charset=utf-8"
  );
  showExportFeedback(ok ? "Downloaded document.html" : "Export failed");
}

async function copyHtml(): Promise<void> {
  const ok = await copyTextToClipboard(exportHtmlText());
  showExportFeedback(ok ? "Copied HTML" : "Copy failed");
}
</script>

<template>
  <section class="panel card text-panel" data-testid="text-panel">
    <div class="panel-head">
      <div>
        <h2>Text</h2>
        <p class="muted small">
          Collaborative rich text with TipTap, Yjs, and live cursors.
        </p>
      </div>
      <span class="role-badge" :class="readOnly ? 'viewer' : 'editor'">
        {{ readOnly ? "Read-only" : "Editable" }}
      </span>
    </div>

    <div class="text-toolbar" role="toolbar" aria-label="Text formatting">
      <div class="text-toolbar-group">
        <button
          class="secondary-button text-toolbar-button"
          type="button"
          data-testid="text-undo"
          title="Undo local edit (Ctrl/Cmd+Z)"
          :disabled="readOnly || !canUndo"
          @click="runUndo"
        >
          Undo
        </button>
        <button
          class="secondary-button text-toolbar-button"
          type="button"
          data-testid="text-redo"
          title="Redo local edit (Ctrl/Cmd+Shift+Z)"
          :disabled="readOnly || !canRedo"
          @click="runRedo"
        >
          Redo
        </button>
      </div>

      <div class="text-toolbar-group">
        <button
          class="text-toolbar-button"
          :class="{ active: activeStates.paragraph }"
          type="button"
          title="Paragraph"
          :disabled="readOnly"
          @click="setParagraph"
        >
          Paragraph
        </button>
        <button
          class="text-toolbar-button"
          :class="{ active: activeStates.heading1 }"
          type="button"
          title="Heading 1"
          :disabled="readOnly"
          @click="setHeading(1)"
        >
          H1
        </button>
        <button
          class="text-toolbar-button"
          :class="{ active: activeStates.heading2 }"
          type="button"
          title="Heading 2"
          :disabled="readOnly"
          @click="setHeading(2)"
        >
          H2
        </button>
      </div>

      <div class="text-toolbar-group">
        <button
          class="text-toolbar-button"
          data-testid="text-bold"
          :class="{ active: activeStates.bold }"
          type="button"
          title="Bold"
          :disabled="readOnly"
          @click="toggleBold"
        >
          Bold
        </button>
        <button
          class="text-toolbar-button"
          :class="{ active: activeStates.italic }"
          type="button"
          title="Italic"
          :disabled="readOnly"
          @click="toggleItalic"
        >
          Italic
        </button>
        <button
          class="text-toolbar-button"
          :class="{ active: activeStates.strike }"
          type="button"
          title="Strikethrough"
          :disabled="readOnly"
          @click="toggleStrike"
        >
          Strike
        </button>
        <button
          class="text-toolbar-button"
          :class="{ active: activeStates.code }"
          type="button"
          title="Inline code"
          :disabled="readOnly"
          @click="toggleCode"
        >
          Code
        </button>
      </div>

      <div class="text-toolbar-group">
        <button
          class="text-toolbar-button"
          :class="{ active: activeStates.blockquote }"
          type="button"
          title="Blockquote"
          :disabled="readOnly"
          @click="toggleBlockquote"
        >
          Quote
        </button>
        <button
          class="text-toolbar-button"
          :class="{ active: activeStates.bulletList }"
          type="button"
          title="Bullet list"
          :disabled="readOnly"
          @click="toggleBulletList"
        >
          Bullets
        </button>
        <button
          class="text-toolbar-button"
          :class="{ active: activeStates.orderedList }"
          type="button"
          title="Numbered list"
          :disabled="readOnly"
          @click="toggleOrderedList"
        >
          Numbers
        </button>
        <button
          class="text-toolbar-button"
          :class="{ active: activeStates.codeBlock }"
          type="button"
          title="Code block"
          :disabled="readOnly"
          @click="toggleCodeBlock"
        >
          Code block
        </button>
        <button
          class="text-toolbar-button"
          :class="{ active: activeStates.link }"
          type="button"
          title="Add or edit link"
          :disabled="readOnly"
          @click="setLink"
        >
          Link
        </button>
      </div>

      <div class="text-toolbar-group">
        <button
          class="secondary-button text-toolbar-button"
          type="button"
          data-testid="text-copy"
          title="Copy the document as HTML"
          aria-label="Copy document as HTML"
          @click="copyHtml"
        >
          Copy HTML
        </button>
        <button
          class="secondary-button text-toolbar-button"
          type="button"
          data-testid="text-export"
          title="Download the document as HTML"
          aria-label="Download document as HTML"
          @click="exportHtml"
        >
          Export HTML
        </button>
        <span class="export-feedback" role="status" aria-live="polite">
          {{ exportFeedback }}
        </span>
      </div>
    </div>

    <div class="text-editor-wrap" data-testid="text-editor-wrap" :class="{ readonly: readOnly }">
      <EditorContent
        v-if="editor"
        :editor="editor"
        class="text-editor-content"
      />
    </div>

    <div class="text-status">
      <span>{{ readOnly ? "Read-only" : "Editable" }}</span>
      <span class="code-status-sep">·</span>
      <span>Local undo/redo</span>
      <span class="code-status-sep">·</span>
      <span>Live cursors</span>
    </div>
  </section>
</template>
