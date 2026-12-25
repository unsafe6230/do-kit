<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  provide,
  ref,
  shallowRef,
  watch,
} from "vue";
import { useRoute } from "vue-router";
import {
  getRoom,
  getTicket,
  loadRememberedLinks,
  type Role,
  type RoomInfoResponse,
} from "../lib/api";
import {
  activityFromChange,
  appendActivity,
  createActivityEntry,
  diffPeers,
  formatActivityTime,
  latestActivities,
  type ActivityEntry,
  type ActivityInput,
  type ActivityPeer,
} from "../lib/activity";
import { GatewayClient } from "../lib/gateway";
import {
  Presence,
  colorFor,
  type PresencePeer,
  type Profile,
} from "../lib/presence";
import {
  ROOM_CONTEXT_KEY,
  type ConnectionStatus,
  type PanelTab,
  type RoomContext,
} from "../lib/room-context";
import PanelFallback from "./PanelFallback.vue";

const FormPanel = defineAsyncComponent({
  loader: () => import("./FormPanel.vue"),
  loadingComponent: PanelFallback,
});
const CodePanel = defineAsyncComponent({
  loader: () => import("./CodePanel.vue"),
  loadingComponent: PanelFallback,
});
const TextPanel = defineAsyncComponent({
  loader: () => import("./TextPanel.vue"),
  loadingComponent: PanelFallback,
});
const ChatPanel = defineAsyncComponent({
  loader: () => import("./ChatPanel.vue"),
  loadingComponent: PanelFallback,
});
const tabs: Array<{ id: PanelTab; label: string }> = [
  { id: "form", label: "Form" },
  { id: "code", label: "Code" },
  { id: "text", label: "Text" },
  { id: "chat", label: "Chat" },
];

const tabLabels: Record<PanelTab, string> = {
  form: "Form",
  code: "Code",
  text: "Text",
  chat: "Chat",
};

const route = useRoute();
const roomId = computed(() => String(route.params.room ?? ""));
const share = computed(() => {
  const value = route.query.share;
  return typeof value === "string" ? value : "";
});
const roomKey = computed(() => `${roomId.value}:${share.value}`);

const loading = ref(true);
const error = ref("");
const info = ref<RoomInfoResponse | null>(null);
const status = ref<ConnectionStatus>("connecting");
const activeTab = ref<PanelTab>("form");
const showShare = ref(false);
const peers = ref<PresencePeer[]>([]);
const profile = ref<Profile | null>(null);
const followingId = ref<string | null>(null);
const unreadChat = ref(0);
const finalized = ref(false);
const copied = ref("");
const showProfile = ref(false);
const profileName = ref("");
const profileError = ref("");
const profileInput = ref<HTMLInputElement | null>(null);
const activityEntries = ref<ActivityEntry[]>([]);
const activityOpen = ref(false);

const client = shallowRef<GatewayClient | null>(null);
const presence = shallowRef<Presence | null>(null);

const knownPeers = ref<Map<string, ActivityPeer> | null>(null);
const seenChanges = new Set<string>();

let stopPresenceListener: (() => void) | null = null;
let stopGatewayListeners: Array<() => void> = [];
let initGeneration = 0;

const recentActivity = computed(() => latestActivities(activityEntries.value));
const profilePreviewColor = computed(() => {
  const name = profileName.value.trim();
  if (name) return colorFor(name);
  return profile.value?.color || "hsl(220 70% 45%)";
});

const role = computed<Role>(() => info.value?.role ?? "editor");
const isViewer = computed(() => role.value === "viewer");
const readOnly = isViewer;
const roleLabel = computed(() =>
  isViewer.value ? "Viewer · Read-only" : "Editor"
);

const statusLabel = computed(() => {
  switch (status.value) {
    case "connected":
      return "Connected";
    case "connecting":
      return "Connecting…";
    case "disconnected":
      return "Disconnected — reconnecting…";
    default:
      return "Connection error";
  }
});

const followedPeer = computed(() => {
  if (!followingId.value) return null;
  return peers.value.find((peer) => peer.id === followingId.value) ?? null;
});

const shareLinks = computed(() => {
  const cached = loadRememberedLinks(roomId.value);
  const current = `${window.location.origin}/s/${roomId.value}?share=${encodeURIComponent(share.value)}`;
  if (cached) {
    const editor = `${window.location.origin}${cached.editor}`;
    const viewer = `${window.location.origin}${cached.viewer}`;
    if (isViewer.value) {
      return { editor: null, viewer };
    }
    return { editor, viewer };
  }
  if (isViewer.value) {
    return { editor: null, viewer: current };
  }
  return { editor: current, viewer: null };
});

function isTab(value: unknown): value is PanelTab {
  return (
    value === "form" ||
    value === "code" ||
    value === "text" ||
    value === "chat"
  );
}

function peerName(peer: PresencePeer): string {
  return peer.state.user?.name || "Guest";
}

function peerColor(peer: PresencePeer): string {
  return peer.state.user?.color || "var(--muted)";
}

function peerActiveLabel(peer: PresencePeer): string {
  const active = peer.state.active;
  return isTab(active) ? tabLabels[active] : "Online";
}

function peerTooltip(peer: PresencePeer): string {
  const parts = [peerName(peer), peerActiveLabel(peer)];
  if (peer.state.file) parts.push(peer.state.file);
  return parts.join(" · ");
}

function clearUnreadChat(): void {
  unreadChat.value = 0;
}

function recordActivity(input: ActivityInput): void {
  const entry = createActivityEntry(input);
  activityEntries.value = appendActivity(activityEntries.value, entry);
}

function openProfile(): void {
  profileName.value = profile.value?.name || "";
  profileError.value = "";
  showProfile.value = true;
  void nextTick(() => profileInput.value?.focus());
}

function closeProfile(): void {
  showProfile.value = false;
  profileError.value = "";
}

function saveProfile(): void {
  const name = profileName.value.trim();
  if (!name) {
    profileError.value = "Enter a display name.";
    return;
  }
  const target = presence.value;
  if (!target) {
    profileError.value = "Not connected to the room yet.";
    return;
  }
  const color = colorFor(name);
  target.setProfile({ name, color });
  profile.value = { ...target.profile };
  recordActivity({
    kind: "system",
    text: `You changed your profile to ${name}`,
    color,
  });
  closeProfile();
}

function handleWindowKeydown(event: KeyboardEvent): void {
  if (event.key !== "Escape") return;
  if (showShare.value) {
    showShare.value = false;
  } else if (showProfile.value) {
    closeProfile();
  }
}

function notifyChatMessage(): void {
  unreadChat.value += 1;
}

function setFinalized(value: boolean): void {
  finalized.value = value;
  if (info.value && info.value.finalized !== value) {
    info.value = { ...info.value, finalized: value };
  }
}

function setActiveTab(tab: PanelTab): void {
  activeTab.value = tab;
  if (tab === "chat") unreadChat.value = 0;
}

function followPeer(peerId: string | null): void {
  if (!peerId) {
    if (followingId.value) stopFollowing();
    return;
  }
  if (followingId.value === peerId) {
    stopFollowing();
    return;
  }
  const peer = peers.value.find((candidate) => candidate.id === peerId);
  if (!peer) return;
  followingId.value = peerId;
  recordActivity({
    kind: "follow",
    text: `You started following ${peerName(peer)}`,
    color: peerColor(peer),
  });
  if (isTab(peer.state.active)) {
    setActiveTab(peer.state.active);
  }
}

function stopFollowing(): void {
  if (followingId.value) {
    const peer = peers.value.find(
      (candidate) => candidate.id === followingId.value
    );
    recordActivity({
      kind: "follow",
      text: peer
        ? `You stopped following ${peerName(peer)}`
        : "You stopped following",
      color: peer ? peerColor(peer) : undefined,
    });
  }
  followingId.value = null;
}

async function copy(value: string | null, key: string): Promise<void> {
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    copied.value = key;
    setTimeout(() => {
      if (copied.value === key) copied.value = "";
    }, 1500);
  } catch {
    copied.value = "";
  }
}

provide(ROOM_CONTEXT_KEY, {
  client,
  presence,
  roomId,
  share,
  role,
  isViewer,
  readOnly,
  status,
  activeTab,
  peers,
  profile,
  followingId,
  unreadChat,
  finalized,
  setFinalized,
  setActiveTab,
  followPeer,
  clearUnreadChat,
  notifyChatMessage,
} satisfies RoomContext);

watch(activeTab, (tab) => {
  presence.value?.update({ active: tab });
  if (tab === "chat") unreadChat.value = 0;
});

watch(peers, (list) => {
  if (status.value === "connected") {
    const snapshot: ActivityPeer[] = list.map((peer) => ({
      id: peer.id,
      name: peerName(peer),
      color: peerColor(peer),
    }));
    const diff = diffPeers(knownPeers.value, snapshot);
    knownPeers.value = diff.next;
    for (const peer of diff.left) {
      recordActivity({
        kind: "presence",
        text: `${peer.name} left the room`,
        color: peer.color,
      });
    }
    for (const peer of diff.joined) {
      recordActivity({
        kind: "presence",
        text: `${peer.name} joined the room`,
        color: peer.color,
      });
    }
  }
  if (!followingId.value) return;
  const followed = list.find((peer) => peer.id === followingId.value);
  if (!followed) {
    followingId.value = null;
    return;
  }
  if (isTab(followed.state.active) && activeTab.value !== followed.state.active) {
    setActiveTab(followed.state.active);
  }
});

async function startGateway(generation: number): Promise<void> {
  const targetRoom = roomId.value;
  const targetShare = share.value;
  const ticket = await getTicket(targetRoom, targetShare);
  if (generation !== initGeneration) return;
  const gateway = new GatewayClient();
  const roomPresence = new Presence(gateway);
  client.value = gateway;
  presence.value = roomPresence;
  profile.value = { ...roomPresence.profile };
  status.value = "connecting";

  stopPresenceListener = roomPresence.onChange(() => {
    const activePresence = presence.value;
    if (!activePresence) return;
    const nextPeers = activePresence.list();
    const previousPeers = peers.value;
    const peersChanged =
      nextPeers.length !== previousPeers.length ||
      nextPeers.some(
        (peer, index) =>
          peer.id !== previousPeers[index]?.id ||
          peer.state !== previousPeers[index]?.state
      );
    if (peersChanged) peers.value = nextPeers;
    const nextProfile = activePresence.profile;
    if (
      !profile.value ||
      profile.value.name !== nextProfile.name ||
      profile.value.color !== nextProfile.color
    ) {
      profile.value = { ...nextProfile };
    }
  });
  knownPeers.value = null;
  seenChanges.clear();
  roomPresence.start();
  roomPresence.update({ active: activeTab.value });

  stopGatewayListeners.push(
    gateway.on("hello", () => {
      status.value = "connected";
    }),
    gateway.on("close", () => {
      status.value = "disconnected";
      followingId.value = null;
      knownPeers.value = null;
    }),
    gateway.on("error", () => {
      if (status.value !== "connected") status.value = "error";
    }),
    gateway.on("change", (msg) => {
      const body = msg.body ?? {};
      const key = typeof body.key === "string" ? body.key : "";
      const sig = `${msg.rev}:${msg.op}:${key}`;
      if (seenChanges.has(sig)) return;
      seenChanges.add(sig);
      if (seenChanges.size > 200) {
        const first = seenChanges.values().next().value;
        if (typeof first === "string") seenChanges.delete(first);
      }
      const entry = activityFromChange(msg);
      if (!entry) return;
      recordActivity({ ...entry, at: Date.now() });
    })
  );

  await gateway.connect(ticket.wsUrl, async () => {
    const fresh = await getTicket(targetRoom, targetShare);
    return fresh.wsUrl;
  });
  if (generation !== initGeneration || client.value !== gateway) {
    gateway.disconnect();
    return;
  }
  status.value = "connected";
}

async function init(): Promise<void> {
  const generation = ++initGeneration;
  loading.value = true;
  error.value = "";
  if (!roomId.value || !share.value) {
    error.value = "Missing room ID or share token.";
    loading.value = false;
    return;
  }
  try {
    const roomInfo = await getRoom(roomId.value, share.value);
    if (generation !== initGeneration) return;
    info.value = roomInfo;
    finalized.value = roomInfo.finalized;
    loading.value = false;
    await startGateway(generation);
  } catch (err) {
    if (generation !== initGeneration) return;
    teardown();
    error.value =
      err instanceof Error ? err.message : "Failed to join this room";
    loading.value = false;
    status.value = "error";
  }
}

function resetRoomState(): void {
  peers.value = [];
  profile.value = null;
  followingId.value = null;
  unreadChat.value = 0;
  finalized.value = false;
  activeTab.value = "form";
  status.value = "connecting";
  activityEntries.value = [];
  activityOpen.value = false;
  knownPeers.value = null;
  seenChanges.clear();
  showProfile.value = false;
  profileError.value = "";
}

function teardown(): void {
  initGeneration += 1;
  stopPresenceListener?.();
  stopPresenceListener = null;
  for (const off of stopGatewayListeners.splice(0)) off();
  presence.value?.stop();
  presence.value = null;
  const oldClient = client.value;
  client.value = null;
  oldClient?.disconnect();
}

onMounted(() => {
  window.addEventListener("keydown", handleWindowKeydown);
  void init();
});

watch(info, (value) => {
  document.title = value?.room.title
    ? `${value.room.title} · Collaborative Workspace`
    : "Collaborative Workspace";
});

watch(
  () => [roomId.value, share.value],
  () => {
    teardown();
    info.value = null;
    resetRoomState();
    void init();
  }
);

onBeforeUnmount(() => {
  window.removeEventListener("keydown", handleWindowKeydown);
  document.title = "Collaborative Workspace";
  teardown();
});
</script>

<template>
  <section class="room-shell">
    <div v-if="loading" class="card state-card">
      <p class="muted">Loading room…</p>
    </div>

    <div v-else-if="error && !info" class="card state-card">
      <h1>Unable to open room</h1>
      <p class="error-text" role="alert">{{ error }}</p>
      <RouterLink class="secondary-button" to="/">Back to home</RouterLink>
    </div>

    <template v-else-if="info">
      <header class="room-header card">
        <div class="room-title-wrap">
          <div class="room-title-line">
            <h1 data-testid="room-title">{{ info.room.title }}</h1>
            <span
              class="role-badge"
              data-testid="role-badge"
              :class="isViewer ? 'viewer' : 'editor'"
            >
              {{ roleLabel }}
            </span>
            <span v-if="finalized" class="role-badge finalized" data-testid="finalized-badge">Finalized</span>
          </div>
          <p class="muted small">
            Room ID: <code>{{ info.room.id }}</code>
          </p>
        </div>

        <div class="room-header-actions">
          <span class="status-pill" data-testid="room-status" :class="status">
            <span class="status-dot" />
            {{ statusLabel }}
          </span>
          <button
            class="secondary-button"
            type="button"
            data-testid="profile-button"
            @click="openProfile"
          >
            Profile
          </button>
          <button
            class="primary-button"
            type="button"
            data-testid="share-button"
            @click="showShare = true"
          >
            Share
          </button>
        </div>
      </header>

      <div class="presence-bar card" data-testid="presence-bar">
        <span class="muted small">Online</span>
        <div class="avatar-list">
          <button
            v-if="profile"
            class="avatar-chip me"
            data-testid="me-chip"
            type="button"
            :style="{ backgroundColor: profile.color }"
            :title="`${profile.name} (you) · ${tabLabels[activeTab]} — edit profile`"
            :aria-label="`Edit profile for ${profile.name}`"
            @click="openProfile"
          >
            {{ profile.name }}
            <span class="avatar-chip-tab">{{ tabLabels[activeTab] }}</span>
          </button>
          <button
            v-for="peer in peers"
            :key="peer.id"
            type="button"
            class="avatar-chip peer-chip"
            data-testid="peer-chip"
            :data-peer-name="peerName(peer)"
            :data-peer-id="peer.id"
            :class="{ following: followingId === peer.id }"
            :style="{ backgroundColor: peerColor(peer) }"
            :title="`${peerTooltip(peer)} — click to ${followingId === peer.id ? 'stop following' : 'follow'}`"
            :aria-pressed="followingId === peer.id"
            @click="followPeer(peer.id)"
          >
            {{ peerName(peer) }}
            <span class="avatar-chip-tab">{{ peerActiveLabel(peer) }}</span>
          </button>
          <span v-if="peers.length === 0" class="muted small">just you</span>
        </div>
      </div>

      <div
        v-if="followedPeer"
        class="follow-banner card"
        data-testid="follow-banner"
        role="status"
      >
        <span>
          Following <strong>{{ peerName(followedPeer) }}</strong>
          <span class="muted small"> · {{ peerActiveLabel(followedPeer) }} tab</span>
        </span>
        <button
          class="secondary-button"
          type="button"
          data-testid="follow-stop"
          @click="stopFollowing"
        >
          Stop following
        </button>
      </div>

      <section class="activity-card card" aria-label="Recent activity">
        <button
          class="activity-toggle"
          data-testid="activity-toggle"
          type="button"
          :aria-expanded="activityOpen"
          aria-controls="activity-list"
          @click="activityOpen = !activityOpen"
        >
          <span class="activity-chevron" aria-hidden="true">
            {{ activityOpen ? "▾" : "▸" }}
          </span>
          <span>Recent activity</span>
          <span class="activity-count">{{ activityEntries.length }}</span>
        </button>
        <div
          v-show="activityOpen"
          id="activity-list"
          data-testid="activity-list"
          class="activity-body"
          role="log"
          aria-live="polite"
          aria-label="Recent activity"
        >
          <ul class="activity-list">
            <li
              v-if="recentActivity.length === 0"
              class="activity-empty muted small"
            >
              No activity yet.
            </li>
            <li
              v-for="entry in recentActivity"
              :key="entry.id"
              class="activity-item"
              data-testid="activity-item"
            >
              <span
                class="activity-dot"
                :class="`kind-${entry.kind}`"
                :style="entry.color ? { backgroundColor: entry.color } : undefined"
                aria-hidden="true"
              />
              <span class="activity-time">{{ formatActivityTime(entry.at) }}</span>
              <span class="activity-text">{{ entry.text }}</span>
            </li>
          </ul>
        </div>
      </section>

      <div v-if="error" class="error-banner" role="alert">{{ error }}</div>

      <div class="tabs" role="tablist" aria-label="Room panels">
        <button
          v-for="tab in tabs"
          :id="`tab-${tab.id}`"
          :key="tab.id"
          :data-testid="`tab-${tab.id}`"
          type="button"
          role="tab"
          class="tab-button"
          :class="{ active: activeTab === tab.id }"
          :aria-selected="activeTab === tab.id"
          :aria-controls="`panel-${tab.id}`"
          @click="setActiveTab(tab.id)"
        >
          {{ tab.label }}
          <span
            v-if="tab.id === 'chat' && unreadChat > 0"
            class="tab-badge"
            :aria-label="`${unreadChat} unread messages`"
          >
            {{ unreadChat > 99 ? "99+" : unreadChat }}
          </span>
        </button>
      </div>

      <div class="panel-stack">
        <div
          v-show="activeTab === 'form'"
          id="panel-form"
          class="panel-wrap"
          role="tabpanel"
          aria-labelledby="tab-form"
        >
          <FormPanel :key="roomKey" :read-only="isViewer" :finalized="finalized" />
        </div>
        <div
          v-show="activeTab === 'code'"
          id="panel-code"
          class="panel-wrap"
          role="tabpanel"
          aria-labelledby="tab-code"
        >
          <CodePanel :key="roomKey" :read-only="isViewer" />
        </div>
        <div
          v-show="activeTab === 'text'"
          id="panel-text"
          class="panel-wrap"
          role="tabpanel"
          aria-labelledby="tab-text"
        >
          <TextPanel :key="roomKey" :read-only="isViewer" />
        </div>
        <div
          v-show="activeTab === 'chat'"
          id="panel-chat"
          class="panel-wrap"
          role="tabpanel"
          aria-labelledby="tab-chat"
        >
          <ChatPanel :key="roomKey" />
        </div>
      </div>

      <div
        v-if="showShare"
        class="modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-dialog-title"
        @click.self="showShare = false"
      >
        <div class="modal card" data-testid="share-modal">
          <div class="modal-head">
            <h2 id="share-dialog-title">Share this room</h2>
            <button
              class="icon-button"
              type="button"
              aria-label="Close share dialog"
              @click="showShare = false"
            >
              Close
            </button>
          </div>
          <p class="muted small">
            Editors can change shared content and finalize the form. Viewers can
            watch and read only.
          </p>

          <div class="share-link-row">
            <div class="share-link-head">
              <span class="role-badge editor">Editor link</span>
            </div>
            <div v-if="shareLinks.editor" class="share-link-input">
              <input :value="shareLinks.editor" data-testid="share-editor-link" readonly />
              <button
                class="secondary-button"
                type="button"
                @click="copy(shareLinks.editor, 'modal-editor')"
              >
                {{ copied === "modal-editor" ? "Copied" : "Copy" }}
              </button>
            </div>
            <p v-else class="muted small">
              Editor links are shown when the room is created.
            </p>
          </div>

          <div class="share-link-row">
            <div class="share-link-head">
              <span class="role-badge viewer">Viewer link</span>
            </div>
            <div v-if="shareLinks.viewer" class="share-link-input">
              <input :value="shareLinks.viewer" data-testid="share-viewer-link" readonly />
              <button
                class="secondary-button"
                type="button"
                @click="copy(shareLinks.viewer, 'modal-viewer')"
              >
                {{ copied === "modal-viewer" ? "Copied" : "Copy" }}
              </button>
            </div>
            <p v-else class="muted small">
              Viewer links are shown when the room is created.
            </p>
          </div>
        </div>
      </div>

      <div
        v-if="showProfile"
        class="modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-labelledby="profile-dialog-title"
        @click.self="closeProfile"
      >
        <form class="modal card profile-modal" data-testid="profile-modal" @submit.prevent="saveProfile">
          <div class="modal-head">
            <h2 id="profile-dialog-title">Your profile</h2>
            <button
              class="icon-button"
              type="button"
              aria-label="Close profile dialog"
              @click="closeProfile"
            >
              Close
            </button>
          </div>
          <p class="muted small">
            Your name and color appear in presence, chat, form attribution,
            and live cursors.
          </p>
          <div class="profile-field">
            <label for="profile-name">Display name</label>
            <input
              id="profile-name"
              data-testid="profile-name-input"
              ref="profileInput"
              v-model="profileName"
              type="text"
              maxlength="60"
              autocomplete="nickname"
              :aria-invalid="profileError ? 'true' : 'false'"
              :aria-describedby="
                profileError ? 'profile-name-error profile-color-hint' : 'profile-color-hint'
              "
            />
          </div>
          <p
            v-if="profileError"
            id="profile-name-error"
            class="error-text"
            role="alert"
          >
            {{ profileError }}
          </p>
          <div class="profile-color-row">
            <span
              class="profile-swatch"
              :style="{ backgroundColor: profilePreviewColor }"
              aria-hidden="true"
            />
            <span id="profile-color-hint" class="muted small">
              Color is generated from your display name.
            </span>
          </div>
          <div class="modal-actions">
            <button
              class="secondary-button"
              type="button"
              @click="closeProfile"
            >
              Cancel
            </button>
            <button class="primary-button" type="submit" data-testid="profile-save">Save profile</button>
          </div>
        </form>
      </div>
    </template>
  </section>
</template>
