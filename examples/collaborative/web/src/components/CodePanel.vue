<script setup lang="ts">
import {
  computed,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { basicSetup } from "codemirror";
import { EditorState, Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { javascript } from "@codemirror/lang-javascript";
import { markdown } from "@codemirror/lang-markdown";
import { json } from "@codemirror/lang-json";
import { yCollab, ySyncFacet } from "y-codemirror.next";
import type { PresencePeer } from "../lib/presence";
import { useRoomContext } from "../lib/room-context";
import { extractChannelAwareness, YjsSync } from "../lib/yjs";
import {
  copyTextToClipboard,
  downloadTextFile,
  safeFilename,
} from "../lib/export";

const props = defineProps<{ readOnly: boolean }>();
const ctx = useRoomContext();

type CodeLanguage = "typescript" | "markdown" | "json";

interface CodeFile {
  id: "main.ts" | "notes.md" | "data.json";
  label: string;
  channel: string;
  language: CodeLanguage;
}

const FILES: readonly CodeFile[] = [
  {
    id: "main.ts",
    label: "main.ts",
    channel: "code:main.ts",
    language: "typescript",
  },
  {
    id: "notes.md",
    label: "notes.md",
    channel: "code:notes.md",
    language: "markdown",
  },
  {
    id: "data.json",
    label: "data.json",
    channel: "code:data.json",
    language: "json",
  },
];

type CodeFileId = CodeFile["id"];

interface FileSession {
  file: CodeFile;
  ydoc: Y.Doc;
  awareness: Awareness;
  ytext: Y.Text;
  sync: YjsSync;
  undo: Y.UndoManager;
  view: EditorView | null;
  trackedOrigin: unknown;
  offs: Array<() => void>;
}

const readOnly = computed(() => props.readOnly || ctx.readOnly.value);
const activeFile = ref<CodeFileId>("main.ts");
const editorHost = ref<HTMLElement | null>(null);
const undoVersion = ref(0);
const exportFeedback = ref("");

const sessions = new Map<CodeFileId, FileSession>();
let mounted = false;
let scrollTimer: ReturnType<typeof setTimeout> | null = null;
let feedbackTimer: ReturnType<typeof setTimeout> | null = null;

const activeFileMeta = computed<CodeFile>(
  () => FILES.find((file) => file.id === activeFile.value) ?? FILES[0]
);

const followedPeer = computed<PresencePeer | null>(() => {
  const id = ctx.followingId.value;
  if (!id) return null;
  return ctx.peers.value.find((peer) => peer.id === id) ?? null;
});

const followedFile = computed<CodeFileId | null>(() => {
  const peer = followedPeer.value;
  if (!peer || peer.state.active !== "code") return null;
  const file = peer.state.file;
  if (typeof file !== "string") return null;
  return FILES.some((entry) => entry.id === file) ? (file as CodeFileId) : null;
});

const canUndo = computed(() => {
  void undoVersion.value;
  const session = sessions.get(activeFile.value);
  return !readOnly.value && Boolean(session?.undo.canUndo());
});

const canRedo = computed(() => {
  void undoVersion.value;
  const session = sessions.get(activeFile.value);
  return !readOnly.value && Boolean(session?.undo.canRedo());
});

const connectionLabel = computed(() => {
  switch (ctx.status.value) {
    case "connected":
      return "Connected";
    case "connecting":
      return "Connecting…";
    case "disconnected":
      return "Reconnecting…";
    default:
      return "Connection error";
  }
});

function currentProfile(): { name: string; color: string } {
  const profile = ctx.profile.value ?? ctx.presence.value?.profile;
  return {
    name: profile?.name || "Guest",
    color: profile?.color || "hsl(220 70% 45%)",
  };
}

function languageFor(language: CodeLanguage) {
  switch (language) {
    case "typescript":
      return javascript({ typescript: true });
    case "markdown":
      return markdown();
    case "json":
      return json();
  }
}

function refreshUndoState(): void {
  undoVersion.value += 1;
}

function activeContent(): string {
  const session = sessions.get(activeFile.value);
  return session?.ytext.toString() ?? "";
}

function showExportFeedback(message: string): void {
  exportFeedback.value = message;
  if (feedbackTimer !== null) clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => {
    feedbackTimer = null;
    exportFeedback.value = "";
  }, 1800);
}

async function copyActiveFile(): Promise<void> {
  const ok = await copyTextToClipboard(activeContent());
  showExportFeedback(ok ? "Copied" : "Copy failed");
}

function downloadActiveFile(): void {
  const name = safeFilename(activeFileMeta.value.label, "code.txt");
  const ok = downloadTextFile(name, activeContent(), "text/plain;charset=utf-8");
  showExportFeedback(ok ? `Downloaded ${name}` : "Download failed");
}

function updatePresenceForFile(forceActive = false): void {
  const presence = ctx.presence.value;
  if (!presence) return;
  if (forceActive || ctx.activeTab.value === "code") {
    presence.update({ active: "code", file: activeFile.value });
  } else {
    presence.update({ file: activeFile.value });
  }
}

function runUndo(): void {
  if (readOnly.value) return;
  const session = sessions.get(activeFile.value);
  if (session?.undo.canUndo()) {
    session.undo.undo();
    refreshUndoState();
  }
}

function runRedo(): void {
  if (readOnly.value) return;
  const session = sessions.get(activeFile.value);
  if (session?.undo.canRedo()) {
    session.undo.redo();
    refreshUndoState();
  }
}

function destroyView(session: FileSession): void {
  if (session.trackedOrigin !== null) {
    session.undo.removeTrackedOrigin(session.trackedOrigin);
    session.trackedOrigin = null;
  }
  if (session.view) {
    const view = session.view;
    session.view = null;
    view.destroy();
  }
}

function teardownSessions(): void {
  if (scrollTimer !== null) {
    clearTimeout(scrollTimer);
    scrollTimer = null;
  }
  if (feedbackTimer !== null) {
    clearTimeout(feedbackTimer);
    feedbackTimer = null;
  }
  exportFeedback.value = "";
  for (const session of sessions.values()) {
    destroyView(session);
  }
  for (const session of sessions.values()) {
    for (const off of session.offs.splice(0)) off();
    session.sync.destroy();
    session.undo.destroy();
    session.awareness.destroy();
    session.ydoc.destroy();
  }
  sessions.clear();
  refreshUndoState();
}

function scheduleFollowScroll(): void {
  if (!ctx.followingId.value) return;
  if (scrollTimer !== null) clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => {
    scrollTimer = null;
    scrollToFollowedCursor();
  }, 30);
}

function scrollToFollowedCursor(): void {
  const peer = followedPeer.value;
  if (!peer || peer.state.active !== "code") return;
  if (peer.state.file !== activeFile.value) return;
  const session = sessions.get(activeFile.value);
  if (!session?.view) return;
  const clients = extractChannelAwareness(
    peer.state.awareness,
    session.sync.channel
  );
  const states = session.awareness.getStates();
  for (const key of Object.keys(clients)) {
    const clientId = Number(key);
    const state = states.get(clientId) as
      | { cursor?: { anchor?: unknown; head?: unknown } }
      | undefined;
    const cursor = state?.cursor;
    if (!cursor?.head) continue;
    try {
      const relative = Y.createRelativePositionFromJSON(cursor.head);
      const absolute = Y.createAbsolutePositionFromRelativePosition(
        relative,
        session.ydoc
      );
      if (!absolute || absolute.type !== session.ytext) continue;
      const max = session.view.state.doc.length;
      const pos = Math.max(0, Math.min(absolute.index, max));
      session.view.dispatch({
        effects: EditorView.scrollIntoView(pos, { y: "center" }),
      });
      return;
    } catch {
      // ignore invalid relative positions from peers
    }
  }
}

function mountActiveView(): void {
  if (!mounted) return;
  for (const session of sessions.values()) {
    destroyView(session);
  }
  const session = sessions.get(activeFile.value);
  const host = editorHost.value;
  if (!session || !host) return;
  host.innerHTML = "";

  const extensions = [
    basicSetup,
    Prec.high(
      keymap.of([
        {
          key: "Mod-z",
          run: () => {
            runUndo();
            return true;
          },
        },
        {
          key: "Mod-Shift-z",
          run: () => {
            runRedo();
            return true;
          },
        },
        {
          key: "Mod-y",
          run: () => {
            runRedo();
            return true;
          },
        },
      ])
    ),
    languageFor(session.file.language),
    EditorView.lineWrapping,
    EditorView.editable.of(!readOnly.value),
    yCollab(session.ytext, session.awareness, { undoManager: false }),
  ];

  const view = new EditorView({
    state: EditorState.create({
      doc: session.ytext.toString(),
      extensions,
    }),
    parent: host,
  });
  session.view = view;
  const origin = view.state.facet(ySyncFacet);
  session.trackedOrigin = origin;
  session.undo.addTrackedOrigin(origin);
  refreshUndoState();
  scheduleFollowScroll();
}

function initSessions(): void {
  teardownSessions();
  const client = ctx.client.value;
  if (!client) return;
  const presence = ctx.presence.value;
  const profile = currentProfile();

  for (const file of FILES) {
    const ydoc = new Y.Doc();
    const awareness = new Awareness(ydoc);
    awareness.setLocalStateField("user", { ...profile });
    const ytext = ydoc.getText("content");
    const undo = new Y.UndoManager(ytext, {
      trackedOrigins: new Set<unknown>(),
      captureTimeout: 500,
    });
    const session: FileSession = {
      file,
      ydoc,
      awareness,
      ytext,
      sync: null as unknown as YjsSync,
      undo,
      view: null,
      trackedOrigin: null,
      offs: [],
    };
    const sync = new YjsSync({
      client,
      channel: file.channel,
      doc: ydoc,
      awareness,
      readOnly: readOnly.value,
      maxRows: 200,
      stateHost: presence,
    });
    session.sync = sync;

    const onStackChange = () => {
      if (activeFile.value === file.id) refreshUndoState();
    };
    for (const event of [
      "stack-item-added",
      "stack-item-popped",
      "stack-item-updated",
      "stack-cleared",
    ] as const) {
      undo.on(event, onStackChange);
      session.offs.push(() => undo.off(event, onStackChange));
    }

    const onAwarenessChange = () => {
      if (activeFile.value === file.id && ctx.followingId.value) {
        scheduleFollowScroll();
      }
    };
    awareness.on("change", onAwarenessChange);
    session.offs.push(() => awareness.off("change", onAwarenessChange));

    sync.start();
    sessions.set(file.id, session);
  }

  refreshUndoState();
  updatePresenceForFile(ctx.activeTab.value === "code");
  mountActiveView();
}

function selectFile(id: CodeFileId): void {
  if (activeFile.value !== id) {
    activeFile.value = id;
    mountActiveView();
    refreshUndoState();
  }
  updatePresenceForFile(true);
}

onMounted(() => {
  mounted = true;
  initSessions();
});

onBeforeUnmount(() => {
  mounted = false;
  teardownSessions();
});

watch(
  [() => ctx.client.value, () => ctx.presence.value, readOnly],
  () => {
    if (mounted) initSessions();
  }
);

let lastProfileKey = "";
watch(
  () => ctx.profile.value,
  (profile) => {
    if (!profile) return;
    const key = `${profile.name}\u0000${profile.color}`;
    if (key === lastProfileKey) return;
    lastProfileKey = key;
    const user = currentProfile();
    for (const session of sessions.values()) {
      session.awareness.setLocalStateField("user", { ...user });
    }
  }
);

watch(
  () => ctx.activeTab.value,
  (tab) => {
    if (tab === "code") {
      updatePresenceForFile(true);
      scheduleFollowScroll();
    }
  }
);

watch(followedFile, (file) => {
  if (!file) return;
  if (activeFile.value !== file) {
    activeFile.value = file;
    mountActiveView();
    refreshUndoState();
    updatePresenceForFile(true);
  }
  scheduleFollowScroll();
});

watch(
  () => ctx.followingId.value,
  () => {
    if (ctx.followingId.value) scheduleFollowScroll();
  }
);

watch(
  () => ctx.peers.value,
  () => {
    if (ctx.followingId.value) scheduleFollowScroll();
  }
);
</script>

<template>
  <section class="panel card code-panel" data-testid="code-panel">
    <div class="panel-head">
      <div>
        <h2>Code</h2>
        <p class="muted small">
          Collaborative CodeMirror editor with Yjs and follow mode.
        </p>
      </div>
      <span class="role-badge" :class="readOnly ? 'viewer' : 'editor'">
        {{ readOnly ? "Read-only" : "Editable" }}
      </span>
    </div>

    <div class="code-tabs" role="tablist" aria-label="Code files">
      <button
        v-for="file in FILES"
        :key="file.id"
        :data-testid="`code-tab-${file.id}`"
        type="button"
        role="tab"
        class="code-tab"
        :class="{ active: activeFile === file.id }"
        :aria-selected="activeFile === file.id"
        @click="selectFile(file.id)"
      >
        {{ file.label }}
      </button>
    </div>

    <div class="code-toolbar">
      <div class="code-toolbar-actions">
        <button
          class="secondary-button code-toolbar-button"
          type="button"
          data-testid="code-undo"
          title="Undo local edit (Ctrl/Cmd+Z)"
          :disabled="!canUndo || readOnly"
          @click="runUndo"
        >
          Undo
        </button>
        <button
          class="secondary-button code-toolbar-button"
          type="button"
          data-testid="code-redo"
          title="Redo local edit (Ctrl/Cmd+Shift+Z)"
          :disabled="!canRedo || readOnly"
          @click="runRedo"
        >
          Redo
        </button>
        <button
          class="secondary-button code-toolbar-button"
          type="button"
          data-testid="code-copy"
          :title="`Copy ${activeFileMeta.label}`"
          :aria-label="`Copy ${activeFileMeta.label} to clipboard`"
          @click="copyActiveFile"
        >
          Copy
        </button>
        <button
          class="secondary-button code-toolbar-button"
          type="button"
          data-testid="code-download"
          :title="`Download ${activeFileMeta.label}`"
          :aria-label="`Download ${activeFileMeta.label}`"
          @click="downloadActiveFile"
        >
          Download
        </button>
        <span class="export-feedback" role="status" aria-live="polite">
          {{ exportFeedback }}
        </span>
      </div>
      <div class="code-status">
        <span class="code-status-file">{{ activeFileMeta.label }}</span>
        <span class="code-status-sep">·</span>
        <span>{{ connectionLabel }}</span>
        <span class="code-status-sep">·</span>
        <span>{{ readOnly ? "Read-only" : "Editable" }}</span>
      </div>
    </div>

    <div
      ref="editorHost"
      data-testid="code-editor-host"
      class="code-editor"
      :class="{ readonly: readOnly }"
      :data-file="activeFileMeta.id"
      aria-label="Code editor"
    />
  </section>
</template>
