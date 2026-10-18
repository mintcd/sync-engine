import * as core from "@mintcd/sync-engine";
import type { Codec, DecisionPolicy, DomainModel, ReplicaStore, SyncAuthority } from "@mintcd/sync-engine";
import { createMemoryAuthorityStore, createMemoryReplicaStore } from "@mintcd/sync-engine/adapters/memory";
import { createSyncAuthority } from "@mintcd/sync-engine/server";

const numberCodec: Codec<number> = {
  encode: value => value,
  decode: value => {
    if (typeof value !== "number") throw new Error("Expected a number.");
    return value;
  },
};
const stringCodec: Codec<string> = {
  encode: value => value,
  decode: value => {
    if (typeof value !== "string") throw new Error("Expected a string.");
    return value;
  },
};
const model: DomainModel<number, number, number, string> = {
  contractVersion: "counter/v1", intent: numberCodec, operation: numberCodec, rejection: stringCodec,
  applyCommitted: (state, operation) => state + operation,
  previewIntent: (state, intent) => ({ status: "applied", state: state + intent }),
  previewOperation: (state, operation) => ({ status: "applied", state: state + operation }),
};
const policy: DecisionPolicy<number, number, number, string, { allow: boolean }> = (_state, proposal, context) => context.allow
  ? { status: "accepted", operation: proposal.intent }
  : { status: "rejected", reason: "blocked" };

async function checkConsumerTypes(): Promise<void> {
  const store = createMemoryAuthorityStore({ streamId: "counter", initialState: 0, operation: numberCodec, rejection: stringCodec });
  const authority = createSyncAuthority({ store, model, policy });
  const typedAuthority: SyncAuthority<number, number, string, { allow: boolean }> = authority;
  const replica = createMemoryReplicaStore({ streamId: "counter", clientId: "client", initialState: 0, model });
  const typedReplica: ReplicaStore<number, number, number, string> = replica;
  await typedReplica.enqueue({ operationId: "operation", intent: 1 });
  const request = await typedReplica.prepareSyncRequest();
  const response = await typedAuthority.synchronize(request, { allow: true });
  await typedReplica.reconcile(response);
  core.decodeSyncResponse(core.encodeSyncResponse(response, model), model);
  // @ts-expect-error Intent is a number, not an arbitrary domain value.
  await replica.enqueue({ operationId: "wrong", intent: "wrong" });
  // @ts-expect-error Authority context must match the policy contract.
  await authority.synchronize(request, { allow: "wrong" });
  // @ts-expect-error Policy context is required by this authority.
  await authority.synchronize(request);
  // @ts-expect-error Snapshots expose readonly state metadata.
  (await replica.read()).confirmedSequence = 5;
}
void checkConsumerTypes;

type ExpectFalse<Value extends false> = Value;
type NoServerFactoryInCore = ExpectFalse<"createSyncAuthority" extends keyof typeof core ? true : false>;
type NoMemoryAdapterInCore = ExpectFalse<"createMemoryReplicaStore" extends keyof typeof core ? true : false>;
export type { NoServerFactoryInCore, NoMemoryAdapterInCore };
