import { SyncHttpError } from "@mintcd/sync-engine/transport/http-server";
import { createCrudPolicy } from "@mintcd/sync-engine/records";
import type { SyncModel } from "../app/api/sync/route";

export function resolveContext(request, scope) {
  const accountId = request.headers.get("cookie")?.split(";").map(value => value.trim()).find(value => value.startsWith("generated-auth="))?.slice("generated-auth=".length);
  if (!accountId || !["alice", "bob"].includes(accountId)) throw new SyncHttpError(401, "fixture-session-expired", "Fixture session expired.");
  if (!scope.streamId.startsWith(`generated-fixture/${accountId}/`) || request.headers.get("origin") !== new URL(request.url).origin) throw new SyncHttpError(403, "fixture-access-denied", "Fixture stream access denied.");
  return { streamId: scope.streamId, context: { accountId } };
}
export const createPolicy = (model: SyncModel) => createCrudPolicy(model);
