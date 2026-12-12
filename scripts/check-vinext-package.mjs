import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createWriteStream, existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { chromium } from "playwright";
import { Miniflare } from "miniflare";
import { generateSyncVinext } from "@mintcd/sync-engine-vinext/node";

const root = fileURLToPath(new URL("../", import.meta.url));
const runId = randomUUID();
const workspace = join(root, ".tmp", `vinext-package-${runId}`);
const appRoot = join(workspace, "app-fixture");
const logs = join(workspace, "logs");
await mkdir(logs, { recursive: true });
await cp(join(root, "scripts/fixtures/vinext-package"), appRoot, { recursive: true });
await mkdir(join(appRoot, "public"), { recursive: true });
for (const size of [192, 512]) await writeFile(join(appRoot, "public", `icon-${size}.png`), png(size));
const config = {
  version: 1, appId: "generated_fixture", contractVersion: "generated-notes/1",
  wrangler: { config: "platform/wrangler.jsonc", binding: "DB" },
  collections: { notes: { fields: { id: { type: "string" }, title: { type: "string" }, folderId: { type: "string" } }, primaryKey: ["id"], indexes: { byFolder: ["folderId"] } } },
  pwa: { offlineEntry: "offline/entry.ts", scope: "/", navigationPaths: ["/", "/notes"], manifest: {
    id: "/", name: "Generated sync package fixture", shortName: "Generated sync", startUrl: "/notes", scope: "/", display: "standalone",
    icons: [192, 512].map(size => ({ src: `/icon-${size}.png`, sizes: `${size}x${size}`, type: "image/png" })),
  } },
};
await writeFile(join(appRoot, "sync-engine.config.ts"), `import { defineSyncConfig } from "@mintcd/sync-engine-vinext/config";\nexport default defineSyncConfig(${JSON.stringify(config, null, 2)});\n`);
await mkdir(join(appRoot, "platform"), { recursive: true });
await writeFile(join(appRoot, "platform/wrangler.jsonc"), `{
  // Only the existing platform binding is consumed by the generator.
  "name": "generated-sync-fixture",
  "compatibility_date": "2026-08-06",
  "d1_databases": [{ "binding": "DB", "database_name": "local-only", "database_id": "local-only", "migrations_dir": "migrations", }],
}\n`);
const first = await generateSyncVinext({ root: appRoot, mode: "write" });
assert.equal(first.ok, true);
assert.equal((await generateSyncVinext({ root: appRoot, mode: "check" })).ok, true);
const route = await readFile(join(appRoot, "app/api/sync/route.ts"), "utf8");
assert.match(route, /createPolicy\(model\)/);
assert.match(route, /cloudflare:workers/);
const planFiles = JSON.parse(await readFile(join(appRoot, ".sync-engine/vinext.manifest.json"), "utf8")).files.map(file => file.path);
assert.deepEqual(planFiles, ["app/api/sync/route.ts", "sync/generated.ts"]);
const migration = await readFile(join(appRoot, "platform/migrations/0001_sync_generated_fixture.sql"), "utf8");

// SQL executes in the pinned native local workerd D1 implementation. The
// production Vinext Node test substitutes only its Cloudflare env binding.
const worker = new Miniflare({ modules: true,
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
  d1Databases: ["DB"], compatibilityDate: "2026-08-06", cf: false, host: "127.0.0.1",
});
async function sql(input) {
  const response = await worker.dispatchFetch("http://local-d1/sql", { method: "POST", body: JSON.stringify(input) });
  const result = await response.json(); if (!response.ok) throw new Error(result.message); return result;
}
const bridgeToken = randomUUID();
const bridge = createServer(async (request, response) => {
  try {
    if (request.method !== "POST" || request.headers.authorization !== `Bearer ${bridgeToken}`) { response.writeHead(403).end(); return; }
    const chunks = []; let length = 0;
    for await (const chunk of request) { length += chunk.length; if (length > 1_000_000) throw new Error("Fixture bridge body too large."); chunks.push(chunk); }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(await sql(JSON.parse(Buffer.concat(chunks).toString("utf8")))));
  } catch (error) { response.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ message: error.message })); }
});
const checks = [];
const passed = value => { checks.push(value); console.log(`PASS ${value}`); };
let browser, context, running;
try {
  await sql({ mode: "exec", sql: migration });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  const environment = { ...process.env, SYNC_ENGINE_FIXTURE_D1_URL: `http://127.0.0.1:${bridge.address().port}`, SYNC_ENGINE_FIXTURE_D1_TOKEN: bridgeToken, NO_COLOR: "1", FORCE_COLOR: "0" };
  await command("production-build", [join(root, "node_modules/vite/bin/vite.js"), "build"], environment);
  const output = join(appRoot, "dist/client");
  const metadata = JSON.parse(await readFile(join(output, ".sync-engine-pwa/generated_fixture/build.json"), "utf8"));
  for (const file of await readdir(output, { recursive: true, withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".js")) continue;
    const content = await readFile(join(file.parentPath, file.name), "utf8");
    for (const marker of [bridgeToken, "SYNC_ENGINE_FIXTURE_D1_TOKEN", "Fixture stream access denied.", "se_generated_fixture_notes", "cloudflare:workers"]) assert.equal(content.includes(marker), false, `Server marker leaked into ${file.name}`);
  }
  passed("Wrangler/config generation builds the real endpoint, typed client and bundled PWA without browser server leaks");
  const installed = process.platform === "win32" ? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" : undefined;
  const executablePath = process.env.SYNC_ENGINE_BROWSER_PATH ?? (existsSync(chromium.executablePath()) ? chromium.executablePath() : installed && existsSync(installed) ? installed : undefined);
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const port = await availablePort(); const origin = `http://127.0.0.1:${port}`;
  running = startCommand("production", [join(root, "node_modules/vinext/dist/cli.js"), "start", "--port", String(port), "--hostname", "127.0.0.1"], environment);
  await waitUntilReady(origin, running);
  context = await browser.newContext();
  await authenticate("alice");
  const streamId = `generated-fixture/alice/${runId}`;
  let page = await context.newPage();
  const errors = [];
  const observe = page => { page.on("pageerror", error => errors.push(error.message)); page.on("console", message => { if (message.type() === "error") console.log(`BROWSER ${message.text()}`); }); };
  observe(page);
  await page.goto(`${origin}/?stream=${encodeURIComponent(streamId)}`); await ready(page);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  assert.equal(await page.locator('link[rel="manifest"]').count(), 1);
  assert.equal((await fetch(`${origin}/sync-worker.js`)).status, 200);
  passed("new Vinext plugin auto-registers a native controlling worker and install manifest");

  await page.evaluate(() => globalThis.generatedFixture.insert("note-1", "Created through generated engine", "insert-one"));
  let local = await page.evaluate(() => globalThis.generatedFixture.list());
  assert.deepEqual(local.rows, [{ id: "note-1", title: "Created through generated engine" }]);
  assert.equal(local.status.pendingCount, 1);
  await page.evaluate(() => globalThis.generatedFixture.sync());
  await page.evaluate(() => globalThis.generatedFixture.update("note-1", "Updated through generated engine", "update-one"));
  await page.evaluate(() => globalThis.generatedFixture.sync());
  assert.equal((await page.evaluate(() => globalThis.generatedFixture.worker())).mode, "worker");
  assert.equal((await title(streamId)).title, "Updated through generated engine");
  passed("generated engine insert/update/select/where runs worker-owned HTTP D1 commits and local reconciliation");

  await page.evaluate(() => globalThis.generatedFixture.close()); await page.close();
  await context.setOffline(true);
  page = await context.newPage(); observe(page); await page.goto(`${origin}/notes`); await ready(page);
  assert.equal((await page.evaluate(() => globalThis.generatedFixture.read("note-1"))).row.title, "Updated through generated engine");
  await page.evaluate(() => globalThis.generatedFixture.update("note-1", "Offline durable", "offline-update"));
  await page.evaluate(() => globalThis.generatedFixture.close()); await page.close();
  page = await context.newPage(); observe(page); await page.goto(`${origin}/notes`); await ready(page);
  local = await page.evaluate(() => globalThis.generatedFixture.list());
  assert.deepEqual(local.rows, [{ id: "note-1", title: "Offline durable" }]); assert.equal(local.status.pendingCount, 1);
  passed("generated PWA cold deep-link launch and fluent offline mutation survive closing every page twice");
  await context.setOffline(false); await page.evaluate(() => globalThis.generatedFixture.sync());
  assert.equal((await title(streamId)).title, "Offline durable");
  assert.equal((await page.evaluate(() => globalThis.generatedFixture.status())).replica.pendingCount, 0);
  passed("reconnection reconciles the persisted generated CRUD intent through the native worker and real D1");

  await context.clearCookies();
  await page.evaluate(() => globalThis.generatedFixture.update("note-1", "Authenticated later", "auth-update"));
  const denied = await page.evaluate(async () => { try { await globalThis.generatedFixture.sync(); return null; } catch (error) { return error.code; } });
  assert.equal(denied, "access");
  assert.equal((await page.evaluate(() => globalThis.generatedFixture.status())).replica.pendingCount, 1);
  await authenticate("alice");
  const beforeLogout = await page.evaluate(() => globalThis.generatedFixture.status());
  await page.evaluate(() => globalThis.generatedFixture.logout(false));
  await page.evaluate(stream => globalThis.generatedFixture.login("alice", stream), streamId);
  const resumed = await page.evaluate(() => globalThis.generatedFixture.status());
  assert.equal(resumed.replica.clientId, beforeLogout.replica.clientId);
  assert.equal(resumed.replica.nextClientSequence, beforeLogout.replica.nextClientSequence);
  assert.equal(resumed.replica.pendingCount, 1);
  await page.evaluate(() => globalThis.generatedFixture.sync());
  assert.equal((await title(streamId)).title, "Authenticated later");
  passed("access failure retains pending work and same-account logout/sign-in resumes its original durable identity");

  await page.evaluate(() => globalThis.generatedFixture.logout(false));
  await authenticate("bob");
  const bobStream = `generated-fixture/bob/${runId}`;
  await page.evaluate(stream => globalThis.generatedFixture.login("bob", stream), bobStream);
  assert.deepEqual((await page.evaluate(() => globalThis.generatedFixture.list())).rows, []);
  assert.notEqual((await page.evaluate(() => globalThis.generatedFixture.status())).replica.clientId, beforeLogout.replica.clientId);
  await page.evaluate(() => globalThis.generatedFixture.insert("note-1", "Bob only", "bob-insert"));
  await page.evaluate(() => globalThis.generatedFixture.sync());
  assert.equal((await title(bobStream)).title, "Bob only"); assert.equal((await title(streamId)).title, "Authenticated later");
  await page.evaluate(() => globalThis.generatedFixture.remove("note-1", "bob-delete"));
  await page.evaluate(() => globalThis.generatedFixture.sync());
  assert.equal(await title(bobStream), undefined);
  assert.deepEqual((await page.evaluate(() => globalThis.generatedFixture.list())).rows, []);
  passed("account switch opens separate typed state and generated delete commits without changing the previous account");

  await page.evaluate(() => globalThis.generatedFixture.close());
  await page.evaluate(() => globalThis.generatedFixture.logout(false));
  await authenticate("alice");
  await page.goto(`${origin}/hook`);
  await page.waitForFunction(() => globalThis.generatedHookFixture?.snapshot().first === "ready" && globalThis.generatedHookFixture?.snapshot().second === "ready");
  assert.equal((await page.evaluate(() => globalThis.generatedHookFixture.snapshot())).shared, true);
  await page.evaluate(() => globalThis.generatedHookFixture.remember());
  await page.evaluate(() => globalThis.generatedHookFixture.insert());
  await page.evaluate(() => globalThis.generatedHookFixture.consumers(1));
  await page.waitForFunction(() => !globalThis.generatedHookFixture.snapshot().second);
  assert.equal((await page.evaluate(() => globalThis.generatedHookFixture.read())).row.title, "Shared hook");
  assert.equal((await page.evaluate(() => globalThis.generatedHookFixture.status())).replica.pendingCount, 1);
  await page.evaluate(() => globalThis.generatedHookFixture.consumers(0));
  await page.waitForFunction(() => !globalThis.generatedHookFixture.snapshot().first);
  await eventually(() => page.evaluate(() => globalThis.generatedHookFixture.previousClosed()));
  await page.evaluate(() => globalThis.generatedHookFixture.consumers(2));
  await page.waitForFunction(() => globalThis.generatedHookFixture.snapshot().first === "ready" && globalThis.generatedHookFixture.snapshot().second === "ready");
  const hook = await page.evaluate(() => globalThis.generatedHookFixture.snapshot());
  assert.equal(hook.shared, true); assert.equal(hook.replaced, true); assert.deepEqual(hook.errors, []);
  assert.equal((await page.evaluate(() => globalThis.generatedHookFixture.read())).row.title, "Shared hook");
  passed("generated React hook shares an engine, preserves active consumers and closes/reopens durable state after the final unmount");
  await page.evaluate(() => globalThis.generatedHookFixture.sync());
  const aliceHook = await page.evaluate(() => globalThis.generatedHookFixture.status());
  assert.equal(aliceHook.replica.pendingCount, 0);
  await page.evaluate(() => globalThis.generatedHookFixture.logout());
  await authenticate("bob");
  await page.evaluate(() => globalThis.generatedHookFixture.switchAccount("bob"));
  await page.waitForFunction(() => {
    const state = globalThis.generatedHookFixture.snapshot();
    return state.accountId === "bob" && state.first === "ready" && state.second === "ready";
  });
  assert.equal((await page.evaluate(() => globalThis.generatedHookFixture.snapshot())).shared, true);
  assert.equal((await page.evaluate(() => globalThis.generatedHookFixture.read())).row, undefined);
  assert.notEqual((await page.evaluate(() => globalThis.generatedHookFixture.status())).replica.clientId, aliceHook.replica.clientId);
  passed("generated React hook switches configuration after logout and isolates the next account's state");
  await page.evaluate(() => globalThis.generatedHookFixture.insert());
  const beforeSameAccountSignIn = await page.evaluate(() => globalThis.generatedHookFixture.status());
  await page.evaluate(() => globalThis.generatedHookFixture.remember());
  await page.evaluate(() => globalThis.generatedHookFixture.logout());
  await page.waitForFunction(() => {
    const state = globalThis.generatedHookFixture.snapshot();
    return state.first === "error" && state.second === "error";
  });
  assert.equal(await page.evaluate(() => globalThis.generatedHookFixture.previousClosed()), true);
  await page.evaluate(() => globalThis.generatedHookFixture.rerender());
  await page.waitForFunction(() => document.querySelector("main")?.dataset.renderCount === "1");
  const loggedOutHook = await page.evaluate(() => globalThis.generatedHookFixture.snapshot());
  assert.equal(loggedOutHook.first, "error"); assert.equal(loggedOutHook.second, "error");
  await page.evaluate(() => globalThis.generatedHookFixture.signInAgainSameAccount());
  await page.waitForFunction(() => {
    const state = globalThis.generatedHookFixture.snapshot();
    return state.first === "ready" && state.second === "ready";
  });
  const signedInAgain = await page.evaluate(() => globalThis.generatedHookFixture.status());
  const resumedHook = await page.evaluate(() => globalThis.generatedHookFixture.snapshot());
  assert.equal(resumedHook.shared, true); assert.equal(resumedHook.replaced, true);
  assert.equal(signedInAgain.replica.clientId, beforeSameAccountSignIn.replica.clientId);
  assert.equal(signedInAgain.replica.nextClientSequence, beforeSameAccountSignIn.replica.nextClientSequence);
  assert.equal(signedInAgain.replica.pendingCount, beforeSameAccountSignIn.replica.pendingCount);
  assert.equal((await page.evaluate(() => globalThis.generatedHookFixture.read())).row.title, "Shared hook");
  passed("fresh configuration signs the same account back in without unmounting and preserves pending work and client identity");
  await page.evaluate(() => globalThis.generatedHookFixture.sync());
  const beforeDeployment = await page.evaluate(() => globalThis.generatedHookFixture.status());
  assert.equal(beforeDeployment.replica.pendingCount, 0);
  assert.equal((await title("generated-fixture/bob/hooks")).title, "Shared hook");
  const bootstrapRequest = page.waitForRequest(request => new URL(request.url()).searchParams.get("bootstrap") === "1");
  await page.evaluate(() => globalThis.generatedHookFixture.switchDeployment("deployment-1"));
  const outgoingBootstrap = await bootstrapRequest;
  assert.equal(outgoingBootstrap.method(), "POST");
  assert.equal((await outgoingBootstrap.allHeaders()).origin, origin);
  await page.waitForFunction(() => {
    const state = globalThis.generatedHookFixture.snapshot();
    return state.errors.length || (state.deploymentVersion === "deployment-1" && state.first === "ready" && state.second === "ready");
  });
  assert.deepEqual((await page.evaluate(() => globalThis.generatedHookFixture.snapshot())).errors, []);
  const deployed = await page.evaluate(() => globalThis.generatedHookFixture.status());
  assert.notEqual(deployed.replica.clientId, beforeDeployment.replica.clientId);
  assert.equal(deployed.replica.confirmedSequence, beforeDeployment.replica.confirmedSequence);
  assert.equal((await page.evaluate(() => globalThis.generatedHookFixture.read())).row.title, "Shared hook");
  await page.evaluate(() => globalThis.generatedHookFixture.remember());
  await page.evaluate(() => globalThis.generatedHookFixture.consumers(0));
  await page.waitForFunction(() => !globalThis.generatedHookFixture.snapshot().first);
  await eventually(() => page.evaluate(() => globalThis.generatedHookFixture.previousClosed()));
  await context.setOffline(true);
  await page.evaluate(() => globalThis.generatedHookFixture.consumers(2));
  await page.waitForFunction(() => globalThis.generatedHookFixture.snapshot().first === "ready" && globalThis.generatedHookFixture.snapshot().second === "ready");
  assert.equal((await page.evaluate(() => globalThis.generatedHookFixture.status())).replica.clientId, deployed.replica.clientId);
  assert.equal((await page.evaluate(() => globalThis.generatedHookFixture.read())).row.title, "Shared hook");
  await context.setOffline(false);
  passed("deployment bootstrap uses browser Origin authentication for a native D1 checkpoint and the matching deployment resumes offline");
  assert.deepEqual(errors, []);
  const result = { checks: checks.length, browser: await browser.version(), nativeWorker: true, nativeD1: true, generatedServerUnchanged: true, cloudflareBinding: "test-only loopback alias", remoteCloudflareDeployment: false, logs, metadata };
  await writeFile(join(workspace, "verification.json"), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  async function authenticate(account) { await context.clearCookies(); await context.addCookies([{ name: "generated-auth", value: account, url: origin, httpOnly: true, sameSite: "Lax" }]); }
} catch (error) { console.error(`Vinext package integration failed; inspect ${logs}`); throw error; }
finally {
  await context?.setOffline(false).catch(() => undefined);
  for (const page of context?.pages() ?? []) await page.evaluate(() => globalThis.generatedFixture?.close()).catch(() => undefined);
  await context?.close(); await browser?.close(); await stopCommand(running);
  if (bridge.listening) await new Promise(resolve => bridge.close(resolve));
  await worker.dispose();
}

async function title(streamId) { return (await sql({ mode: "all", sql: "SELECT title FROM se_generated_fixture_notes WHERE __sync_stream = ?", values: [streamId] })).results[0]; }
async function ready(page) {
  await page.waitForFunction(() => Boolean(globalThis.generatedFixture) || document.querySelector('[data-testid="package-state"]')?.textContent?.startsWith("error:"), undefined, { timeout: 30_000 });
  assert.equal(await page.getByTestId("package-state").textContent(), "Generated package ready");
}
async function eventually(predicate, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await withTimeout(Promise.resolve().then(predicate), Math.min(5_000, Math.max(1, end - Date.now())), "Condition check timed out")) return; await new Promise(resolve => setTimeout(resolve, 100)); }
  throw new Error("Condition did not become true within its budget.");
}
function startCommand(name, args, env) {
  const logPath = join(logs, `${name}.log`); const log = createWriteStream(logPath);
  const child = spawn(process.execPath, args, { cwd: appRoot, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); child.stdout.pipe(log); child.stderr.pipe(log);
  const done = new Promise((resolve, reject) => { child.on("error", reject); child.on("exit", (code, signal) => resolve({ code, signal })); }); void done.catch(() => undefined);
  return { child, done, logPath, log };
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
  const server = createServer(); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve)); const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port;
}
async function waitUntilReady(origin, task) {
  await eventually(async () => { if (task.child.exitCode !== null) throw new Error(await readFile(task.logPath, "utf8")); try { return (await fetch(origin, { signal: AbortSignal.timeout(2_000) })).ok; } catch { return false; } }, 60_000);
}
function withTimeout(promise, duration, message) {
  let timer; return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), duration); })]).finally(() => clearTimeout(timer));
}
function png(size) {
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) rows.set([31, 91, 63, 255], y * (size * 4 + 1) + 1 + x * 4);
  const chunk = (type, data) => {
    const name = Buffer.from(type), header = Buffer.alloc(4); header.writeUInt32BE(data.length); let crc = 0xffffffff;
    for (const value of Buffer.concat([name, data])) { crc ^= value; for (let index = 0; index < 8; index++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1; }
    const checksum = Buffer.alloc(4); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0); return Buffer.concat([header, name, data, checksum]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(size); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
