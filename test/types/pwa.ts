import { createPwaSyncEngine } from "@mintcd/sync-engine/pwa/client";
import { openPwaReplicaRegistry } from "@mintcd/sync-engine/pwa/registry";
import type { CreateSyncEngineOptions } from "@mintcd/sync-engine/client";
import type { RecordSchema } from "@mintcd/sync-engine/records";
function browserUsage(options: CreateSyncEngineOptions<RecordSchema, unknown, unknown, unknown>) {
void createPwaSyncEngine({ ...options, worker: { replicaKey: "main", contractVersion: "types/1",
  getRegistration: async () => navigator.serviceWorker.getRegistration(),
} });
void openPwaReplicaRegistry({ name: "types-bootstrap", locks: navigator.locks });
}
void browserUsage;
