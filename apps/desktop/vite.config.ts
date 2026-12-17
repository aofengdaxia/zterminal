import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

import { viteSingleFile } from "vite-plugin-singlefile";

export default defineConfig(({ mode }) => ({
  plugins: [react(), mode === "offline" && viteSingleFile()],
  // Prebundle the worker-only import so the first query does not reload the workspace.
  optimizeDeps: { include: ["sql.js"] },
  // Use a same-origin worker on desktop. The downloadable HTML must stand on its own.
  resolve: {
    alias: mode === "offline" ? { "./query.worker?worker": "./query.worker?worker&inline" } : undefined,
  },
  build: { license: true, outDir: mode === "offline" ? "dist-offline" : "dist" },
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
  },
}));
