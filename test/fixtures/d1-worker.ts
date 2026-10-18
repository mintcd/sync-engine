import { createD1RecordMigration, openD1RecordDatabase } from "@mintcd/sync-engine/adapters/d1";
import { createRecordSyncAuthority } from "@mintcd/sync-engine/server";
import { createSyncHandler, SyncHttpError } from "@mintcd/sync-engine/transport/http-server";
import { noteCollections } from "./d1-notes.js";
import type { FixtureBinding } from "./d1-runtime.js";
import { initialRows, recordModel, recordPolicy, schema } from "./record-notes.js";

// Test-only maintenance routes. Applications apply migrations through deployment
// tooling and expose only their authorized sync handler.
export default {
  async fetch(request: Request, env: { DB: FixtureBinding }): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/__fixture/migrate") {
      await env.DB.exec(createD1RecordMigration({ schema, collections: noteCollections }));
      return Response.json({ migrated: true });
    }
    if (url.pathname === "/__fixture/inspect") {
      const rows = await env.DB.prepare("SELECT title FROM notes WHERE __sync_stream = ?").bind(url.searchParams.get("stream") ?? "notes").all<{ title: string }>();
      const entries = await env.DB.prepare("SELECT COUNT(*) AS count FROM sync_canonical").all<{ count: number }>();
      const decisions = await env.DB.prepare("SELECT COUNT(*) AS count FROM sync_decisions").all<{ count: number }>();
      const streams = await env.DB.prepare("SELECT COUNT(*) AS count FROM sync_streams").all<{ count: number }>();
      return Response.json({ rows: rows.results, entries: entries.results[0].count, decisions: decisions.results[0].count, streams: streams.results[0].count });
    }
    const handleSync = createSyncHandler({
      model: recordModel,
      limits: { maximumProposals: 2, maximumEntries: 32 },
      ...(url.pathname === "/limited" ? { maximumResponseBytes: 512 } : {}),
      resolveContext(incoming, scope) {
        if (incoming.headers.get("x-fixture-authorized-stream") !== scope.streamId) {
          throw new SyncHttpError(403, "access-denied", "This fixture stream is not authorized.");
        }
        if (incoming.headers.get("origin") !== "https://app.example") {
          throw new SyncHttpError(403, "origin-denied", "This fixture origin is not authorized.");
        }
        return { streamId: scope.streamId, context: { allowedStream: scope.streamId } };
      },
      async getAuthority(context, streamId) {
        if (context.allowedStream !== streamId) throw new Error("Fixture authorization binding failed.");
        const database = await openD1RecordDatabase({ database: env.DB, streamId, model: recordModel, collections: noteCollections, initialRows });
        return createRecordSyncAuthority({ database, model: recordModel, policy: (view, proposal, _context: { allowedStream: string }) => recordPolicy(view, proposal), limits: { maximumProposals: 2, maximumEntries: 32 } });
      },
    });
    return handleSync(request);
  },
};
