import { createSyncEngine } from "@mintcd/sync-engine/client";
import { openRegistry, openReplicaSession } from "./session";
import { model } from "./model";

// Public fixture controls are test-only. No server policy or binding is imported.
globalThis.pwaFixtureControl = { loseNextResponse: false, delayResponseMs: 0 };
export const syncWorkerOptions = {
  contractVersion: model.contractVersion,
  replicaKeys: ["main"],
  syncOptions: { maximumDurationMs: 10_000, retry: { maximumRetries: 0 } },
  async openSession(_key, { signal }) {
    const registry = await openRegistry();
    let session;
    try {
      session = await openReplicaSession(registry, signal);
      const engine = await createSyncEngine({
        replica: session.replica, transport: session.transport, autoSync: false,
        syncOptions: { maximumDurationMs: 10_000, retry: { maximumRetries: 0 } },
      });
      return {
        engine, signal: session.lease.signal, assertEnabled: () => session.lease.assertEnabled(),
        async close() { try { await session.close(); } finally { registry.close(); } },
      };
    } catch (error) { try { await session?.close(); } finally { registry.close(); } throw error; }
  },
};
