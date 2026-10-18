import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve, sep, extname } from "node:path";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("../", import.meta.url));
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    if (pathname === "/") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<!doctype html><title>IndexedDB contract checks</title>
        <script type="importmap">{"imports":{"@mintcd/sync-engine/records":"/dist/records/index.js"}}</script>`);
      return;
    }
    const path = resolve(root, `.${pathname}`);
    if (!path.startsWith(root.endsWith(sep) ? root : root + sep)) {
      response.writeHead(403).end();
      return;
    }
    const content = await readFile(path);
    response.writeHead(200, { "content-type": [".js", ".mjs"].includes(extname(path)) ? "text/javascript" : "text/plain" });
    response.end(content);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
  const installed = process.platform === "win32" ? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" : undefined;
  const executablePath = process.env.SYNC_ENGINE_BROWSER_PATH
    ?? (existsSync(chromium.executablePath()) ? chromium.executablePath() : installed && existsSync(installed) ? installed : undefined);
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const context = await browser.newContext();
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const result = await page.evaluate(async () => {
    const { run } = await import("/scripts/fixtures/indexeddb-browser.mjs");
    return run();
  });
  const otherPage = await context.newPage();
  await otherPage.goto(`http://127.0.0.1:${server.address().port}`);
  const sharedName = `sync-engine-tabs-${Date.now()}`;
  try {
    await page.evaluate(async name => {
      const { watchTab } = await import("/scripts/fixtures/indexeddb-browser.mjs");
      await watchTab(name);
    }, sharedName);
    await otherPage.evaluate(async name => {
      const { enqueueInTab } = await import("/scripts/fixtures/indexeddb-browser.mjs");
      await enqueueInTab(name);
    }, sharedName);
    await page.evaluate(async () => {
      const { verifyWatchedTab } = await import("/scripts/fixtures/indexeddb-browser.mjs");
      await verifyWatchedTab();
    });
    result.push("separate browser tabs observe another tab's committed outbox through invalidation");
  } finally {
    await otherPage.close();
  }
  if (pageErrors.length) throw new Error(pageErrors.join("\n"));
  console.log(`Passed ${result.length} native IndexedDB checks in ${await browser.version()}:`);
  for (const name of result) console.log(`  ${name}`);
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
