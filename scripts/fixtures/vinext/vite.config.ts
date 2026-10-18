import { defineConfig } from "vite";
import vinext from "vinext";
import { resolve } from "node:path";

const packageRoot = process.env.SYNC_ENGINE_PACKAGE_ROOT!;
const exports = [
  "records", "client", "server", "adapters/indexeddb", "adapters/d1",
  "transport/http-client", "transport/http-server",
];

export default defineConfig({
  plugins: [vinext()],
  resolve: {
    alias: exports.map(name => ({
      find: `@mintcd/sync-engine/${name}`,
      replacement: name.startsWith("transport/")
        ? resolve(packageRoot, "dist", `${name}.js`)
        : resolve(packageRoot, "dist", name, "index.js"),
    })),
  },
  server: { host: "127.0.0.1", strictPort: true },
});
