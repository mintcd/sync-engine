import { openIndexedDbRecordDatabase } from "@mintcd/sync-engine/adapters/indexeddb";
import { openRecordReplica } from "@mintcd/sync-engine/records";
import type { CrudModel, CrudModelDefinition } from "@mintcd/sync-engine/records";
import { openPwaReplicaRegistry } from "@mintcd/sync-engine/pwa/registry";
import type { PwaReplicaRegistry } from "@mintcd/sync-engine/pwa/registry";
import { createHttpSyncTransport } from "@mintcd/sync-engine/transport/http-client";
import type { SyncRunOptions } from "@mintcd/sync-engine/client";

export interface VinextRuntimeConfig {
  readonly appId: string;
  readonly endpoint: string;
  readonly contractVersion: string;
  readonly replicaKeys: readonly string[];
  readonly pwa: boolean;
}
export interface VinextClientOptions {
  readonly accountId: string;
  readonly streamId: string;
  readonly replicaKey?: string;
  /** Explicit authenticated bootstrap/sign-in. Recovery never recreates lost state. */
  readonly initialize?: boolean;
  /** Explicitly start a new replica instead of resuming retained local work. */
  readonly freshStart?: boolean;
  readonly autoSync?: boolean;
  readonly syncOptions?: SyncRunOptions;
}
export const registryName = (config: VinextRuntimeConfig) => `sync-engine:${config.appId}:registry`;
export const openRegistry = (config: VinextRuntimeConfig) => openPwaReplicaRegistry({ name: registryName(config) });
function assertKey(config: VinextRuntimeConfig, key: string) {
  if (!config.replicaKeys.includes(key)) throw new TypeError("Replica key is not declared by this application.");
}

export async function initializeVinextReplica<D extends CrudModelDefinition>(model: CrudModel<D>, config: VinextRuntimeConfig, registry: PwaReplicaRegistry, options: VinextClientOptions) {
  const key = options.replicaKey ?? "main";
  assertKey(config, key);
  if (typeof options.accountId !== "string" || !options.accountId || typeof options.streamId !== "string" || !options.streamId) throw new TypeError("accountId and streamId are required.");
  const locks = globalThis.navigator?.locks;
  if (!locks) throw new TypeError("Generated PWA sessions require Web Locks.");
  await locks.request(`${registryName(config)}:bootstrap`, async () => {
    const present = await registry.get(key);
    if (present?.enabled) {
      if (present.accountId !== options.accountId || present.streamId !== options.streamId) throw new TypeError("Close and log out the existing replica before switching accounts or streams.");
      return;
    }
    if (!options.initialize) throw new TypeError("Replica is not initialized. Pass initialize: true after authenticating the account.");
    if (present && !options.freshStart && present.accountId === options.accountId && present.streamId === options.streamId) {
      // Explicit sign-in resumes preserved work; eviction must surface as recovery failure.
      const database = await openIndexedDbRecordDatabase({ name: present.databaseName, streamId: present.streamId, schema: model.schema, requireExisting: true });
      try {
        const replica = await openRecordReplica({ database, clientId: present.clientId, model, requireExisting: true });
        await replica.close();
      } finally { await database.closeAndDrain(); }
      const { enabled: _enabled, generation: _generation, ...descriptor } = present;
      await registry.enable(descriptor);
      return;
    }
    const descriptor = {
      replicaKey: key, accountId: options.accountId, streamId: options.streamId,
      databaseName: `sync-engine:${config.appId}:${crypto.randomUUID()}`,
      clientId: crypto.randomUUID(), contractVersion: model.contractVersion, modelKey: config.appId,
    };
    const database = await openIndexedDbRecordDatabase({ name: descriptor.databaseName, streamId: descriptor.streamId, schema: model.schema });
    try {
      const replica = await openRecordReplica({ database, clientId: descriptor.clientId, model });
      await replica.close();
    } finally { await database.closeAndDrain(); }
    await registry.enable(descriptor);
  });
}

/** Shared page/worker recovery. Hold the lease until native database writes drain. */
export async function openVinextSession<D extends CrudModelDefinition>(model: CrudModel<D>, config: VinextRuntimeConfig, registry: PwaReplicaRegistry, key: string, signal?: AbortSignal, expected?: { readonly accountId: string; readonly streamId: string }) {
  assertKey(config, key);
  const lease = await registry.acquire(key, signal === undefined ? {} : { signal });
  let database: Awaited<ReturnType<typeof openIndexedDbRecordDatabase<typeof model.schema>>> | undefined;
  let replica: Awaited<ReturnType<typeof openRecordReplica<typeof model.schema, Parameters<typeof model.intent.encode>[0], Parameters<typeof model.operation.encode>[0], Parameters<typeof model.rejection.encode>[0]>>> | undefined;
  try {
    await lease.assertEnabled();
    const descriptor = lease.descriptor;
    if (expected && (descriptor.accountId !== expected.accountId || descriptor.streamId !== expected.streamId)) throw new TypeError("The active account or stream changed while opening the client.");
    if (descriptor.contractVersion !== model.contractVersion || descriptor.modelKey !== config.appId) throw new TypeError("Replica model version does not match. An explicit migration is required.");
    database = await openIndexedDbRecordDatabase({ name: descriptor.databaseName, streamId: descriptor.streamId, schema: model.schema, requireExisting: true });
    replica = await openRecordReplica({ database, clientId: descriptor.clientId, model, requireExisting: true });
    await lease.assertEnabled();
    const transport = createHttpSyncTransport({
      url: new URL(config.endpoint, globalThis.location.origin).href,
      streamId: descriptor.streamId, model,
      headers: async () => { await lease.assertEnabled(); return {}; },
      fetch: (input, init) => fetch(input, { ...init, credentials: "same-origin" }),
    });
    const ownedDatabase = database;
    const ownedReplica = replica;
    let closing: Promise<void> | undefined;
    const close = () => closing ??= (async () => {
      try { await ownedReplica.close(); }
      finally { try { await ownedDatabase.closeAndDrain(); } finally { await lease.release(); } }
    })();
    return { database: ownedDatabase, replica: ownedReplica, transport, lease, close };
  } catch (error) {
    try { await replica?.close(); }
    finally { try { await database?.closeAndDrain(); } finally { await lease.release(); } }
    throw error;
  }
}
