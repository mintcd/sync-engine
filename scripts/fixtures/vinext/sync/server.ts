import { openD1RecordDatabase } from "@mintcd/sync-engine/adapters/d1";
import { createRecordSyncAuthority } from "@mintcd/sync-engine/server";
import { createSyncHandler, SyncHttpError } from "@mintcd/sync-engine/transport/http-server";
import { model, initialRows } from "./model";
import { collections, policy } from "./server-model.mjs";

// Test-only bridge: SQL executes against the native local D1 binding in workerd.
// The loopback bridge requires a per-run credential absent from browser modules.
const bridgeUrl = process.env.SYNC_ENGINE_FIXTURE_D1_URL;
const bridgeToken = process.env.SYNC_ENGINE_FIXTURE_D1_TOKEN;
async function call(input) {
  const response = await fetch(bridgeUrl, {
    method: "POST", headers: { authorization: `Bearer ${bridgeToken}` },
    body: JSON.stringify(input),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message);
  return result;
}
const statement = (sql, values = []) => ({
  sql, values,
  bind(...bound) { return statement(sql, bound); },
  all() { return call({ mode: "all", sql, values }); },
});
const binding = {
  prepare: statement,
  batch: statements => call({ mode: "batch", statements: statements.map(({ sql, values }) => ({ sql, values })) }),
};
export const handleSync = createSyncHandler({
  model,
  resolveContext(request, scope) {
    if (request.headers.get("x-fixture-session") !== "local-only"
      || !scope.streamId.startsWith("vinext-fixture/")
      || request.headers.get("origin") !== new URL(request.url).origin) {
      throw new SyncHttpError(403, "fixture-access-denied", "Fixture access denied.");
    }
    return { streamId: scope.streamId, context: { session: "local-only" } };
  },
  async getAuthority(_context, streamId) {
    const database = await openD1RecordDatabase({ database: binding, streamId, model, collections, initialRows });
    return createRecordSyncAuthority({ database, model, policy });
  },
});
