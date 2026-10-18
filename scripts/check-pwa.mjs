import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createWriteStream, existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir, writeFile, rename } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { chromium } from "playwright";
import { Miniflare } from "miniflare";
import { createD1RecordMigration } from "@mintcd/sync-engine/adapters/d1";
import { generateVinext } from "@mintcd/sync-engine/integrations/vinext/node";
import { model } from "./fixtures/pwa/sync/model.mjs";
import { collections } from "./fixtures/pwa/sync/server-model.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const runId = randomUUID();
const workspace = join(root, ".tmp", `pwa-${runId}`);
const appRoot = join(workspace, "app-fixture");
const logs = join(workspace, "logs");
await mkdir(logs, { recursive: true });
await cp(join(root, "scripts/fixtures/pwa"), appRoot, { recursive: true });
await mkdir(join(appRoot, "public"), { recursive: true });
for (const size of [192, 512]) await writeFile(join(appRoot, "public", `icon-${size}.png`), png(size));
const config = {
  version: 1, contractVersion: model.contractVersion,
  pwa: { appId: "pwa-fixture", workerModule: "sync/worker.ts", offlineEntry: "offline/entry.ts",
    scope: "/", navigationPaths: ["/", "/notes"], manifest: {
      id: "/", name: "Sync engine PWA fixture", shortName: "Sync PWA", startUrl: "/notes", scope: "/", display: "standalone",
      icons: [192, 512].map(size => ({ src: `/icon-${size}.png`, sizes: `${size}x${size}`, type: "image/png" })),
    } },
};
await writeFile(join(appRoot, "sync.config.json"), JSON.stringify(config, null, 2));
assert.equal((await generateVinext({ root: appRoot, config, mode: "write" })).ok, true);
assert.equal((await generateVinext({ root: appRoot, config, mode: "check" })).ok, true);

// Reuse the local native D1 topology from the existing Vinext fixture. No cloud
// account, remote database or production credential is used by this test.
const worker = new Miniflare({
  modules: true,
  script: `export default { async fetch(request, env) {
    try {
      const input = await request.json();
      let result;
      if (input.mode === "exec") result = await env.DB.exec(input.sql);
      else if (input.mode === "batch") result = await env.DB.batch(input.statements.map(s => env.DB.prepare(s.sql).bind(...s.values)));
      else result = await env.DB.prepare(input.sql).bind(...input.values).all();
      return Response.json(result);
    } catch(error) { return Response.json({message: error.message}, {status: 500}); }
  } };`,
  // Match the pinned local workerd binary used by the existing D1 fixture.
  d1Databases: ["DB"], compatibilityDate: "2026-08-06", cf: false, host: "127.0.0.1",
});
async function sql(input) {
  const response = await worker.dispatchFetch("http://local-d1/sql", { method: "POST", body: JSON.stringify(input) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message);
  return result;
}
const bridgeToken = randomUUID();
const bridge = createServer(async (request, response) => {
  try {
    if (request.method !== "POST" || request.headers.authorization !== `Bearer ${bridgeToken}`) { response.writeHead(403).end(); return; }
    const chunks = [];
    for await (const chunk of request) { chunks.push(chunk); if (chunks.reduce((total, item) => total + item.length, 0) > 1_000_000) throw new Error("Fixture bridge body too large."); }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(await sql(JSON.parse(Buffer.concat(chunks).toString("utf8")))));
  } catch (error) { response.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ message: error.message })); }
});
const checks = [];
const passed = message => { checks.push(message); console.log(`PASS ${message}`); };
let browser;
let context;
let running;
let browserCdp;
const versions = new Map();
try {
  await sql({ mode: "exec", sql: createD1RecordMigration({ schema: model.schema, collections }) });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  const environment = { ...process.env, SYNC_ENGINE_PACKAGE_ROOT: root,
    SYNC_ENGINE_FIXTURE_D1_URL: `http://127.0.0.1:${bridge.address().port}`, SYNC_ENGINE_FIXTURE_D1_TOKEN: bridgeToken,
    NO_COLOR: "1", FORCE_COLOR: "0" };
  await command("production-build", [join(root, "node_modules/vite/bin/vite.js"), "build"], environment);
  const output = join(appRoot, "dist/client");
  let metadata = JSON.parse(await readFile(join(output, ".sync-engine-pwa/pwa-fixture/build.json"), "utf8"));
  const builtFiles = await readdir(output, { recursive: true, withFileTypes: true });
  for (const file of builtFiles) {
    if (!file.isFile() || !file.name.endsWith(".js")) continue;
    const filePath = join(file.parentPath, file.name);
    const content = await readFile(filePath, "utf8");
    for (const marker of [bridgeToken, "SYNC_ENGINE_FIXTURE_D1_TOKEN", "fixture_notes", "__sync_stream", "Missing trusted fixture context."]) assert.equal(content.includes(marker), false, `Server code leaked into ${filePath}`);
  }
  passed("production output contains bundled worker/shell and excludes D1 policy/credentials");
  const installed = process.platform === "win32" ? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" : undefined;
  const executablePath = process.env.SYNC_ENGINE_BROWSER_PATH ??
    (existsSync(chromium.executablePath()) ? chromium.executablePath() : installed && existsSync(installed) ? installed : undefined);
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const port = await availablePort();
  const origin = `http://127.0.0.1:${port}`;
  const args = [join(root, "node_modules/vinext/dist/cli.js"), "start", "--port", String(port), "--hostname", "127.0.0.1"];
  running = startCommand("production", args, environment);
  await waitUntilReady(origin, running);
  context = await browser.newContext();
  await context.addCookies([{ name: "pwa-auth", value: "valid", url: origin, httpOnly: true, sameSite: "Lax" }]);
  const streamId = `vinext-fixture/pwa/alice/${runId}`;
  let page = await context.newPage();
  browserCdp = await context.newCDPSession(page);
  browserCdp.on("ServiceWorker.workerVersionUpdated", event => { for (const item of event.versions) versions.set(item.versionId, item); });
  await browserCdp.send("ServiceWorker.enable");
  const errors = [];
  const observePage = page => { page.on("pageerror", error => errors.push(error.message)); page.on("console", message => { if (message.type() === "error") console.log(`BROWSER ${message.text()}`); }); };
  observePage(page);
  await page.goto(`${origin}/?stream=${encodeURIComponent(streamId)}`);
  await ready(page);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  assert.equal(await page.evaluate(() => globalThis.pwaFixture.offlineReady()), true);
  const manifest = await (await fetch(`${origin}/manifest.webmanifest`)).json();
  assert.equal(manifest.name, "Sync engine PWA fixture");
  assert.equal(manifest.start_url, "/notes");
  assert.equal(await page.locator('link[rel="manifest"]').count(), 1);
  const workerResponse = await fetch(`${origin}/sync-worker.js`);
  assert.equal(workerResponse.status, 200);
  assert.match(workerResponse.headers.get("content-type"), /javascript/);
  passed("Vite plugin auto-registers a controlling native service worker and exposes the install manifest");
  await page.evaluate(() => globalThis.pwaFixture.mutate("  Worker merged  ", "worker-first"));
  await page.evaluate(() => globalThis.pwaFixture.sync());
  assert.equal((await page.evaluate(() => globalThis.pwaFixture.read())).row.title, "Worker merged");
  assert.equal((await page.evaluate(() => globalThis.pwaFixture.worker())).mode, "worker");
  passed("native worker owns prepare, HTTP exchange, D1 merge and IndexedDB reconciliation");
  const otherPage = await context.newPage(); observePage(otherPage);
  await otherPage.goto(`${origin}/notes`); await ready(otherPage);
  const firstIdentity = await page.evaluate(() => globalThis.pwaFixture.descriptor());
  assert.equal((await otherPage.evaluate(() => globalThis.pwaFixture.descriptor())).clientId, firstIdentity.clientId);
  const concurrent = await Promise.all([
    page.evaluate(() => globalThis.pwaFixture.mutate(" Worker merged ", "tab-one")),
    otherPage.evaluate(() => globalThis.pwaFixture.mutate("Worker merged", "tab-two")),
  ]);
  assert.notEqual(concurrent[0].clientSequence, concurrent[1].clientSequence);
  await Promise.all([page.evaluate(() => globalThis.pwaFixture.sync()), otherPage.evaluate(() => globalThis.pwaFixture.sync())]);
  assert.equal((await page.evaluate(() => globalThis.pwaFixture.read())).status.confirmedSequence, 3);
  await otherPage.evaluate(() => globalThis.pwaFixture.close()); await otherPage.close();
  passed("two tabs share durable identity, allocate distinct sequences and coalesce worker reconciliation");
  await page.evaluate(() => globalThis.pwaFixture.close());
  await page.close();
  await context.setOffline(true);
  page = await context.newPage(); observePage(page);
  await page.goto(`${origin}/notes`);
  await ready(page);
  assert.equal((await page.evaluate(() => globalThis.pwaFixture.read())).row.title, "Worker merged");
  const lazy = await page.evaluate(() => globalThis.pwaFixture.lazy());
  assert.equal(lazy.title, "Worker merged");
  assert.equal(lazy.color, "rgb(31, 91, 63)");
  await page.evaluate(() => globalThis.pwaFixture.mutate("  Offline durable  ", "offline-edit"));
  assert.equal((await page.evaluate(() => globalThis.pwaFixture.read())).status.pendingCount, 1);
  await page.evaluate(() => globalThis.pwaFixture.close()); await page.close();
  page = await context.newPage(); observePage(page);
  await page.goto(`${origin}/notes`); await ready(page);
  let local = await page.evaluate(() => globalThis.pwaFixture.read());
  assert.equal(local.row.title, "  Offline durable  "); assert.equal(local.status.pendingCount, 1);
  passed("all tabs close and deep-link cold launch, lazy JS/CSS and local edits survive two offline restarts");
  await context.setOffline(false);
  await page.evaluate(() => globalThis.pwaFixture.sync());
  local = await page.evaluate(() => globalThis.pwaFixture.read());
  assert.equal(local.row.title, "Offline durable"); assert.equal(local.status.pendingCount, 0);
  passed("reconnection transforms the offline edit through D1 without losing its identity");
  await page.evaluate(async () => { await globalThis.pwaFixture.mutate("   ", "rejected-edit"); await globalThis.pwaFixture.sync(); });
  const resolutions = await page.evaluate(() => globalThis.pwaFixture.resolutions());
  assert.equal(resolutions.decisions.find(item => item.operationId === "rejected-edit").status, "rejected");
  assert.equal((await page.evaluate(() => globalThis.pwaFixture.read())).row.title, "Offline durable");
  passed("worker rejection restores visible records and retains a durable resolution");
  // Remove HttpOnly credentials without changing the durable outbox.
  await context.clearCookies();
  await page.evaluate(() => globalThis.pwaFixture.mutate("Authorized later", "expired-auth"));
  const denied = await page.evaluate(async () => { try { await globalThis.pwaFixture.sync(); return null; } catch (error) { return error.code; } });
  assert.equal(denied, "access");
  assert.equal((await page.evaluate(() => globalThis.pwaFixture.read())).status.pendingCount, 1);
  await context.addCookies([{ name: "pwa-auth", value: "valid", url: origin, httpOnly: true, sameSite: "Lax" }]);
  await page.evaluate(() => globalThis.pwaFixture.sync());
  passed("expired background credentials pause delivery and renewed credentials resume the original outbox");
  let serviceWorker = context.serviceWorkers().find(item => item.url() === `${origin}/sync-worker.js`);
  assert.ok(serviceWorker);
  await serviceWorker.evaluate(() => { globalThis.pwaFixtureControl.delayResponseMs = 1_000; });
  await page.evaluate(async () => { await globalThis.pwaFixture.mutate("No page needed", "close-last-page"); void globalThis.pwaFixture.sync().catch(() => undefined); });
  await eventually(async () => (await title(streamId)) === "No page needed");
  await page.close();
  await eventually(async () => (await readFromWorker(serviceWorker)).status.pendingCount === 0);
  assert.equal(context.pages().length, 0);
  passed("event.waitUntil persists a delayed response after the last page closes");
  page = await context.newPage(); observePage(page); await page.goto(`${origin}/notes`); await ready(page);
  browserCdp = await context.newCDPSession(page);
  browserCdp.on("ServiceWorker.workerVersionUpdated", event => { for (const item of event.versions) versions.set(item.versionId, item); });
  await browserCdp.send("ServiceWorker.enable");
  await serviceWorker.evaluate(() => { globalThis.pwaFixtureControl.delayResponseMs = 3_000; });
  await page.evaluate(async () => { await globalThis.pwaFixture.mutate("After killed worker", "terminated-response"); void globalThis.pwaFixture.sync().catch(() => undefined); });
  await eventually(async () => (await title(streamId)) === "After killed worker");
  const version = [...versions.values()].find(item => item.scriptURL === `${origin}/sync-worker.js` && item.runningStatus === "running" && item.status === "activated");
  assert.ok(version, "Native worker version must be observable");
  await browserCdp.send("ServiceWorker.stopWorker", { versionId: version.versionId });
  await page.evaluate(() => globalThis.pwaFixture.close()); await page.close();
  page = await context.newPage(); observePage(page); await page.goto(`${origin}/notes`); await ready(page);
  local = await page.evaluate(() => globalThis.pwaFixture.read());
  assert.equal(local.status.pendingCount, 1);
  await page.evaluate(() => globalThis.pwaFixture.sync());
  assert.equal((await page.evaluate(() => globalThis.pwaFixture.read())).status.pendingCount, 0);
  const canonicalCount = (await sql({ mode: "all", sql: "SELECT COUNT(*) AS count FROM sync_canonical WHERE stream_id = ?", values: [streamId] })).results[0].count;
  assert.equal(canonicalCount, 7);
  passed("native worker termination after D1 commit reopens safely and retries without duplicate history");
  // An unavailable worker uses the same protocol and store in the foreground.
  await page.evaluate(() => globalThis.pwaFixture.forceForeground());
  await page.evaluate(async () => { await globalThis.pwaFixture.mutate("Foreground recovered", "foreground-fallback"); await globalThis.pwaFixture.sync(); });
  assert.equal((await page.evaluate(() => globalThis.pwaFixture.worker())).mode, "foreground");
  passed("foreground fallback remains usable without an active worker target");
  // Native Background Sync registration is observed separately from CDP dispatch.
  const backgroundSupported = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    if (!registration.sync) return false;
    try { await registration.sync.register("sync-engine:pwa:main"); return true; }
    catch { return false; }
  });
  passed(`native Background Sync registration ${backgroundSupported ? "available" : "unavailable"}; execution timing remains browser-controlled`);
  // Cache update: the old offline shell/lazy graph remains usable while a failed
  // candidate install and then a waiting update are introduced.
  await page.evaluate(() => globalThis.pwaFixture.close());
  await page.reload(); await ready(page);
  await page.evaluate(() => globalThis.pwaFixture.mutate("Queued during update", "pending-upgrade"));
  const oldCacheKeys = await page.evaluate(() => caches.keys());
  await stopCommand(running); running = undefined;
  const lazyFile = join(appRoot, "offline/lazy.ts");
  await writeFile(lazyFile, (await readFile(lazyFile, "utf8")).replace("Lazy screen:", "Updated lazy screen:"));
  await command("production-update-build", [join(root, "node_modules/vite/bin/vite.js"), "build"], environment);
  const updatedMetadata = JSON.parse(await readFile(join(output, ".sync-engine-pwa/pwa-fixture/build.json"), "utf8"));
  const assetList = updatedMetadata.assets ?? updatedMetadata.precache?.assets;
  assert.ok(Array.isArray(assetList), "Build metadata must expose its explicit asset list");
  const brokenUrl = assetList.find(value => value.endsWith(".js"));
  assert.ok(brokenUrl);
  const brokenFile = resolve(output, `.${brokenUrl}`);
  assert.ok(brokenFile.startsWith(resolve(output) + sep));
  const backupFile = `${brokenFile}.fixture-backup`;
  await rename(brokenFile, backupFile);
  running = startCommand("production-update", args, environment); await waitUntilReady(origin, running);
  const failedInstall = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Candidate installation did not fail within its budget.")), 15_000);
      registration.addEventListener("updatefound", () => {
        const candidate = registration.installing;
        candidate.addEventListener("statechange", () => {
          if (candidate.state === "redundant" || candidate.state === "installed") { clearTimeout(timer); resolve(candidate.state); }
        });
      }, { once: true });
      registration.update().catch(error => { clearTimeout(timer); reject(error); });
    });
  });
  assert.equal(failedInstall, "redundant");
  await context.setOffline(true);
  assert.equal((await page.evaluate(() => globalThis.pwaFixture.lazy())).title, "Queued during update");
  const afterFailure = await page.evaluate(() => caches.keys());
  assert.ok(oldCacheKeys.every(key => afterFailure.includes(key)));
  passed("failed candidate asset install preserves the active offline shell and its lazy assets");
  await context.setOffline(false); await rename(backupFile, brokenFile);
  await page.evaluate(async () => { await (await navigator.serviceWorker.getRegistration()).update(); });
  await page.waitForFunction(async () => Boolean((await navigator.serviceWorker.getRegistration())?.waiting));
  const afterSuccess = await page.evaluate(() => caches.keys());
  assert.ok(oldCacheKeys.every(key => afterSuccess.includes(key)));
  passed("a successful update waits while an old tab is open and preserves older caches");
  await page.evaluate(() => globalThis.pwaFixture.close()); await page.close();
  await context.setOffline(true);
  page = await context.newPage(); observePage(page); await page.goto(`${origin}/notes`); await ready(page);
  assert.equal((await page.evaluate(() => globalThis.pwaFixture.read())).status.pendingCount, 1);
  assert.equal((await page.evaluate(() => globalThis.pwaFixture.read())).row.title, "Queued during update");
  await page.waitForFunction(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    return !registration?.waiting && registration?.active?.state === "activated";
  });
  await context.setOffline(false); await page.evaluate(() => globalThis.pwaFixture.sync());
  assert.equal((await page.evaluate(() => globalThis.pwaFixture.read())).status.pendingCount, 0);
  passed("pending edits survive worker activation and offline reopen, then reconcile after reconnect");
  const oldDescriptor = await page.evaluate(() => globalThis.pwaFixture.descriptor());
  await page.evaluate(() => globalThis.pwaFixture.logout());
  assert.equal(await page.evaluate(async name => (await indexedDB.databases()).some(item => item.name === name), oldDescriptor.databaseName), false);
  await page.evaluate(({ streamId }) => globalThis.pwaFixture.login("bob", streamId), { streamId: `vinext-fixture/pwa/bob/${runId}` });
  await page.reload(); await ready(page);
  const newDescriptor = await page.evaluate(() => globalThis.pwaFixture.descriptor());
  assert.equal(newDescriptor.accountId, "bob");
  assert.notEqual(newDescriptor.clientId, oldDescriptor.clientId);
  assert.equal((await page.evaluate(() => globalThis.pwaFixture.read())).row.title, "Original");
  passed("logout quiesces page/worker leases before cleanup and the next account opens separate state");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ checks: checks.length, browser: await browser.version(), nativeWorker: true,
    nativeBackgroundSyncRegistration: backgroundSupported, syntheticBackgroundSyncDispatch: false,
    remoteCloudflareDeployment: false, logs, metadata, updatedMetadata }, null, 2));
} catch (error) { console.error(`PWA integration failed; inspect ${logs}`); throw error; }
finally {
  await context?.setOffline(false).catch(() => undefined);
  for (const page of context?.pages() ?? []) await page.evaluate(() => globalThis.pwaFixture?.close()).catch(() => undefined);
  await context?.close(); await browserCdp?.detach().catch(() => undefined); await browser?.close();
  await stopCommand(running);
  if (bridge.listening) await new Promise(resolve => bridge.close(resolve));
  await worker.dispose();
}

async function title(streamId) { return (await sql({ mode: "all", sql: "SELECT title FROM fixture_notes WHERE __sync_stream = ?", values: [streamId] })).results[0]?.title; }
async function readFromWorker(serviceWorker) {
  return serviceWorker.evaluate(async () => {
    const request = indexedDB.open("sync-engine-pwa-fixture-bootstrap");
    const registry = await new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    const read = registry.transaction("replicas").objectStore("replicas").get("main");
    const descriptor = await new Promise(resolve => { read.onsuccess = () => resolve(read.result); }); registry.close();
    const opening = indexedDB.open(descriptor.databaseName);
    const database = await new Promise(resolve => { opening.onsuccess = () => resolve(opening.result); });
    const transaction = database.transaction("internal:meta");
    const values = transaction.objectStore("internal:meta").getAll();
    const result = await new Promise(resolve => { values.onsuccess = () => resolve(values.result); }); database.close();
    return { status: result.find(item => item.streamId === descriptor.streamId).value };
  });
}
async function eventually(predicate, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await withTimeout(Promise.resolve().then(predicate), Math.min(5_000, Math.max(1, end - Date.now())), "Condition check timed out")) return; await new Promise(resolve => setTimeout(resolve, 100)); }
  throw new Error("Condition did not become true within its budget.");
}
async function ready(page) {
  await page.waitForFunction(() => Boolean(globalThis.pwaFixture) || document.querySelector('[data-testid="pwa-state"]')?.textContent?.startsWith("error:"), undefined, { timeout: 30_000 });
  assert.equal(await page.getByTestId("pwa-state").textContent(), "PWA fixture ready");
}
function startCommand(name, args, env) {
  const logPath = join(logs, `${name}.log`); const log = createWriteStream(logPath);
  const child = spawn(process.execPath, args, { cwd: appRoot, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.pipe(log); child.stderr.pipe(log);
  const done = new Promise((resolve, reject) => { child.on("error", reject); child.on("exit", (code, signal) => resolve({ code, signal })); });
  void done.catch(() => undefined); return { child, done, logPath, log };
}
async function command(name, args, env) {
  const task = startCommand(name, args, env);
  try { const result = await withTimeout(task.done, 180_000, `${name} timed out`); if (result.code !== 0) throw new Error(`${name} exited ${result.code}:\n${await readFile(task.logPath, "utf8")}`); }
  finally { await stopCommand(task); }
}
async function stopCommand(task) {
  if (!task) return;
  if (task.child.exitCode === null && task.child.signalCode === null) task.child.kill();
  await withTimeout(task.done, 10_000, "Child did not stop").catch(() => task.child.kill("SIGKILL")); task.log.end();
}
async function availablePort() {
  const server = createServer(); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port;
}
async function waitUntilReady(origin, task) {
  await eventually(async () => {
    if (task.child.exitCode !== null) throw new Error(await readFile(task.logPath, "utf8"));
    try { return (await fetch(origin, { signal: AbortSignal.timeout(2_000) })).ok; } catch { return false; }
  }, 60_000);
}
function withTimeout(promise, duration, message) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), duration); })]).finally(() => clearTimeout(timer));
}
function png(size) {
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const offset = y * (size * 4 + 1) + 1 + x * 4; rows.set([31, 91, 63, 255], offset);
  }
  const chunk = (type, data) => {
    const name = Buffer.from(type); const header = Buffer.alloc(4); header.writeUInt32BE(data.length);
    let crc = 0xffffffff;
    for (const value of Buffer.concat([name, data])) { crc ^= value; for (let index = 0; index < 8; index++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1; }
    const checksum = Buffer.alloc(4); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([header, name, data, checksum]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(size); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
