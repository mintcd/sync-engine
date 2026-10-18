"use client";

import { useEffect, useState } from "react";
import { createSyncEngine } from "@mintcd/sync-engine/client";
import { openRecordReplica } from "@mintcd/sync-engine/records";
import { openIndexedDbRecordDatabase } from "@mintcd/sync-engine/adapters/indexeddb";
import { createHttpSyncTransport } from "@mintcd/sync-engine/transport/http-client";
import { model, initialRows, original } from "../sync/model";
import { syncConfig } from "../sync/client.generated";

export default function Page() {
  const [state, setState] = useState("opening");
  useEffect(() => {
    let dispose;
    let stopped = false;
    (async () => {
      const streamId = new URL(location.href).searchParams.get("stream");
      if (!streamId?.startsWith("vinext-fixture/")) throw new Error("Missing fixture stream.");
      if (syncConfig.contractVersion !== model.contractVersion) throw new Error("Generated contract does not match model.");
      let engine;
      let database;
      let loseResponse = false;
      const open = async () => {
        database = await openIndexedDbRecordDatabase({
          name: `sync-engine-${streamId}`, streamId, schema: model.schema, initialRows,
        });
        const replica = await openRecordReplica({ database, clientId: "native-browser", model });
        const transport = createHttpSyncTransport({
          url: syncConfig.endpoint, streamId, model,
          headers: { "x-fixture-session": "local-only" },
          fetch: async (...args) => {
            const response = await fetch(...args);
            if (loseResponse) {
              loseResponse = false;
              await response.arrayBuffer();
              throw new Error("Fixture lost an already committed response.");
            }
            return response;
          },
        });
        engine = await createSyncEngine({
          replica, transport,
          subscribeChanges: listener => database.subscribe(listener),
          syncOptions: { retry: { maximumRetries: 0 }, maximumDurationMs: 15_000 },
        });
      };
      const close = async () => {
        await engine?.close();
        database?.close();
      };
      await open();
      if (stopped) { await close(); return; }
      globalThis.syncFixture = {
        mutate: (title, operationId) => engine.mutate({ ...original, title }, { operationId }),
        sync: () => engine.sync(),
        read: () => engine.get("notes", [original.id]),
        query: () => engine.query({ collection: "notes", index: "byTitle", limit: 10 }),
        resolutions: () => engine.readResolutions(),
        loseNextResponse: () => { loseResponse = true; },
        reopen: async () => { await close(); await open(); },
        close,
      };
      dispose = close;
      setState("ready");
    })().catch(error => setState(`error: ${error.message}`));
    return () => { stopped = true; void dispose?.(); };
  }, []);
  return <main><h1>Sync engine vinext integration</h1><output data-testid="fixture-state">{state}</output></main>;
}
