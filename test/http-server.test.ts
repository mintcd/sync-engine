import test from "node:test";
import assert from "node:assert/strict";
import { createSyncHandler, SyncHttpError } from "@mintcd/sync-engine/transport/http-server";
import { SyncError } from "@mintcd/sync-engine";
import { createIntentHash } from "@mintcd/sync-engine";
import { encodeSyncRequest } from "@mintcd/sync-engine";
import { createSyncAuthority } from "@mintcd/sync-engine/server";
import { createMemoryAuthorityStore } from "@mintcd/sync-engine/adapters/memory";
import { model, policy, initialState, createIntent } from "./fixtures/notes.js";
import type { SyncRequest, SyncResponse } from "@mintcd/sync-engine";
import type { SyncHandlerOptions, SyncRequestScope, ResolvedSyncContext } from "@mintcd/sync-engine/transport/http-server";

const encoder = new TextEncoder();
type Intent = ReturnType<typeof model.intent.decode>;
type Operation = ReturnType<typeof model.operation.decode>;
type Rejection = ReturnType<typeof model.rejection.decode>;
const pull = (overrides: Partial<SyncRequest<Intent>> & Record<string, unknown> = {}): { -readonly [K in keyof SyncRequest<Intent>]: SyncRequest<Intent>[K] } => ({ protocolVersion: 1, contractVersion: model.contractVersion, streamId: "notes", baseSequence: 0, maximumEntries: 2, proposals: [], ...overrides });
type Context = { userId?: string };
type HandlerOptions = SyncHandlerOptions<Intent, Operation, Rejection, Context>;
const response = (request: SyncRequest<Intent>): SyncResponse<Operation, Rejection> => ({ protocolVersion: 1, contractVersion: model.contractVersion, streamId: request.streamId,
  requestedBaseSequence: request.baseSequence, throughSequence: request.baseSequence, headSequence: request.baseSequence, entries: [], decisions: [] });
function request(body: BodyInit = JSON.stringify(pull()), options: RequestInit = {}) {
  return new Request("https://app.test/api/sync", { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body, ...(body instanceof ReadableStream ? { duplex: "half" } : {}), ...options });
}
function fixture(overrides: Partial<HandlerOptions> = {}) {
  const calls: { authorized: { req: Request; scope: SyncRequestScope }[]; authorities: { context: Context; streamId: string }[]; synchronized: { input: SyncRequest<Intent>; context: Context }[] } = { authorized: [], authorities: [], synchronized: [] };
  const handler = createSyncHandler<Intent, Operation, Rejection, Context>({ model,
    resolveContext(req, scope) { calls.authorized.push({ req, scope }); return { streamId: scope.streamId, context: { userId: "user" } }; },
    getAuthority(context, streamId) { calls.authorities.push({ context, streamId }); return { async synchronize(input, passedContext, options) {
      calls.synchronized.push({ input, context: passedContext }); const result = response(input); options?.validateResponse?.(result); return result;
    } }; }, ...overrides });
  return { handler, calls };
}
async function proposal(title: string) {
  const intent = createIntent("Untitled", title);
  return { operationId: "edit", clientId: "client", clientSequence: 1, intentHash: await createIntentHash(model.intent.encode(intent)), intent };
}

test("Fetch handler authenticates and binds stream context before accessing authority", async () => {
  const { handler, calls } = fixture();
  const result = await handler(request());
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), response(pull()));
  assert.equal(calls.authorized.length, 1);
  assert.equal(Object.isFrozen(calls.authorized[0].scope), true);
  assert.deepEqual(calls.authorities, [{ context: { userId: "user" }, streamId: "notes" }]);
  assert.deepEqual(calls.synchronized[0].context, { userId: "user" });
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.equal(result.headers.get("x-content-type-options"), "nosniff");
  assert.equal(result.headers.has("access-control-allow-origin"), false);
});

test("handler requires an authorization hook and never opens a mismatched authorized stream", async () => {
  assert.throws(() => createSyncHandler({ model, getAuthority() {} } as unknown as HandlerOptions), /required/);
  const { handler, calls } = fixture({ resolveContext: async () => ({ streamId: "another-user", context: {} }) });
  const result = await handler(request());
  assert.equal(result.status, 403);
  assert.equal((await result.json()).error.code, "access-denied");
  assert.equal(calls.authorities.length, 0);
});

test("resolved stream mutation cannot redirect the authorized authority lookup", async () => {
  const resolved = { streamId: "notes", context: { userId: "user" } };
  const lookups: string[] = [];
  const { handler } = fixture({ resolveContext() {
    queueMicrotask(() => { queueMicrotask(() => { resolved.streamId = "other-user"; }); });
    return resolved;
  }, getAuthority(context, streamId) {
    lookups.push(streamId);
    return { synchronize: async input => response(input) };
  } });
  const result = await handler(request());
  // It is safe either to reject a changed scope or to use the captured authorized stream.
  assert.ok(result.status === 403 || result.status === 200);
  assert.ok(lookups.every(streamId => streamId === "notes"));
});

for (const status of [401, 403, 429, 503]) test(`authorization hook can return public ${status} errors without authority access`, async () => {
  const { handler, calls } = fixture({ resolveContext() { throw new SyncHttpError(status, "app-denied", "Public reason", { retryAfterMs: 1500 }); } });
  const result = await handler(request());
  assert.equal(result.status, status);
  assert.equal(result.headers.get("retry-after"), "2");
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.deepEqual((await result.json()).error, { code: "app-denied", message: "Public reason", retryable: [429, 503].includes(status), retryAfterMs: 1500 });
  assert.equal(calls.authorities.length, 0);
});

test("unsupported methods, media types and encodings fail before authorization", async () => {
  const { handler, calls } = fixture();
  const get = await handler(new Request("https://app.test/api/sync"));
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
  for (const contentType of ["text/plain", "application/json; charset=latin1", "application/json; bad=value", "application/jsonp"]) {
    assert.equal((await handler(request(undefined, { headers: { "content-type": contentType } }))).status, 415);
  }
  assert.equal((await handler(request(undefined, { headers: { "content-type": "application/json", "content-encoding": "gzip" } }))).status, 415);
  assert.equal(calls.authorized.length, 0);
});

test("early rejection cancels an unread request body", async () => {
  let canceled = false;
  const stream = new ReadableStream({ cancel() { canceled = true; } });
  const { handler } = fixture();
  assert.equal((await handler(request(stream, { headers: { "content-type": "text/plain" } }))).status, 415);
  assert.equal(canceled, true);
});

test("malformed JSON and protocol limits fail before authorization", async () => {
  const { handler, calls } = fixture();
  for (const body of ["{", "null", JSON.stringify(pull({ extra: true }))]) assert.equal((await handler(request(body))).status, 400);
  assert.equal((await handler(request(JSON.stringify(pull({ maximumEntries: 9999 }))))).status, 413);
  assert.equal((await handler(request(JSON.stringify(pull({ contractVersion: "other" }))))).status, 409);
  assert.equal(calls.authorized.length, 0);
});

test("request byte limits reject oversized Content-Length before reading", async () => {
  let pulled = 0, canceled = false;
  const stream = new ReadableStream({ pull() { pulled++; }, cancel() { canceled = true; } });
  const { handler, calls } = fixture({ maximumRequestBytes: 256 });
  const result = await handler(request(stream, { headers: { "content-type": "application/json", "content-length": "9007199254740993000" } }));
  assert.equal(result.status, 413);
  assert.equal(canceled, true);
  assert.equal(pulled <= 1, true);
  assert.equal(calls.authorized.length, 0);
});

test("chunked request byte limits count UTF-8 bytes despite dishonest Content-Length", async () => {
  const body = JSON.stringify(pull({ streamId: "é".repeat(100) }));
  const bytes = encoder.encode(body);
  assert.ok(bytes.byteLength > body.length);
  let canceled = false, offset = 0;
  const stream = new ReadableStream({ pull(controller) {
    if (offset < bytes.length) { controller.enqueue(bytes.slice(offset, offset + 7)); offset += 7; }
    else controller.close();
  }, cancel() { canceled = true; } });
  const { handler, calls } = fixture({ maximumRequestBytes: body.length });
  const result = await handler(request(stream, { headers: { "content-type": "application/json", "content-length": "1" } }));
  assert.equal(result.status, 413);
  assert.equal(canceled, true);
  assert.equal(calls.authorized.length, 0);
});

test("UTF-8 split across chunks decodes correctly and invalid byte sequences fail", async () => {
  const bytes = encoder.encode(JSON.stringify(pull({ streamId: "é😀" })));
  let offset = 0;
  const stream = new ReadableStream({ pull(controller) { if (offset < bytes.length) controller.enqueue(bytes.slice(offset, ++offset)); else controller.close(); } });
  const { handler, calls } = fixture();
  assert.equal((await handler(request(stream))).status, 200);
  assert.equal(calls.authorities[0].streamId, "é😀");
  const invalid = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([0xff])); controller.close(); } });
  assert.equal((await handler(request(invalid))).status, 400);
});

test("aborting a stalled request body cancels its reader and never authorizes", async () => {
  let canceled = false;
  const controller = new AbortController();
  const stream = new ReadableStream({ cancel() { canceled = true; } });
  const { handler, calls } = fixture();
  const pending = handler(request(stream, { signal: controller.signal }));
  controller.abort();
  const result = await pending;
  assert.equal(result.status, 408);
  assert.equal(canceled, true);
  assert.equal(calls.authorized.length, 0);
});

test("aborting a stalled authorization hook does not open the authority later", async () => {
  let release!: (context: ResolvedSyncContext<Context>) => void;
  const controller = new AbortController();
  const gate = new Promise<ResolvedSyncContext<Context>>(resolve => { release = resolve; });
  const { handler, calls } = fixture({ resolveContext: () => gate });
  const pending = handler(request(undefined, { signal: controller.signal }));
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  assert.equal((await pending).status, 408);
  release({ streamId: "notes", context: {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.authorities.length, 0);
});

for (const [code, status] of [["identity-conflict", 409], ["invalid-cursor", 409], ["commit-conflict", 503], ["corrupt-state", 500]] as const) {
  test(`handler sanitizes ${code} as ${status}`, async () => {
    const { handler } = fixture({ getAuthority() { throw new SyncError(code, "secret token = do-not-send"); } });
    const result = await handler(request());
    assert.equal(result.status, status);
    const body = await result.text();
    assert.equal(body.includes("secret"), false);
    assert.equal(JSON.parse(body).error.code, code);
  });
}

test("unknown server failures are sanitized and cannot set response headers", async () => {
  const { handler } = fixture({ getAuthority() { throw new Error("D1 connection secret=supersecret"); } });
  const result = await handler(request());
  assert.equal(result.status, 500);
  assert.deepEqual(await result.json(), { protocolVersion: 1, error: { code: "internal-error", message: "The sync endpoint failed to process the request.", retryable: false } });
});

test("response byte guard rolls back the authority before an oversized result commits", async () => {
  const store = createMemoryAuthorityStore({ streamId: "notes", initialState, operation: model.operation, rejection: model.rejection });
  const authority = createSyncAuthority({ store, model, policy });
  const { handler } = fixture({ maximumResponseBytes: 300, getAuthority: () => ({ synchronize: (input, _context, options) => authority.synchronize(input, undefined, options) }) });
  const input = pull({ proposals: [await proposal("😀".repeat(200))] });
  const result = await handler(request(encodeSyncRequest(input, model)));
  assert.equal(result.status, 413);
  assert.equal((await result.json()).error.code, "response-too-large");
  const snapshot = await store.read({ baseSequence: 0, maximumEntries: 2, identities: [] });
  assert.equal(snapshot.headSequence, 0);
  assert.equal(snapshot.revision, 0);
  assert.deepEqual(snapshot.state, initialState);
});

test("post-return validation rejects a custom authority that ignores the guard", async () => {
  const { handler } = fixture({ getAuthority: () => ({ synchronize: async () => response(pull({ baseSequence: 1 })) }) });
  assert.equal((await handler(request())).status, 500);
});

test("even tiny response limits bound error bodies", async () => {
  const { handler } = fixture({ maximumResponseBytes: 8 });
  const result = await handler(request("{"));
  assert.equal(result.status, 400);
  assert.equal((await result.arrayBuffer()).byteLength, 0);
});

test("public HTTP error construction validates status, code, message and delay", () => {
  for (const args of [[200, "bad", "bad"], [401, "Bad Code", "bad"], [401, "bad", "x".repeat(1025)], [429, "busy", "busy", { retryAfterMs: -1 }]] satisfies ConstructorParameters<typeof SyncHttpError>[]) assert.throws(() => new SyncHttpError(...(args as ConstructorParameters<typeof SyncHttpError>)), TypeError);
});
