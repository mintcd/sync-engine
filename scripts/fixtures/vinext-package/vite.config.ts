import { defineConfig } from "vite";
import vinext from "vinext";
import { syncEngineVinext } from "@mintcd/sync-engine-vinext/vite";
import { resolve } from "node:path";

export default defineConfig({
  plugins: [syncEngineVinext(), vinext()],
  // Production app code keeps cloudflare:workers. This test-only alias lets the
  // native Node Vinext fixture delegate SQL to a local real D1 workerd binding.
  resolve: { alias: [{ find: "cloudflare:workers", replacement: resolve(process.cwd(), "test/cloudflare-env.ts") }] },
  server: { host: "127.0.0.1", strictPort: true },
});
