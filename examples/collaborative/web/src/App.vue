<script setup lang="ts">
import { onMounted, ref } from "vue";

const theme = ref<"light" | "dark">("light");

function applyTheme(value: "light" | "dark"): void {
  theme.value = value;
  document.documentElement.dataset.theme = value;
  try {
    localStorage.setItem("collab-theme", value);
  } catch {
    // storage may be unavailable
  }
}

function toggleTheme(): void {
  applyTheme(theme.value === "dark" ? "light" : "dark");
}

onMounted(() => {
  let initial: "light" | "dark" = "light";
  try {
    const saved = localStorage.getItem("collab-theme");
    if (saved === "dark" || saved === "light") {
      initial = saved;
    } else if (window.matchMedia("(prefers-color-scheme: dark)").matches) {
      initial = "dark";
    }
  } catch {
    // storage may be unavailable
  }
  applyTheme(initial);
});
</script>

<template>
  <div class="app-shell">
    <header class="app-bar">
      <RouterLink to="/" class="brand">Collaborative Workspace</RouterLink>
      <button
        class="icon-button"
        type="button"
        :title="theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'"
        :aria-label="theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'"
        :aria-pressed="theme === 'dark'"
        @click="toggleTheme"
      >
        {{ theme === "dark" ? "Light" : "Dark" }}
      </button>
    </header>
    <main class="app-main">
      <RouterView />
    </main>
  </div>
</template>
