import { Miniflare } from "miniflare";

// Each test gets an isolated, in-memory D1 binding.
export function localWorker(script = "export default { fetch() { return new Response(); } }") {
  return new Miniflare({
    cf: false,
    telemetry: { enabled: false },
    enableDevRegistry: false,
    workers: [{
      config: {
        name: "sync-test",
        compatibilityDate: "2026-12-01",
        manifest: {
          mainModule: "index.mjs",
          modules: { "index.mjs": { type: "esm", contents: script } },
        },
        env: { DB: { type: "d1", id: "DB" } },
      },
    }],
  });
}
