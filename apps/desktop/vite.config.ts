import { defineConfig } from "vite";

const environment =
  (
    globalThis as typeof globalThis & {
      process?: { env?: Record<string, string | undefined> };
    }
  ).process?.env ?? {};

export default defineConfig({
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
  },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    target:
      environment.TAURI_ENV_PLATFORM === "windows" ? "chrome105" : "safari13",
    minify: environment.TAURI_ENV_DEBUG ? false : "esbuild",
    sourcemap: Boolean(environment.TAURI_ENV_DEBUG),
  },
});
