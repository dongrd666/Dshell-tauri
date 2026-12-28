import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  // Tauri expects a fixed port and supports its own HMR; use our own.
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    watch: {
      // Don't watch the Rust source; let cargo handle it.
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    // Tauri uses Chromium on Windows and WebKit on macOS/Linux.
    // Chrome is relatively modern, so we can target esnext.
    target: "esnext",
    minify: "esbuild",
    sourcemap: false,
  },
});
