import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createWriteStream, existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { Miniflare } from "miniflare";
import { createD1RecordMigration } from "@mintcd/sync-engine/adapters/d1";
import { model } from "./fixtures/vinext/sync/model.mjs";
import { collections } from "./fixtures/vinext/sync/server-model.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const runId = randomUUID();
const workspace = join(root, ".tmp", `vinext-${runId}`);
const appRoot = join(workspace, "app-fixture");
const logs = join(workspace, "logs");
await mkdir(logs, { recursive: true });
await cp(join(root, "scripts", "fixtures", "vinext"), appRoot, { recursive: true });

// Use the public filesystem generator so this check exercises the same files
// applications receive. The server module remains explicitly application-owned.
const { generateVinext } = await import("../dist/cli/index.js");
const generated = await generateVinext({
  root: appRoot,
  config: { version: 1, contractVersion: model.contractVersion,
    appDirectory: "app", endpoint: "/api/sync", serverModule: "sync/server.ts",
    serverExport: "handleSync", clientModule: "sync/client.generated.ts", scaffoldServer: false },
  mode: "write",
});
assert.equal(generated.ok, true, "The public generator must write a complete fixture.");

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
    if (request.method !== "POST" || request.headers.authorization !== `Bearer ${bridgeToken}`) {
      response.writeHead(403).end(); return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const result = await sql(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(result));
  } catch (error) {
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ message: error.message }));
  }
});

let browser;
let running;
const passed = [];
try {
  await sql({ mode: "exec", sql: createD1RecordMigration({ schema: model.schema, collections }) });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  const bridgeUrl = `http://127.0.0.1:${bridge.address().port}`;
  const environment = {
    ...process.env, SYNC_ENGINE_PACKAGE_ROOT: root,
    SYNC_ENGINE_FIXTURE_D1_URL: bridgeUrl, SYNC_ENGINE_FIXTURE_D1_TOKEN: bridgeToken,
    NO_COLOR: "1", FORCE_COLOR: "0",
  };
  const installed = process.platform === "win32" ? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" : undefined;
  const executablePath = process.env.SYNC_ENGINE_BROWSER_PATH
    ?? (existsSync(chromium.executablePath()) ? chromium.executablePath() : installed && existsSync(installed) ? installed : undefined);
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  for (const mode of ["development", "production"]) {
    if (mode === "production") {
      await command("production-build", [join(root, "node_modules/vite/bin/vite.js"), "build"], environment);
      await checkClientBoundary(join(appRoot, "dist", "client"));
      passed.push("production browser chunks exclude the server policy, D1 adapter, and bridge credential");
    }
    const port = await availablePort();
    const args = mode === "development"
      ? [join(root, "node_modules/vite/bin/vite.js"), "dev", "--port", String(port)]
      : [join(root, "node_modules/vinext/dist/cli.js"), "start", "--port", String(port), "--hostname", "127.0.0.1"];
    running = startCommand(mode, args, environment);
    const origin = `http://127.0.0.1:${port}`;
    await waitUntilReady(origin, running);
    const streamId = `vinext-fixture/${mode}-${runId}`;
    const context = await browser.newContext();
    const page = await context.newPage();
    const pageErrors = [];
    const browserModules = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    page.on("response", response => {
      if (response.headers()["content-type"]?.includes("javascript")) {
        browserModules.push(response.text().then(content => ({ content, url: response.url() })).catch(() => undefined));
      }
    });
    try {
      await page.goto(`${origin}/?stream=${encodeURIComponent(streamId)}`);
      await ready(page);
      const method = await fetch(`${origin}/api/sync`);
      assert.equal(method.status, 405, "Generated route must reject GET.");
      passed.push(`${mode}: generated App Router POST route is loaded by vinext`);

      const denied = await page.evaluate(async ({ endpoint, streamId }) => {
        const response = await fetch(endpoint, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ protocolVersion: 1, contractVersion: "vinext-notes/1",
            streamId, baseSequence: 0, maximumEntries: 10, proposals: [] }),
        });
        return response.status;
      }, { endpoint: "/api/sync", streamId });
      assert.equal(denied, 403, "The generated route must retain the application's authorization check.");
      passed.push(`${mode}: generated route preserves the application's authorization boundary`);

      await page.evaluate(async () => { await globalThis.syncFixture.mutate("  Trimmed title  ", "transform"); });
      let local = await page.evaluate(() => globalThis.syncFixture.read());
      assert.equal(local.row.title, "  Trimmed title  ");
      assert.equal(local.status.pendingCount, 1);
      await page.evaluate(() => globalThis.syncFixture.sync());
      local = await page.evaluate(() => globalThis.syncFixture.read());
      assert.equal(local.row.title, "Trimmed title");
      assert.equal(local.status.confirmedSequence, 1);
      assert.equal(local.status.pendingCount, 0);
      const queried = await page.evaluate(() => globalThis.syncFixture.query());
      assert.equal(queried.rows[0].title, "Trimmed title");
      passed.push(`${mode}: native IndexedDB optimistic writes become transformed D1 decisions through HTTP`);

      await page.evaluate(async () => {
        await globalThis.syncFixture.mutate("   ", "reject");
        await globalThis.syncFixture.sync();
      });
      local = await page.evaluate(() => globalThis.syncFixture.read());
      assert.equal(local.row.title, "Trimmed title");
      assert.equal(local.status.confirmedSequence, 1);
      const notices = await page.evaluate(() => globalThis.syncFixture.resolutions());
      assert.equal(notices.decisions.find(value => value.operationId === "reject").status, "rejected");
      passed.push(`${mode}: server rejection rolls back the local projection and retains a resolution`);

      await context.setOffline(true);
      await page.evaluate(() => globalThis.syncFixture.mutate("Offline edit", "offline"));
      const offline = await page.evaluate(async () => {
        try { await globalThis.syncFixture.sync(); return false; } catch { return true; }
      });
      assert.equal(offline, true);
      await page.evaluate(() => globalThis.syncFixture.reopen());
      local = await page.evaluate(() => globalThis.syncFixture.read());
      assert.equal(local.row.title, "Offline edit");
      assert.equal(local.status.pendingCount, 1);
      await context.setOffline(false);
      await page.reload();
      await ready(page);
      local = await page.evaluate(() => globalThis.syncFixture.read());
      assert.equal(local.row.title, "Offline edit");
      assert.equal(local.status.pendingCount, 1);
      await page.evaluate(() => globalThis.syncFixture.sync());
      local = await page.evaluate(() => globalThis.syncFixture.read());
      assert.equal(local.status.confirmedSequence, 2);
      assert.equal(local.status.pendingCount, 0);
      passed.push(`${mode}: offline outbox survives database reopen and page reload, then synchronizes`);

      const lost = await page.evaluate(async () => {
        await globalThis.syncFixture.mutate("After lost response", "lost-response");
        globalThis.syncFixture.loseNextResponse();
        try { await globalThis.syncFixture.sync(); return false; } catch { return true; }
      });
      assert.equal(lost, true);
      local = await page.evaluate(() => globalThis.syncFixture.read());
      assert.equal(local.status.confirmedSequence, 2);
      assert.equal(local.status.pendingCount, 1);
      const committed = await sql({ mode: "all", sql: "SELECT title FROM fixture_notes WHERE __sync_stream = ?", values: [streamId] });
      assert.equal(committed.results[0].title, "After lost response");
      await page.evaluate(async () => { await globalThis.syncFixture.reopen(); await globalThis.syncFixture.sync(); });
      local = await page.evaluate(() => globalThis.syncFixture.read());
      assert.equal(local.status.confirmedSequence, 3);
      assert.equal(local.status.pendingCount, 0);
      const history = await sql({ mode: "all", sql: "SELECT COUNT(*) AS count FROM sync_canonical WHERE stream_id = ?", values: [streamId] });
      assert.equal(history.results[0].count, 3, "Retry must not append duplicate canonical operations.");
      passed.push(`${mode}: retry after a committed lost response reuses its durable identity without duplicate D1 history`);
      assert.deepEqual(pageErrors, []);
      const loaded = (await Promise.all(browserModules)).filter(Boolean);
      assert.ok(loaded.length > 0, "Browser must load JavaScript modules.");
      for (const { content, url } of loaded) assertClientContent(content, url);
      passed.push(`${mode}: browser module graph excludes application policy, D1 storage, and bridge credentials`);
    } finally {
      await context.setOffline(false);
      await page.evaluate(() => globalThis.syncFixture?.close()).catch(() => {});
      await context.close();
      await stopCommand(running);
      running = undefined;
    }
  }
  console.log(`Passed ${passed.length} vinext integration checks in Chromium ${await browser.version()}:`);
  for (const message of passed) console.log(`  ${message}`);
  console.log(`Logs: ${logs}`);
} catch (error) {
  console.error(`vinext integration failed; inspect ${logs}`);
  throw error;
} finally {
  await stopCommand(running);
  await browser?.close();
  if (bridge.listening) await new Promise(resolve => bridge.close(resolve));
  await worker.dispose();
}

function startCommand(name, args, env) {
  const logPath = join(logs, `${name}.log`);
  const log = createWriteStream(logPath);
  const child = spawn(process.execPath, args, { cwd: appRoot, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  void done.catch(() => {});
  return { child, done, logPath, log };
}
async function command(name, args, env) {
  const task = startCommand(name, args, env);
  try {
    const result = await withTimeout(task.done, 180_000, `${name} timed out`);
    if (result.code !== 0) throw new Error(`${name} exited ${result.code}:\n${await readFile(task.logPath, "utf8")}`);
  } finally { await stopCommand(task); }
}
async function stopCommand(task) {
  if (!task) return;
  if (task.child.exitCode === null && task.child.signalCode === null) task.child.kill();
  await withTimeout(task.done, 10_000, "Child did not stop").catch(() => { task.child.kill("SIGKILL"); });
  task.log.end();
}
async function availablePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function waitUntilReady(origin, task) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (task.child.exitCode !== null) throw new Error(`vinext exited early:\n${await readFile(task.logPath, "utf8")}`);
    try { if ((await fetch(origin, { signal: AbortSignal.timeout(3_000) })).ok) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error(`vinext did not start:\n${await readFile(task.logPath, "utf8")}`);
}
async function ready(page) {
  await page.waitForFunction(() => {
    const output = document.querySelector('[data-testid="fixture-state"]');
    return output && output.textContent !== "opening";
  }, undefined, { timeout: 30_000 });
  assert.equal(await page.getByTestId("fixture-state").textContent(), "ready");
  await page.waitForFunction(() => Boolean(globalThis.syncFixture));
}
function withTimeout(promise, duration, message) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), duration); })]).finally(() => clearTimeout(timer));
}
async function checkClientBoundary(directory) {
  const files = await readdir(directory, { recursive: true, withFileTypes: true });
  let checked = 0;
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".js")) continue;
    checked++;
    const path = resolve(file.parentPath, file.name);
    const content = await readFile(path, "utf8");
    assertClientContent(content, path);
  }
  assert.ok(checked > 0, "The production build must contain browser JavaScript chunks.");
}
function assertClientContent(content, path) {
  for (const marker of ["SYNC_ENGINE_FIXTURE_D1_TOKEN", "getAuthority", "fixture_notes", "__sync_stream", "Missing trusted fixture context.", bridgeToken]) {
    assert.equal(content.includes(marker), false, `Server-only code or a bridge credential leaked into ${path}`);
  }
}
