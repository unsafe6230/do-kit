import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

function manualChunks(id: string): string | undefined {
  if (!id.includes("node_modules")) return undefined;
  if (
    id.includes("@tiptap") ||
    id.includes("prosemirror") ||
    id.includes("y-prosemirror")
  ) {
    return "editor-tiptap";
  }
  if (id.includes("/@lezer/") || id.includes("@lezer")) {
    return "lezer";
  }
  if (id.includes("@codemirror/lang-")) {
    return "codemirror-languages";
  }
  if (
    id.includes("@codemirror") ||
    id.includes("codemirror") ||
    id.includes("y-codemirror")
  ) {
    return "editor-codemirror";
  }
  if (
    id.includes("/yjs/") ||
    id.includes("y-protocols") ||
    id.includes("/lib0/")
  ) {
    return "yjs";
  }
  if (id.includes("vue")) return "vue";
  return undefined;
}

export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3000",
        changeOrigin: true,
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks,
      },
    },
  },
});
