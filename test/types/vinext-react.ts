import { defineCrudModel } from "@mintcd/sync-engine/records";
import { createVinextSyncClient } from "@mintcd/sync-engine-vinext/react";
import { createSyncConfig } from "@mintcd/sync-engine-vinext";
import type { SyncClientConfig } from "@mintcd/sync-engine-vinext/client";

const model = defineCrudModel({ contractVersion: "notes/1", collections: { notes: {
  fields: { id: { type: "string" }, title: { type: "string" }, archived: { type: "boolean" } },
  primaryKey: ["id"],
} } } as const);
const { useSyncEngine, createSyncEngine } = createVinextSyncClient(model, {
  appId: "notes", endpoint: "/api/sync", contractVersion: "notes/1", replicaKeys: ["main"], pwa: false,
});
const config = createSyncConfig({ accountId: "alice", streamId: "alice/notes", initialize: true });
const reusable: SyncClientConfig = config;
function checkHook() {
  const result = useSyncEngine(reusable);
  void result.logoutSync({ deleteData: true });
  // @ts-expect-error Hook logout targets its own configured replica key.
  void result.logoutSync({ replicaKey: "other" });
  if (result.phase === "ready") {
    const engine = result.engine;
    engine.from("notes").where("id", "eq", "1").select("id", "title");
    void engine.from("notes").insert({ id: "1", title: "One", archived: false });
    // @ts-expect-error The hook engine retains collection names.
    engine.from("unknown");
    // @ts-expect-error The hook engine retains field types.
    engine.from("notes").where("title", "eq", 42);
    // @ts-expect-error Primary keys cannot be patched.
    void engine.from("notes").update(["1"], { id: "2" });
    const pending: number = result.status.replica.pendingCount;
    void pending;
  } else {
    const unavailable: undefined = result.engine;
    void unavailable;
  }
  void useSyncEngine(null).logoutSync();
  // @ts-expect-error Configuration must be created by the package helper.
  useSyncEngine({ accountId: "alice", streamId: "alice/notes" });
  // @ts-expect-error Configurations are immutable snapshots.
  config.accountId = "bob";
}
async function checkImperative() {
  const engine = await createSyncEngine({ accountId: "alice", streamId: "alice/notes" });
  await engine.from("notes").update(["1"], { title: "Updated" });
  // @ts-expect-error Imperative engines retain typed collection keys.
  await engine.from("notes").delete([1]);
  await engine.close();
}
void checkHook;
void checkImperative;
