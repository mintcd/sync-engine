import { createSyncEngine, logoutSync } from "../sync/client.generated";

export async function mountFixture(root) {
  const query = new URL(location.href).searchParams;
  if (query.has("stream")) localStorage.setItem("generated-fixture-session", JSON.stringify({ accountId: "alice", streamId: query.get("stream") }));
  const stored = JSON.parse(localStorage.getItem("generated-fixture-session") ?? "null");
  if (!stored) throw new Error("Fixture session is required.");
  let engine = await createSyncEngine({ ...stored, initialize: true, autoSync: false });
  globalThis.generatedFixture = {
    insert: (id, title, operationId) => engine.from("notes").insert({ id, title, folderId: "inbox" }, { operationId }),
    update: (id, title, operationId) => engine.from("notes").update([id], { title }, { operationId }),
    remove: (id, operationId) => engine.from("notes").delete([id], { operationId }),
    read: id => engine.from("notes").get([id]),
    list: () => engine.from("notes").select("id", "title").where("folderId", "eq", "inbox").limit(10).execute(),
    sync: () => engine.sync(),
    status: () => engine.status(),
    worker: () => engine.getWorkerSnapshot(),
    close: () => engine.close(),
    logout: (deleteData = false) => logoutSync({ deleteData }),
    login: async (accountId, streamId) => {
      await engine.close();
      const options = { accountId, streamId };
      localStorage.setItem("generated-fixture-session", JSON.stringify(options));
      engine = await createSyncEngine({ ...options, initialize: true, autoSync: false });
    },
  };
  root.textContent = "Generated package ready";
  return () => engine.close();
}
