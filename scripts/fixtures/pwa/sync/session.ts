import { openIndexedDbRecordDatabase } from "@mintcd/sync-engine/adapters/indexeddb";
import { openRecordReplica } from "@mintcd/sync-engine/records";
import { openPwaReplicaRegistry } from "@mintcd/sync-engine/pwa/registry";
import { createHttpSyncTransport } from "@mintcd/sync-engine/transport/http-client";
import { model, initialRows } from "./model";

export const registryName = "sync-engine-pwa-fixture-bootstrap";
export const openRegistry = () => openPwaReplicaRegistry({ name: registryName });

export async function initializeReplica(descriptor) {
  const database = await openIndexedDbRecordDatabase({ name: descriptor.databaseName,
    streamId: descriptor.streamId, schema: model.schema, initialRows });
  try {
    const replica = await openRecordReplica({ database, clientId: descriptor.clientId, model });
    await replica.close();
  } finally { await database.closeAndDrain(); }
}

// Every page/worker holds a shared account lease until native writes drain.
export async function openReplicaSession(registry, signal) {
  const lease = await registry.acquire("main", { signal });
  let database;
  let replica;
  try {
    await lease.assertEnabled();
    const descriptor = lease.descriptor;
    if (descriptor.contractVersion !== model.contractVersion || descriptor.modelKey !== "notes") throw new Error("Fixture model mismatch.");
    database = await openIndexedDbRecordDatabase({
      name: descriptor.databaseName, streamId: descriptor.streamId, schema: model.schema, requireExisting: true,
    });
    replica = await openRecordReplica({ database, clientId: descriptor.clientId, model, requireExisting: true });
    await lease.assertEnabled();
    const transport = createHttpSyncTransport({
      url: new URL("/api/sync", globalThis.location.origin).href,
      streamId: descriptor.streamId, model,
      headers: async () => {
        await lease.assertEnabled();
        return { "x-fixture-session": "local-only", "x-fixture-delay": String(globalThis.pwaFixtureControl?.delayResponseMs ?? 0) };
      },
      fetch: async (...args) => {
        const control = globalThis.pwaFixtureControl;
        const response = await fetch(...args);
        if (control?.loseNextResponse) {
          control.loseNextResponse = false;
          await response.arrayBuffer();
          throw new Error("Fixture dropped a committed response.");
        }
        return response;
      },
    });
    let closePromise;
    const close = () => closePromise ??= (async () => {
      try { await replica.close(); }
      finally { try { await database.closeAndDrain(); } finally { await lease.release(); } }
    })();
    return { lease, database, replica, transport, close };
  } catch (error) {
    try { await replica?.close(); } finally { try { await database?.closeAndDrain(); } finally { await lease.release(); } }
    throw error;
  }
}
