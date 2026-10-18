import { defineConfig } from "vite";
import vinext from "vinext";
import { syncEnginePwa } from "@mintcd/sync-engine/integrations/vinext/pwa";
import { resolve } from "node:path";
const packageRoot = process.env.SYNC_ENGINE_PACKAGE_ROOT!;
const modules = {
  records: "records/index.js", client: "client/index.js", server: "server/index.js",
  "adapters/indexeddb": "adapters/indexeddb/index.js", "adapters/d1": "adapters/d1/index.js",
  "transport/http-client": "transport/http-client/index.js", "transport/http-server": "transport/http-server/index.js",
  "pwa/client": "pwa/client.js", "pwa/worker": "pwa/worker.js", "pwa/cache": "pwa/cache.js", "pwa/registry": "pwa/registry.js",
};
export default defineConfig({
  plugins: [vinext(), syncEnginePwa({ config: "./sync.config.json", register: "auto" })],
  resolve: { alias: Object.entries(modules).map(([name, file]) => ({ find: `@mintcd/sync-engine/${name}`, replacement: resolve(packageRoot, "dist", file) })) },
  server: { host: "127.0.0.1", strictPort: true },
});
