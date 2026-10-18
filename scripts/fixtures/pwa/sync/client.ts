import { createPwaSyncEngine } from "@mintcd/sync-engine/pwa/client";
import { openRegistry, openReplicaSession, initializeReplica } from "./session";
import { model, original } from "./model";

async function bootstrap(registry) {
  const present = await registry.get("main");
  if (present) return;
  const streamId = new URL(location.href).searchParams.get("stream");
  if (!streamId?.startsWith("vinext-fixture/pwa/")) throw new Error("PWA bootstrap is required.");
  await navigator.locks.request("sync-engine-pwa-fixture-initialize", async () => {
    if (await registry.get("main")) return;
    const descriptor = { replicaKey: "main", accountId: "alice", databaseName: `pwa-records-${streamId}`,
      streamId, clientId: crypto.randomUUID(), contractVersion: model.contractVersion, modelKey: "notes" };
    await initializeReplica(descriptor);
    await registry.enable(descriptor);
  });
}
export async function openClient({ autoSync = false, foreground = false } = {}) {
  const registry = await openRegistry();
  let session;
  let engine;
  let closePromise;
  const close = () => closePromise ??= (async () => {
    try { await engine?.close(); }
    finally { try { await session?.close(); } finally { registry.close(); } }
  })();
  try {
    await bootstrap(registry);
    session = await openReplicaSession(registry);
    engine = await createPwaSyncEngine({
      replica: session.replica, transport: session.transport, autoSync,
      worker: { replicaKey: "main", contractVersion: model.contractVersion,
        handshakeTimeoutMs: 1_000, responseTimeoutMs: 15_000,
        // Keep explicit test runs deterministic. Native Background Sync is
        // separately registered and reported by the browser test.
        getRegistration: async () => foreground ? undefined : { active: (await navigator.serviceWorker.getRegistration())?.active ?? null },
      },
      lifecycle: { signal: session.lease.signal, assertEnabled: () => session.lease.assertEnabled() },
      subscribeChanges: listener => session.database.subscribe(listener),
      syncOptions: { maximumDurationMs: 10_000, retry: { maximumRetries: 0 } },
    });
    session.lease.signal.addEventListener("abort", () => { void close(); }, { once: true });
    return {
      engine, registry, close,
      mutate: (title, operationId) => engine.mutate({ ...original, title }, { operationId }),
      sync: () => engine.sync(),
      read: () => engine.get("notes", [original.id]),
      query: () => engine.query({ collection: "notes", index: "byTitle", limit: 10 }),
      resolutions: () => engine.readResolutions(),
      worker: () => engine.getWorkerSnapshot(),
      descriptor: () => registry.get("main"),
      async logout() {
        const descriptor = await registry.get("main");
        const controller = await openRegistry();
        try {
          await controller.disable("main", { cleanup: async () => {
            await new Promise((resolve, reject) => {
              const removal = indexedDB.deleteDatabase(descriptor.databaseName);
              removal.onsuccess = resolve; removal.onerror = () => reject(removal.error);
            });
          } });
        } finally { controller.close(); }
      },
      async login(accountId, streamId) {
        const controller = await openRegistry();
        try {
          const descriptor = { replicaKey: "main", accountId, databaseName: `pwa-records-${streamId}`,
            streamId, clientId: crypto.randomUUID(), contractVersion: model.contractVersion, modelKey: "notes" };
          await initializeReplica(descriptor);
          await controller.enable(descriptor);
        } finally { controller.close(); }
      },
    };
  } catch (error) { await close(); throw error; }
}
