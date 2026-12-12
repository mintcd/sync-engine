import { createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { createSyncConfig } from "@mintcd/sync-engine-vinext";
import { useSyncEngine } from "../sync/generated";

export async function mountFixture(root) {
  const query = new URL(location.href).searchParams;
  if (query.has("stream")) localStorage.setItem("generated-fixture-session", JSON.stringify({ accountId: "alice", streamId: query.get("stream") }));
  const stored = JSON.parse(localStorage.getItem("generated-fixture-session") ?? "null");
  if (!stored) throw new Error("Fixture session is required.");
  let renderer;
  let current;
  const engine = () => {
    if (!current?.engine) throw new Error("Fixture hook engine is not ready.");
    return current.engine;
  };
  const close = async () => {
    renderer?.unmount(); renderer = undefined;
    // The hook releases its subscription in a microtask to support StrictMode.
    await Promise.resolve();
  };
  const controls = {
    insert: (id, title, operationId) => engine().from("notes").insert({ id, title, folderId: "inbox" }, { operationId }),
    update: (id, title, operationId) => engine().from("notes").update([id], { title }, { operationId }),
    remove: (id, operationId) => engine().from("notes").delete([id], { operationId }),
    read: id => engine().from("notes").get([id]),
    list: () => engine().from("notes").select("id", "title").where("folderId", "eq", "inbox").limit(10).execute(),
    sync: () => engine().sync(),
    status: () => engine().status(),
    worker: () => engine().getWorkerSnapshot(),
    close,
    logout: (deleteData = false) => current.logoutSync({ deleteData }),
    login: async (accountId, streamId) => {
      const options = { accountId, streamId };
      localStorage.setItem("generated-fixture-session", JSON.stringify(options));
      await renderSession(options);
    },
  };
  async function renderSession(options) {
    await close();
    const config = createSyncConfig({ ...options, initialize: true, autoSync: false });
    const ready = new Promise((resolve, reject) => {
      const observe = state => {
        current = state;
        if (state.phase === "ready") { globalThis.generatedFixture = controls; resolve(); }
        else if (state.phase === "error") reject(state.error);
      };
      renderer = createRoot(root);
      renderer.render(createElement(Fixture, { config, observe }));
    });
    await ready;
  }
  await renderSession(stored);
  return close;
}

function Fixture({ config, observe }) {
  const state = useSyncEngine(config);
  useEffect(() => { observe(state); }, [state, observe]);
  return state.phase === "ready" ? "Generated package ready" : state.phase === "error" ? `error: ${state.error}` : "opening";
}
