import { createSyncEngine } from "@mintcd/sync-engine/client";
import { crudCollections } from "@mintcd/sync-engine/records";
import type { CrudModel, CrudModelDefinition } from "@mintcd/sync-engine/records";
import type { CreateSyncWorkerHostOptions } from "@mintcd/sync-engine/pwa/worker";
import { openRegistry, openVinextSession } from "./session.js";
import type { VinextRuntimeConfig } from "./session.js";

export function createVinextWorkerOptions<D extends CrudModelDefinition>(model: CrudModel<D>, config: VinextRuntimeConfig): CreateSyncWorkerHostOptions {
  // Pages select deployment markers, including runtime overrides. A worker only
  // resumes the enabled descriptor and still validates its model and schema.
  const { deploymentVersion: _deploymentVersion, ...runtime } = config;
  return {
    contractVersion: model.contractVersion, replicaKeys: runtime.replicaKeys,
    async openSession(key, { signal }) {
      const registry = await openRegistry(runtime);
      let closeSession: (() => Promise<void>) | undefined;
      try {
        const session = await openVinextSession(model, runtime, registry, key, signal);
        closeSession = session.close;
        const engine = await createSyncEngine({ replica: session.replica, transport: session.transport, collections: crudCollections(model), autoSync: false });
        return { engine, signal: session.lease.signal, assertEnabled: () => session.lease.assertEnabled(),
          async close() { try { await session.close(); } finally { registry.close(); } },
        };
      } catch (error) { try { await closeSession?.(); } finally { registry.close(); } throw error; }
    },
  };
}
