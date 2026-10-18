import test from "node:test";
import assert from "node:assert/strict";
import { SyncError } from "@mintcd/sync-engine";
import { SyncTransportError } from "@mintcd/sync-engine/client";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import type { SyncWorkerRequest } from "../dist/pwa/protocol.js";
import type { SyncResult } from "@mintcd/sync-engine/client";

const { PwaSyncError, decodeSyncWorkerRequest, decodeSyncWorkerReply, encodeSyncWorkerFailure, syncWorkerFailure, syncWorkerTag } = await import(pathToFileURL(resolve(process.cwd(), "dist/pwa/protocol.js")).href) as typeof import("../dist/pwa/protocol.js");

const request: SyncWorkerRequest = { type: "sync-engine:pwa", version: 1, contractVersion: "notes/v1", replicaKey: "account-a", id: "request-1", command: "sync" };
const status = { streamId: "notes", clientId: "client", revision: 1, confirmedSequence: 1, headSequence: 1, nextClientSequence: 2, pendingCount: 0, acceptedAwaitingCount: 0, resolutionCount: 1 };
const progress: SyncResult = { status, rounds: 1, attempts: 1, retries: 0, reason: "settled" };
const reply = { type: request.type, version: 1, contractVersion: request.contractVersion, replicaKey: request.replicaKey, id: request.id, ok: true, result: progress };
const code = (expected: string) => (error: unknown) => error instanceof PwaSyncError && error.code === expected;

test("PWA messages accept bounded identities and sync bounds without executable configuration", () => {
  assert.deepEqual(decodeSyncWorkerRequest(request), request);
  const options = { maximumRounds: 1, maximumProposals: 0, retry: { maximumRetries: 0, jitterRatio: 0.5 } };
  assert.deepEqual(decodeSyncWorkerRequest({ ...request, options }).options, options);
  for (const input of [null, [], { ...request, url: "https://attacker.invalid" }, { ...request, command: "run-script" }, { ...request, replicaKey: "x".repeat(129) }, { ...request, id: "bad\nidentity" }, { ...request, options: { signal: {} } }, { ...request, options: { maximumRounds: Infinity } }, { ...request, options: { retry: { jitterRatio: 2 } } }, { ...request, command: "hello", options: {} }]) assert.throws(() => decodeSyncWorkerRequest(input), code("invalid-message"));
  assert.throws(() => decodeSyncWorkerRequest({ ...request, version: 2 }), code("unsupported-version"));
});

test("PWA replies validate correlation, fixed shape and bounded progress", () => {
  assert.deepEqual(decodeSyncWorkerReply(reply, request).result, progress);
  for (const input of [{ ...reply, id: "another-request" }, { ...reply, replicaKey: "another-account" }, { ...reply, result: { ...progress, status: { ...status, pendingCount: -1 } } }, { ...reply, result: { ...progress, rounds: "one" } }, { ...reply, error: { kind: "worker", code: "timeout" } }, { ...reply, secret: "never accepted" }]) assert.throws(() => decodeSyncWorkerReply(input, request), code("invalid-message"));
  assert.throws(() => decodeSyncWorkerReply({ ...reply, contractVersion: "notes/v2" }, request), code("contract-mismatch"));
  assert.equal(decodeSyncWorkerReply({ ...reply, result: undefined, shellReady: true }, { ...request, command: "hello" }).shellReady, true);
});

test("PWA worker results preserve existing core identities through the 1024-character boundary", () => {
  const longStatus = { ...status, streamId: "s".repeat(1024), clientId: "c".repeat(1024) };
  const response = { ...reply, result: { ...progress, status: longStatus } };
  assert.deepEqual(decodeSyncWorkerReply(response, request).result!.status, longStatus);
  for (const key of ["streamId", "clientId"]) {
    assert.throws(() => decodeSyncWorkerReply({ ...reply, result: { ...progress, status: { ...longStatus, [key]: "x".repeat(1025) } } }, request), code("invalid-message"));
  }
});

test("PWA failure exchange preserves structural error semantics without application prose", () => {
  for (const original of [new SyncTransportError("access", "private credential"), new SyncTransportError("rate-limit", "private credential", { retryAfterMs: 100 }), new SyncError("identity-conflict", "private credential"), new PwaSyncError("busy", "private credential")]) {
    const wire = encodeSyncWorkerFailure(original);
    assert.doesNotMatch(JSON.stringify(wire), /private|credential/);
    const decoded = syncWorkerFailure(decodeSyncWorkerReply({ ...reply, ok: false, result: undefined, error: wire }, request).error!);
    assert.ok("code" in decoded);
    assert.equal(decoded.code, original.code);
    assert.equal("retryAfterMs" in decoded ? decoded.retryAfterMs : undefined, "retryAfterMs" in original ? original.retryAfterMs : undefined);
  }
  assert.equal(encodeSyncWorkerFailure(new Error("secret stack")).code, "execution-failed");
  assert.throws(() => decodeSyncWorkerReply({ ...reply, ok: false, result: undefined, error: { kind: "transport", code: "made-up" } }, request), code("invalid-message"));
});

test("PWA background tags preserve opaque keys without aliases", () => {
  assert.equal(syncWorkerTag("account/a"), "sync-engine:pwa:account%2Fa");
  assert.notEqual(syncWorkerTag("account/a"), syncWorkerTag("account%2Fa"));
  assert.throws(() => syncWorkerTag(""), code("invalid-message"));
});
