import type { D1Binding } from "@mintcd/sync-engine/adapters/d1";
import type { SyncHandlerOptions } from "@mintcd/sync-engine/transport/http-server";
import { createSyncHandler } from "@mintcd/sync-engine/transport/http-server";

// The actual platform types must satisfy the package's minimal port, while a
// read-replica session must remain an explicit configuration error.
function checkWorkerBinding(database: D1Database, session: D1DatabaseSession): void {
  const binding: D1Binding = database;
  void binding;
  // @ts-expect-error Sessions can read stale replicas and are excluded.
  const invalid: D1Binding = session;
  void invalid;
}
function checkWorkerHandler(options: SyncHandlerOptions<string, string, string, { principalId: string }>, incoming: Request): Promise<Response> {
  return createSyncHandler(options)(incoming);
}
void checkWorkerBinding;
void checkWorkerHandler;
