<script setup lang="ts">
import { computed, ref } from "vue";
import { createRoom, rememberRoomLinks, type CreateRoomResponse } from "../lib/api";

const title = ref("");
const submitting = ref(false);
const error = ref("");
const result = ref<CreateRoomResponse | null>(null);
const copied = ref<string>("");

const editorLink = computed(() =>
  result.value ? absolute(result.value.links.editor) : ""
);
const viewerLink = computed(() =>
  result.value ? absolute(result.value.links.viewer) : ""
);

function absolute(path: string): string {
  return `${window.location.origin}${path}`;
}

async function submit(): Promise<void> {
  if (submitting.value) return;
  submitting.value = true;
  error.value = "";
  copied.value = "";
  try {
    const created = await createRoom(title.value.trim());
    result.value = created;
    rememberRoomLinks(created.room.id, created.links);
    title.value = "";
  } catch (err) {
    error.value = err instanceof Error ? err.message : "Failed to create room";
  } finally {
    submitting.value = false;
  }
}

async function copy(value: string, key: string): Promise<void> {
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
</script>

<template>
  <section class="home">
    <div class="hero">
      <h1>One room for forms, code, text, and chat.</h1>
      <p class="muted">
        Create a room, share an editor or viewer link, and collaborate in real time
        through the durable object gateway.
      </p>
    </div>

    <form class="card create-form" @submit.prevent="submit">
      <label for="room-title">Room title</label>
      <input
        id="room-title"
        v-model="title"
        type="text"
        maxlength="200"
        placeholder="e.g. Project intake"
        autocomplete="off"
      />
      <p class="hint">Leave empty to use “Untitled form”.</p>
      <button class="primary-button" type="submit" :disabled="submitting">
        {{ submitting ? "Creating…" : "Create room" }}
      </button>
      <p v-if="error" class="error-text" role="alert">{{ error }}</p>
    </form>

    <section v-if="result" class="card result-card">
      <div class="result-head">
        <div>
          <p class="eyebrow">Room created</p>
          <h2>{{ result.room.title }}</h2>
          <p class="muted small">
            Room ID: <code>{{ result.room.id }}</code>
          </p>
        </div>
        <span class="role-badge editor">Editor link ready</span>
      </div>

      <div class="link-row">
        <div class="link-info">
          <span class="role-badge editor">Editor</span>
          <code class="link-text">{{ editorLink }}</code>
        </div>
        <div class="link-actions">
          <button class="secondary-button" type="button" @click="copy(editorLink, 'editor')">
            {{ copied === "editor" ? "Copied" : "Copy" }}
          </button>
          <RouterLink class="primary-button" :to="result.links.editor">Open editor</RouterLink>
        </div>
      </div>

      <div class="link-row">
        <div class="link-info">
          <span class="role-badge viewer">Viewer</span>
          <code class="link-text">{{ viewerLink }}</code>
        </div>
        <div class="link-actions">
          <button class="secondary-button" type="button" @click="copy(viewerLink, 'viewer')">
            {{ copied === "viewer" ? "Copied" : "Copy" }}
          </button>
          <RouterLink class="secondary-button" :to="result.links.viewer">Open viewer</RouterLink>
        </div>
      </div>
    </section>
  </section>
</template>
