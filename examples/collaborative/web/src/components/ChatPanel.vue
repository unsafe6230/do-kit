<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import {
  CHAT_LIMIT,
  mergeChatMessages,
  normalizeChatMessage,
  normalizeChatSnapshot,
  sortChatMessages,
  type ChatMessage,
  type ChatSnapshot,
} from "../lib/chat";
import { useRoomContext } from "../lib/room-context";
import { StreamChannel } from "../lib/stream";
import { colorFor } from "../lib/presence";

interface LocalMessage extends ChatMessage {
  status: "pending" | "failed";
  error?: string;
}

type DisplayMessage = ChatMessage & {
  status?: "pending" | "failed";
  error?: string;
};

const ctx = useRoomContext();
const messages = ref<ChatMessage[]>([]);
const local = ref<LocalMessage[]>([]);
const draft = ref("");
const sendError = ref("");
const ready = ref(false);
const listEl = ref<HTMLElement | null>(null);
const nearBottom = ref(true);
const ownIds = new Set<string>();

let channel: StreamChannel<ChatMessage | ChatSnapshot> | null = null;
let typingTimer: ReturnType<typeof setTimeout> | null = null;
let typingActive = false;

const readOnly = computed(() => ctx.readOnly.value);
const isChatActive = computed(() => ctx.activeTab.value === "chat");
const canSend = computed(
  () => !readOnly.value && !!ctx.client.value && draft.value.trim().length > 0
);

const displayed = computed<DisplayMessage[]>(() => {
  const confirmed = new Set(messages.value.map((m) => m.id));
  const pending = local.value.filter((m) => !confirmed.has(m.id));
  return sortChatMessages<DisplayMessage>([...messages.value, ...pending]);
});

const typingNames = computed(() =>
  ctx.peers.value
    .filter((peer) => peer.state.typing && peer.state.user?.name)
    .map((peer) => peer.state.user?.name as string)
);

const typingLabel = computed(() => {
  const names = [...new Set(typingNames.value)];
  if (names.length === 0) return "";
  if (names.length === 1) return `${names[0]} is typing…`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing…`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]} are typing…`;
});

function initial(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed[0].toUpperCase() : "?";
}

function formatTime(at: number): string {
  if (!at) return "--:--";
  return new Date(at).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function isOwn(message: ChatMessage): boolean {
  if (ownIds.has(message.id)) return true;
  const profile = ctx.profile.value;
  return (
    !!profile &&
    profile.name === message.user.name &&
    profile.color === message.user.color
  );
}

function rememberOwn(id: string): void {
  ownIds.add(id);
  if (ownIds.size > 300) {
    const first = ownIds.values().next().value;
    if (typeof first === "string") ownIds.delete(first);
  }
}

function reconcileLocal(): void {
  if (local.value.length === 0) return;
  const confirmed = new Set(messages.value.map((m) => m.id));
  const next = local.value.filter((m) => !confirmed.has(m.id));
  if (next.length !== local.value.length) local.value = next;
}

function appendConfirmed(
  incoming: ChatMessage[],
  source: "snapshot" | "entry" | "event"
): void {
  if (incoming.length === 0) return;
  const existing = new Set(messages.value.map((m) => m.id));
  const wasReady = ready.value;
  const fresh = incoming.filter((m) => !existing.has(m.id));
  messages.value = mergeChatMessages(messages.value, incoming);
  reconcileLocal();
  if (source === "snapshot" || !wasReady || isChatActive.value) return;
  for (const message of fresh) {
    if (!ownIds.has(message.id)) ctx.notifyChatMessage();
  }
}

function onScroll(): void {
  const el = listEl.value;
  if (!el) return;
  nearBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 80;
}

async function scrollToBottom(force = false): Promise<void> {
  await nextTick();
  const el = listEl.value;
  if (!el) return;
  if (force || nearBottom.value) {
    el.scrollTop = el.scrollHeight;
    nearBottom.value = true;
  }
}

function stopTyping(): void {
  if (typingTimer !== null) {
    clearTimeout(typingTimer);
    typingTimer = null;
  }
  if (typingActive) {
    typingActive = false;
    ctx.presence.value?.update({ typing: false });
  }
}

function onDraftInput(): void {
  if (readOnly.value) return;
  const presence = ctx.presence.value;
  if (!presence) return;
  if (!typingActive) {
    typingActive = true;
    presence.update({ typing: true });
  }
  if (typingTimer !== null) clearTimeout(typingTimer);
  typingTimer = setTimeout(() => {
    typingTimer = null;
    typingActive = false;
    ctx.presence.value?.update({ typing: false });
  }, 1500);
}

async function publish(message: ChatMessage): Promise<void> {
  const client = ctx.client.value;
  if (!client) {
    sendError.value = "Not connected to the room";
    return;
  }
  sendError.value = "";
  local.value = [
    ...local.value.filter((m) => m.id !== message.id),
    { ...message, status: "pending" },
  ];
  try {
    await client.pub("chat", message, true);
    if (!messages.value.some((m) => m.id === message.id)) {
      messages.value = mergeChatMessages(messages.value, [message]);
    }
    local.value = local.value.filter((m) => m.id !== message.id);
  } catch (err) {
    const reason =
      err instanceof Error && err.message ? err.message : "Failed to send";
    if (messages.value.some((m) => m.id === message.id)) {
      local.value = local.value.filter((m) => m.id !== message.id);
      return;
    }
    local.value = local.value.map((m) =>
      m.id === message.id ? { ...m, status: "failed", error: reason } : m
    );
    sendError.value = reason;
  }
}

async function send(): Promise<void> {
  if (!canSend.value) return;
  const presence = ctx.presence.value;
  if (!presence) return;
  const text = draft.value.trim();
  if (!text) return;
  stopTyping();
  const message: ChatMessage = {
    id: crypto.randomUUID(),
    user: { name: presence.profile.name, color: presence.profile.color },
    text,
    at: Date.now(),
  };
  rememberOwn(message.id);
  draft.value = "";
  await publish(message);
  if (nearBottom.value) void scrollToBottom();
}

async function retry(message: DisplayMessage): Promise<void> {
  if (readOnly.value || !ctx.client.value) return;
  rememberOwn(message.id);
  await publish({
    id: message.id,
    user: message.user,
    text: message.text,
    at: message.at,
  });
}

function onComposerKeydown(event: KeyboardEvent): void {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void send();
  }
}

function stopStream(): void {
  if (channel) {
    channel.stop();
    channel = null;
  }
  messages.value = [];
  local.value = [];
  ready.value = false;
  sendError.value = "";
  nearBottom.value = true;
  if (typingTimer !== null) {
    clearTimeout(typingTimer);
    typingTimer = null;
  }
  typingActive = false;
}

function startStream(): void {
  const client = ctx.client.value;
  if (!client) return;
  const next = new StreamChannel<ChatMessage | ChatSnapshot>(client, "chat", {
    maxRows: CHAT_LIMIT,
    configure: false,
    handlers: {
      onSnapshot: (snapshot) => {
        appendConfirmed(normalizeChatSnapshot(snapshot), "snapshot");
      },
      onEntry: (entry) => {
        const message = normalizeChatMessage(entry.data);
        if (message) appendConfirmed([message], "entry");
      },
      onEvent: (data) => {
        const message = normalizeChatMessage(data);
        if (message) appendConfirmed([message], "event");
      },
      onLog: () => {
        ready.value = true;
      },
      getSnapshot: () => ({
        messages: messages.value.slice(-CHAT_LIMIT),
      }),
    },
  });
  channel = next;
  next.start();
}

watch(
  () => [ctx.client.value, ctx.roomId.value] as const,
  ([client]) => {
    stopStream();
    if (client) startStream();
  },
  { immediate: true }
);

watch(
  () => displayed.value.length,
  () => {
    void scrollToBottom();
  }
);

watch(isChatActive, (active) => {
  if (active) {
    nearBottom.value = true;
    void scrollToBottom(true);
  }
});

onBeforeUnmount(() => {
  stopStream();
  if (typingActive) {
    typingActive = false;
    ctx.presence.value?.update({ typing: false });
  }
});
</script>

<template>
  <section class="panel card chat-panel" data-testid="chat-panel">
    <div class="panel-head">
      <div>
        <h2>Chat</h2>
        <p class="muted small">Persistent room chat using gateway streams.</p>
      </div>
      <span class="role-badge" :class="readOnly ? 'viewer' : 'editor'">
        {{ readOnly ? "Read-only" : "Editable" }}
      </span>
    </div>

    <div ref="listEl" class="chat-messages" data-testid="chat-messages" @scroll="onScroll">
      <div v-if="displayed.length === 0" class="chat-empty">
        <p>No messages yet.</p>
        <p class="muted small">
          {{
            readOnly
              ? "Messages in this room will appear here."
              : "Say hello to get the conversation started."
          }}
        </p>
      </div>
      <article
        v-for="message in displayed"
        :key="message.id"
        class="chat-message"
        data-testid="chat-message"
        :data-message-user="message.user.name"
        :class="{ own: isOwn(message), failed: message.status === 'failed' }"
      >
        <span
          class="chat-avatar"
          :style="{ backgroundColor: message.user.color || colorFor(message.user.name) }"
          aria-hidden="true"
        >
          {{ initial(message.user.name) }}
        </span>
        <div class="chat-body">
          <div class="chat-meta">
            <span class="chat-name">
              {{ isOwn(message) ? "You" : message.user.name }}
            </span>
            <span class="chat-time">{{ formatTime(message.at) }}</span>
            <span v-if="message.status === 'pending'" class="chat-state">
              Sending…
            </span>
            <span
              v-else-if="message.status === 'failed'"
              class="chat-state failed"
            >
              Not sent
            </span>
          </div>
          <p class="chat-text" data-testid="chat-text">{{ message.text }}</p>
          <div v-if="message.status === 'failed'" class="chat-retry-row">
            <span class="chat-error">{{ message.error || "Failed to send" }}</span>
            <button
              class="secondary-button chat-retry"
              type="button"
              :disabled="!ctx.client.value"
              @click="retry(message)"
            >
              Retry
            </button>
          </div>
        </div>
      </article>
    </div>

    <p v-if="typingLabel" class="typing-indicator" aria-live="polite">
      {{ typingLabel }}
    </p>

    <p v-if="sendError" class="error-text" role="alert">{{ sendError }}</p>

    <div v-if="readOnly" class="chat-readonly" data-testid="chat-readonly">
      Read-only — viewers can't send messages
    </div>
    <form v-else class="chat-composer" data-testid="chat-composer" @submit.prevent="send">
      <textarea
        v-model="draft"
        data-testid="chat-input"
        rows="3"
        maxlength="4000"
        placeholder="Write a message…"
        aria-label="Chat message"
        @input="onDraftInput"
        @keydown="onComposerKeydown"
      />
      <div class="chat-composer-actions">
        <span class="muted small">Enter to send · Shift+Enter for a new line</span>
        <button class="primary-button" type="submit" data-testid="chat-send" :disabled="!canSend">
          Send
        </button>
      </div>
    </form>
  </section>
</template>
