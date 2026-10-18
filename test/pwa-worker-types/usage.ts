import { createSyncWorkerHost } from "@mintcd/sync-engine/pwa/worker";
import { createPwaCache } from "@mintcd/sync-engine/pwa/cache";
import { openPwaReplicaRegistry } from "@mintcd/sync-engine/pwa/registry";
import type { SyncResult } from "@mintcd/sync-engine/client";

function workerUsage(worker: ServiceWorkerGlobalScope, result: SyncResult) {
const host = createSyncWorkerHost({ contractVersion: "types/1", replicaKeys: ["main"],
  openSession: async () => ({ engine: { sync: async () => result, close() {} } }),
});
worker.addEventListener("message", event => { host.handleMessage(event); });
worker.addEventListener("sync" as "message", event => {
  // Background Sync types are not included in all TS standard libraries.
  const sync = event as unknown as ExtendableEvent & { tag: string };
  host.handleSync(sync);
});
const cache = createPwaCache({ cacheName: "types:build", shellUrl: "/offline.html",
  assets: ["/offline.html"], navigationPaths: ["/"], cacheStorage: worker.caches,
});
worker.addEventListener("install", event => event.waitUntil(cache.install()));
worker.addEventListener("fetch", event => { const response = cache.handleFetch(event.request); if (response) event.respondWith(response); });
void openPwaReplicaRegistry({ name: "types-bootstrap", indexedDB: worker.indexedDB, locks: worker.navigator.locks });
}
void workerUsage;
