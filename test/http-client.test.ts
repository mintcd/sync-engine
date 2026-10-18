import test from "node:test";
import assert from "node:assert/strict";
import { createHttpSyncTransport, HttpSyncTransportError, HttpSyncProtocolError } from "@mintcd/sync-engine/transport/http-client";
import { createSyncHandler } from "@mintcd/sync-engine/transport/http-server";
import { SyncTransportError, createSyncEngine } from "@mintcd/sync-engine/client";
import { SyncError } from "@mintcd/sync-engine";
import { createIntentHash } from "@mintcd/sync-engine";
import { encodeSyncResponse } from "@mintcd/sync-engine";
import { createMemoryRecordDatabase } from "@mintcd/sync-engine/adapters/memory";
import { openRecordReplica } from "@mintcd/sync-engine/records";
import { createRecordSyncAuthority } from "@mintcd/sync-engine/server";
import { model } from "./fixtures/notes.js";
import { schema, initialRows, recordModel, recordPolicy, createRecordIntent } from "./fixtures/record-notes.js";
import type { SyncRequest, SyncResponse } from "@mintcd/sync-engine";
import type { HttpSyncTransportOptions } from "@mintcd/sync-engine/transport/http-client";

type Intent = ReturnType<typeof model.intent.decode>;
type Operation = ReturnType<typeof model.operation.decode>;
type Rejection = ReturnType<typeof model.rejection.decode>;
const pull = (overrides: Partial<SyncRequest<Intent>> & Record<string, unknown> = {}): { -readonly [K in keyof SyncRequest<Intent>]: SyncRequest<Intent>[K] } => ({ protocolVersion: 1, contractVersion: model.contractVersion, streamId: "notes", baseSequence: 0, maximumEntries: 2, proposals: [], ...overrides });
const empty = (overrides: Partial<SyncResponse<Operation, Rejection>> = {}): SyncResponse<Operation, Rejection> => ({ protocolVersion: 1, contractVersion: model.contractVersion, streamId: "notes", requestedBaseSequence: 0, throughSequence: 0, headSequence: 0, entries: [], decisions: [], ...overrides });
const json = (body: unknown = empty(), options: ResponseInit = {}) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json; charset=utf-8" }, ...options });
const create = (overrides: Partial<HttpSyncTransportOptions<Intent, Operation, Rejection>> = {}) => createHttpSyncTransport({ url: "https://app.test/api/sync", streamId: "notes", model, fetch: async () => json(), ...overrides });
const hasCode = (code: string) => (error: unknown) => error instanceof HttpSyncTransportError && error.code === code;
const envelope = (code: string, retryable = false) => ({ protocolVersion: 1, error: { code, message: "Public message", retryable } });

test("HTTP transport uses POST JSON, safe redirect policy and explicit credentials", async () => {
  let observed: { url: Parameters<typeof fetch>[0]; init: RequestInit | undefined } | undefined;
  const transport = create({ credentials: "include", headers: { authorization: "Bearer token", "content-type": "text/plain" }, fetch: async (url, init) => { observed = { url, init }; return json(); } });
  assert.deepEqual(await transport.exchange(pull()), empty());
  assert.ok(observed?.init);
  assert.equal(observed.url, "https://app.test/api/sync");
  assert.equal(observed.init.method, "POST");
  assert.equal(observed.init.redirect, "error");
  assert.equal(observed.init.cache, "no-store");
  assert.equal(observed.init.credentials, "include");
  assert.equal(new Headers(observed.init.headers).get("authorization"), "Bearer token");
  assert.equal(new Headers(observed.init.headers).get("content-type"), "application/json; charset=utf-8");
  assert.deepEqual(JSON.parse(String(observed.init.body)), pull());
});

test("dynamic credentials are refreshed for each exchange", async () => {
  const tokens: (string | null)[] = []; let current = 0;
  const transport = create({ headers: async () => ({ authorization: `Bearer ${++current}` }), fetch: async (_url, init) => { tokens.push(new Headers(init?.headers).get("authorization")); return json(); } });
  await transport.exchange(pull()); await transport.exchange(pull());
  assert.deepEqual(tokens, ["Bearer 1", "Bearer 2"]);
});

test("request byte limits measure UTF-8 before invoking Fetch", async () => {
  let called = false;
  const intent = { kind: "rename" as const, baseTitle: "Untitled", title: "😀".repeat(40) };
  const input = pull({ proposals: [{ operationId: "edit", clientId: "client", clientSequence: 1, intentHash: await createIntentHash(intent), intent }] });
  const maximumRequestBytes = JSON.stringify(input).length;
  const transport = create({ maximumRequestBytes, fetch: async () => { called = true; return json(); } });
  await assert.rejects(transport.exchange(input), error => error instanceof SyncError && error.code === "limit-exceeded");
  assert.equal(called, false);
});

test("client rejects oversized response Content-Length and cancels without buffering", async () => {
  let canceled = false;
  const stream = new ReadableStream({ cancel() { canceled = true; } });
  const transport = create({ maximumResponseBytes: 256, fetch: async () => new Response(stream, { headers: { "content-type": "application/json", "content-length": "100000000000000000000" } }) });
  await assert.rejects(transport.exchange(pull()), hasCode("invalid-response"));
  assert.equal(canceled, true);
});

test("client counts actual streamed UTF-8 bytes despite dishonest Content-Length", async () => {
  const text = JSON.stringify({ title: "é".repeat(150) });
  const bytes = new TextEncoder().encode(text);
  let canceled = false;
  const stream = new ReadableStream({ start(controller) { controller.enqueue(bytes); }, cancel() { canceled = true; } });
  const transport = create({ maximumResponseBytes: text.length, fetch: async () => new Response(stream, { headers: { "content-type": "application/json", "content-length": "1" } }) });
  await assert.rejects(transport.exchange(pull()), error => error instanceof HttpSyncTransportError && error.code === "invalid-response" && error.cause instanceof Error && "code" in error.cause && error.cause.code === "too-large");
  assert.equal(canceled, true);
});

for (const [status, code, retryable] of [[401, "access", false], [403, "access", false], [408, "timeout", true], [429, "rate-limit", true], [502, "network", true], [503, "network", true], [504, "timeout", true], [500, "invalid-response", false], [413, "invalid-response", false]] as const) {
  test(`client classifies HTTP ${status} locally as ${code}`, async () => {
    const transport = create({ fetch: async () => json(envelope("app-error", !retryable), { status, headers: { "content-type": "application/json", "retry-after": "2" } }) });
    await assert.rejects(transport.exchange(pull()), error => {
      assert.ok(error instanceof SyncTransportError);
      assert.ok(error instanceof HttpSyncTransportError);
      assert.equal(error.code, code); assert.equal(error.retryable, retryable); assert.equal(error.retryAfterMs, 2000);
      assert.equal(error.httpStatus, status); assert.equal(error.serverCode, "app-error");
      return true;
    });
  });
}

for (const [status, code, retryable] of [[409, "identity-conflict", false], [409, "invalid-cursor", false], [503, "commit-conflict", true], [503, "closed", false], [500, "corrupt-state", false], [413, "limit-exceeded", false]] as const) {
  test(`client preserves known ${code} protocol error semantics`, async () => {
    const transport = create({ fetch: async () => json(envelope(code, !retryable), { status }) });
    await assert.rejects(transport.exchange(pull()), error => error instanceof HttpSyncProtocolError && error instanceof SyncError && error.code === code && error.retryable === retryable && error.httpStatus === status);
  });
}

test("untrusted server retryable flags and mismatched protocol codes cannot alter classification", async () => {
  const transport = create({ fetch: async () => json(envelope("commit-conflict", true), { status: 401 }) });
  await assert.rejects(transport.exchange(pull()), error => error instanceof HttpSyncTransportError && error.code === "access" && error.retryable === false);
  const html = create({ fetch: async () => new Response("<h1>Please login</h1>", { status: 401, headers: { "content-type": "text/html" } }) });
  await assert.rejects(html.exchange(pull()), error => error instanceof HttpSyncTransportError && error.code === "access" && error.serverCode === undefined);
});

test("invalid JSON, media types, protocol pages and streams are not reconciled", async () => {
  for (const result of [new Response("{", { headers: { "content-type": "application/json" } }), new Response(JSON.stringify(empty())), json(empty({ streamId: "another" })), json(empty({ requestedBaseSequence: 1, throughSequence: 1, headSequence: 1 })), json(empty({ throughSequence: 1, headSequence: 1 })), json(empty(), { status: 201 })]) {
    await assert.rejects(create({ fetch: async () => result }).exchange(pull()), hasCode("invalid-response"));
  }
});

test("response decisions must match the request identity and count", async () => {
  const intent = { kind: "rename" as const, baseTitle: "Untitled", title: "Draft" };
  const proposal = { operationId: "edit", clientId: "client", clientSequence: 1, intentHash: await createIntentHash(intent), intent };
  const input = pull({ proposals: [proposal] });
  await assert.rejects(create().exchange(input), hasCode("invalid-response"));
  const { intent: _intent, ...identity } = proposal;
  const result = empty({ decisions: [{ ...identity, operationId: "unsubmitted", status: "rejected", reason: { code: "empty-title", message: "empty" } }] });
  await assert.rejects(create({ fetch: async () => json(result) }).exchange(input), hasCode("invalid-response"));
});

test("matching response decisions may arrive in a different order", async () => {
  const intent = { kind: "rename" as const, baseTitle: "Untitled", title: "Draft" };
  const intentHash = await createIntentHash(intent);
  const proposals = [1, 2].map(index => ({ operationId: `edit-${index}`, clientId: "client", clientSequence: index, intentHash, intent }));
  const decisions = proposals.map(({ intent: _intent, ...identity }) => ({ ...identity, status: "rejected" as const, reason: { code: "empty-title" as const, message: "empty" } })).reverse();
  assert.deepEqual((await create({ fetch: async () => json(empty({ decisions })) }).exchange(pull({ proposals }))).decisions, decisions);
});

test("malformed Content-Length and invalid UTF-8 responses fail with typed errors", async () => {
  await assert.rejects(create({ fetch: async () => json(empty(), { headers: { "content-type": "application/json", "content-length": "invalid" } }) }).exchange(pull()), hasCode("invalid-response"));
  const bytes = new Uint8Array([0xff]);
  await assert.rejects(create({ fetch: async () => new Response(bytes, { headers: { "content-type": "application/json" } }) }).exchange(pull()), hasCode("invalid-response"));
});

test("client rejects a response page larger than the requested page", async () => {
  const entry = (index: number): SyncResponse<Operation, Rejection>["entries"][number] => ({ operationId: `op-${index}`, clientId: "other", clientSequence: index, intentHash: `sha256:${"a".repeat(64)}`, sequence: index, operation: { kind: "set-title", title: "Title" } });
  const result = empty({ throughSequence: 2, headSequence: 2, entries: [entry(1), entry(2)] });
  await assert.rejects(create({ fetch: async () => json(result) }).exchange(pull({ maximumEntries: 1 })), hasCode("invalid-response"));
});

test("aborted requests skip Fetch and abort stalled header suppliers", async () => {
  const aborted = new AbortController(); aborted.abort(); let called = false;
  const transport = create({ fetch: async () => { called = true; return json(); } });
  await assert.rejects(transport.exchange(pull(), { signal: aborted.signal }), hasCode("aborted"));
  assert.equal(called, false);
  const controller = new AbortController();
  const stalled = create({ headers: () => new Promise(() => {}) });
  const pending = stalled.exchange(pull(), { signal: controller.signal });
  controller.abort(); await assert.rejects(pending, hasCode("aborted"));
});

test("abort cancels a stalled response stream", async () => {
  let canceled = false, fetched!: () => void;
  const ready = new Promise<void>(resolve => { fetched = resolve; });
  const controller = new AbortController();
  const transport = create({ fetch: async () => { fetched(); return new Response(new ReadableStream({ cancel() { canceled = true; } }), { headers: { "content-type": "application/json" } }); } });
  const pending = transport.exchange(pull(), { signal: controller.signal });
  await ready; await new Promise(resolve => setImmediate(resolve)); controller.abort();
  await assert.rejects(pending, hasCode("aborted"));
  assert.equal(canceled, true);
});

test("a timeout AbortSignal preserves retryable timeout classification", async () => {
  let canceled = false;
  const signal = AbortSignal.timeout(5);
  const transport = create({ fetch: async () => new Response(new ReadableStream({ cancel() { canceled = true; } }), { headers: { "content-type": "application/json" } }) });
  // AbortSignal.timeout uses an unreferenced timer on Node; keep this test alive until it fires.
  const keepAlive = setTimeout(() => {}, 1000);
  try { await assert.rejects(transport.exchange(pull(), { signal }), error => error instanceof HttpSyncTransportError && error.code === "timeout" && error.retryable); }
  finally { clearTimeout(keepAlive); }
  assert.equal(canceled, true);
});

test("abort bounds a custom Fetch that ignores signals and cancels its late body", async () => {
  let release!: (response: Response) => void, canceled = false;
  const gate = new Promise<Response>(resolve => { release = resolve; });
  const controller = new AbortController();
  const transport = create({ fetch: () => gate });
  const pending = transport.exchange(pull(), { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve)); controller.abort();
  await assert.rejects(pending, hasCode("aborted"));
  release(new Response(new ReadableStream({ cancel() { canceled = true; } })));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(canceled, true);
});

test("network and mid-body failures are explicitly retryable", async () => {
  await assert.rejects(create({ fetch: async () => { throw new TypeError("ECONNRESET"); } }).exchange(pull()), error => error instanceof HttpSyncTransportError && error.code === "network" && error.retryable);
  const body = new ReadableStream({ start(controller) { controller.error(new Error("socket lost")); } });
  await assert.rejects(create({ fetch: async () => new Response(body, { headers: { "content-type": "application/json" } }) }).exchange(pull()), error => error instanceof HttpSyncTransportError && error.code === "network" && error.retryable);
});

test("transport rejects redirected responses and unsafe endpoint URLs", async () => {
  const redirected = json(); Object.defineProperty(redirected, "redirected", { value: true });
  await assert.rejects(create({ fetch: async () => redirected }).exchange(pull()), hasCode("invalid-response"));
  for (const url of ["", "file:///secret", "https://user:password@app.test/sync", "https://app.test/sync#bad"]) assert.throws(() => create({ url }), TypeError);
  assert.doesNotThrow(() => create({ url: "/api/sync" }));
});

test("late mutation of the request object cannot alter response correlation", async () => {
  const input = pull(); let release!: (headers: HeadersInit) => void;
  const gate = new Promise<HeadersInit>(resolve => { release = resolve; });
  const transport = create({ headers: () => gate });
  const pending = transport.exchange(input);
  input.baseSequence = 100;
  release({});
  assert.deepEqual(await pending, empty());
});

test("a dropped HTTP response retries the same durable proposal through createSyncEngine", async () => {
  const database = createMemoryRecordDatabase({ streamId: "notes", schema, initialRows });
  const authorityDatabase = createMemoryRecordDatabase({ streamId: "notes", schema, initialRows });
  const replica = await openRecordReplica({ database, clientId: "client", model: recordModel });
  const authority = createRecordSyncAuthority({ database: authorityDatabase, model: recordModel, policy: recordPolicy });
  const handler = createSyncHandler({ model: recordModel, resolveContext: (_request, scope) => ({ streamId: scope.streamId, context: undefined }), getAuthority: () => authority });
  let count = 0; const sent: unknown[] = [];
  const transport = createHttpSyncTransport({ url: "https://app.test/api/sync", model: recordModel, streamId: "notes", fetch: async (url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    const result = await handler(new Request(url, init));
    if (++count === 1) { await result.body!.cancel(); throw new TypeError("Response lost after durable commit"); }
    return result;
  } });
  const engine = await createSyncEngine({ replica, transport, syncOptions: { retry: { initialDelayMs: 0, maximumDelayMs: 0, jitterRatio: 0 } } });
  await engine.mutate(createRecordIntent("Untitled", "  Saved  "), { operationId: "edit" });
  const result = await engine.sync();
  assert.equal(result.reason, "settled"); assert.equal(result.retries, 1); assert.equal(result.attempts, 2);
  assert.deepEqual(sent[0], sent[1]);
  assert.equal((await engine.get("notes", ["note-1"])).row!.title, "Saved");
  assert.equal((await engine.readResolutions()).decisions.length, 1);
  const canonical = await authorityDatabase.transaction("readonly", tx => tx.scanInternal("canonical", { limit: 10 }));
  assert.equal(canonical.value.length, 1);
  await engine.close();
});
