import test from "node:test";
import assert from "node:assert/strict";
import type { PwaAssetCache, PwaCacheOptions, PwaCache } from "@mintcd/sync-engine/pwa/cache";
import { createPwaCache } from "@mintcd/sync-engine/pwa/cache";

async function handledFetch(cache: PwaCache, request: Request): Promise<Response> { const work = cache.handleFetch(request); assert.ok(work, "the request must be claimed by the PWA cache"); return work; }

const origin = "https://app.test";
const shellUrl = "/offline.html";
const assetPaths = [shellUrl, "/assets/app.js", "/assets/lazy.mjs", "/assets/app.css", "/assets/font.woff2", "/icon.svg"];
const url = (path: string) => new URL(path, origin).href;
type FetchInput = Parameters<typeof fetch>[0];
const pathText = (path: FetchInput) => typeof path === "string" ? path : path instanceof URL ? path.href : path.url;
const mime = (path: FetchInput) => ({ html: "text/html", js: "application/javascript", mjs: "text/javascript", css: "text/css", woff2: "font/woff2", svg: "image/svg+xml" } as Record<string, string>)[new URL(pathText(path), origin).pathname.split(".").pop() ?? ""] ?? "application/octet-stream";
const assetResponse = (path: FetchInput, body = `public ${path}`, headers: Record<string, string> = {}) => new Response(body, { headers: { "Content-Type": mime(path), ...headers } });
const documentRequest = (path: string, headers: Record<string, string> = {}) => {
  const request = new Request(url(path), { headers: { Accept: "text/html,application/xhtml+xml", ...headers } });
  Object.defineProperty(request, "mode", { value: "navigate" });
  Object.defineProperty(request, "destination", { value: "document" });
  return request;
};

class MemoryCache implements PwaAssetCache {
  entries = new Map<string, Response>();
  failPut?: (request: string, response: Response) => boolean;
  async match(request: string) { return this.entries.get(String(request))?.clone(); }
  async put(request: string, response: Response) {
    if (this.failPut?.(String(request), response)) throw new Error("Cache write failed");
    // Native Cache.put consumes the complete body before its promise resolves.
    const body = await response.arrayBuffer();
    this.entries.set(String(request), new Response(body, { status: response.status, headers: response.headers }));
  }
  async keys() { return [...this.entries.keys()].map(value => new Request(value)); }
}

class MemoryCacheStorage {
  caches = new Map<string, MemoryCache>();
  deleted: string[] = [];
  async has(name: string) { return this.caches.has(name); }
  async open(name: string) {
    if (!this.caches.has(name)) this.caches.set(name, new MemoryCache());
    return this.caches.get(name)!;
  }
  async delete(name: string) { this.deleted.push(name); return this.caches.delete(name); }
}

function setup(overrides: Partial<Omit<PwaCacheOptions, "cacheStorage">> & { cacheStorage?: MemoryCacheStorage } = {}) {
  const cacheStorage = overrides.cacheStorage ?? new MemoryCacheStorage();
  const requests: { request: FetchInput; init: RequestInit | undefined }[] = [];
  let fetch: typeof globalThis.fetch = async (request, init) => { requests.push({ request, init }); return assetResponse(pathText(request)); };
  const cache = createPwaCache({
    origin, cacheName: "sync-engine:notes:build1", assets: assetPaths, shellUrl, navigationPaths: ["/", "/notes", "/notes/lazy"],
    cacheStorage, fetch: (...args) => fetch(...args), ...overrides,
  });
  return { cache, cacheStorage, requests, setFetch(value: typeof globalThis.fetch) { fetch = value; } };
}

test("PWA cache installs only declared public assets and reports complete readiness", async () => {
  const { cache, cacheStorage, requests } = setup();
  assert.equal(await cache.isReady(), false);
  assert.equal(cacheStorage.caches.size, 0, "readiness must not create an empty candidate cache");
  await cache.install();
  assert.equal(await cache.isReady(), true);
  assert.equal(requests.length, assetPaths.length);
  assert.deepEqual(new Set(requests.map(value => value.request)), new Set(assetPaths.map(url)));
  for (const { init } of requests) assert.deepEqual(init, { method: "GET", credentials: "omit", cache: "no-store", redirect: "error" });
  assert.equal(cacheStorage.caches.size, 1);
  assert.equal((await cacheStorage.open("sync-engine:notes:build1")).entries.size, assetPaths.length + 1);
});

test("PWA assets including lazy JS, CSS and fonts remain available without a network", async () => {
  const { cache, setFetch } = setup();
  await cache.install();
  setFetch(async () => { throw new Error("offline"); });
  for (const asset of assetPaths) {
    const response = await handledFetch(cache, new Request(url(asset)));
    assert.equal(response.status, 200);
    assert.equal(await response.text(), `public ${url(asset)}`);
  }
  assert.equal(cache.handleFetch(new Request(url("/assets/unlisted.js"))), undefined);
});

test("PWA navigation uses the neutral shell only after network failure, including an allowlisted deep link", async () => {
  const { cache, setFetch } = setup();
  await cache.install();
  const privateHtml = new Response("private SSR", { headers: { "Content-Type": "text/html", "Cache-Control": "private, no-store" } });
  setFetch(async () => privateHtml);
  assert.equal(await handledFetch(cache, documentRequest("/notes?view=board")), privateHtml);
  setFetch(async () => { throw new Error("offline"); });
  assert.equal(await (await handledFetch(cache, documentRequest("/notes?view=board"))).text(), `public ${url(shellUrl)}`);
  assert.equal(await (await handledFetch(cache, documentRequest("/notes/lazy"))).text(), `public ${url(shellUrl)}`);
  assert.equal(cache.handleFetch(documentRequest("/notes/not-allowlisted")), undefined);
  assert.equal(cache.handleFetch(new Request(url("/notes"), { headers: { Accept: "text/html" } })), undefined, "HTML fetch is not document navigation");
});

test("PWA navigation never masks HTTP authorization or application failures", async () => {
  const { cache, setFetch } = setup();
  await cache.install();
  for (const status of [401, 403, 404, 500, 503]) {
    setFetch(async () => new Response("server response", { status }));
    assert.equal((await handledFetch(cache, documentRequest("/notes"))).status, status);
  }
});

test("PWA routing leaves private, protocol and unsupported requests for other handlers", async () => {
  const { cache, requests } = setup();
  const excluded = [
    new Request(url("/assets/app.js"), { method: "POST", body: "edit" }),
    new Request("https://other.test/assets/app.js"),
    documentRequest("/api/sync"), documentRequest("/auth/callback"), documentRequest("/app/session"),
    documentRequest("/notes?_rsc=version"), documentRequest("/notes?__nextDataReq=1"), documentRequest("/notes?access_token=secret"),
    documentRequest("/notes", { RSC: "1" }), documentRequest("/notes", { "Next-Action": "action" }),
    documentRequest("/notes", { "Next-Router-State-Tree": "tree" }), documentRequest("/notes", { "X-Vinext-RSC-Render-Mode": "navigation" }),
    documentRequest("/notes", { Accept: "text/x-component" }), documentRequest("/notes", { Authorization: "Bearer private" }),
    new Request(url("/assets/app.js"), { headers: { Range: "bytes=0-10" } }),
    new Request(url("/.sync-engine-pwa/cache-metadata")),
  ];
  for (const request of excluded) assert.equal(cache.handleFetch(request), undefined, request.url);
  assert.equal(requests.length, 0);
});

test("PWA failed candidate installation preserves the previous build and unrelated caches", async () => {
  const cacheStorage = new MemoryCacheStorage();
  const previous = setup({ cacheStorage });
  await previous.cache.install();
  const unrelated = await cacheStorage.open("another-package");
  await unrelated.put(url("/other.txt"), new Response("keep"));
  const next = setup({ cacheStorage, cacheName: "sync-engine:notes:build2" });
  next.setFetch(async path => {
    if (String(path).endsWith("lazy.mjs")) throw new Error("asset unavailable");
    return assetResponse(path);
  });
  await assert.rejects(next.cache.install(), /asset unavailable/);
  assert.equal(await next.cache.isReady(), false);
  assert.equal(await previous.cache.isReady(), true);
  assert.equal(await (await unrelated.match(url("/other.txt")))!.text(), "keep");
  assert.deepEqual(cacheStorage.deleted, ["sync-engine:notes:build2"]);
  assert.deepEqual([...cacheStorage.caches.keys()], ["sync-engine:notes:build1", "another-package"]);
});

test("PWA successful updates retain old build assets for older tabs", async () => {
  const cacheStorage = new MemoryCacheStorage();
  const previous = setup({ cacheStorage });
  await previous.cache.install();
  const next = setup({ cacheStorage, cacheName: "sync-engine:notes:build2", assets: [...assetPaths, "/assets/new.js"] });
  await next.cache.install();
  assert.equal(await previous.cache.isReady(), true);
  assert.equal(await next.cache.isReady(), true);
  assert.deepEqual(cacheStorage.deleted, []);
});

test("PWA installation coalesces concurrent callers and reuses an immutable completed build", async () => {
  const { cache, requests } = setup();
  await Promise.all([cache.install(), cache.install(), cache.install()]);
  assert.equal(requests.length, assetPaths.length);
  await cache.install();
  assert.equal(requests.length, assetPaths.length);
  assert.equal(await cache.isReady(), true);
});

test("PWA cacheName collision never changes another manifest or application cache", async () => {
  const cacheStorage = new MemoryCacheStorage();
  const original = setup({ cacheStorage });
  await original.cache.install();
  const changed = setup({ cacheStorage, assets: [...assetPaths, "/assets/new.js"] });
  await assert.rejects(changed.cache.install(), /unique immutable build/);
  assert.equal(await original.cache.isReady(), true);
  assert.equal(await changed.cache.isReady(), false);
  assert.equal(changed.requests.length, 0);
  const unrelated = await cacheStorage.open("occupied");
  await unrelated.put(url("/other.txt"), new Response("unrelated"));
  await assert.rejects(setup({ cacheStorage, cacheName: "occupied" }).cache.install(), /unique immutable build/);
  assert.equal(await (await unrelated.match(url("/other.txt")))!.text(), "unrelated");
  assert.deepEqual(cacheStorage.deleted, []);
});

test("PWA readiness detects an evicted asset and does not damage a previously completed cache", async () => {
  const { cache, cacheStorage, requests } = setup();
  await cache.install();
  const stored = await cacheStorage.open("sync-engine:notes:build1");
  stored.entries.delete(url("/assets/lazy.mjs"));
  assert.equal(await cache.isReady(), false);
  await assert.rejects(cache.install(), /incomplete/);
  assert.equal(requests.length, assetPaths.length);
  assert.equal(stored.entries.has(url(shellUrl)), true);
  assert.deepEqual(cacheStorage.deleted, []);
});

test("PWA readiness never treats a partial candidate as installed and a retry recovers it", async () => {
  const { cache, cacheStorage } = setup();
  let entered!: () => void;
  const fetching = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const interrupted = setup({ cacheStorage });
  interrupted.setFetch(async path => { entered(); await held; return assetResponse(path); });
  const install = interrupted.cache.install();
  await fetching;
  assert.equal(await cache.isReady(), false);
  release();
  await install;
  assert.equal(await cache.isReady(), true);
  const stored = await cacheStorage.open("sync-engine:notes:build1");
  const metadataKey = [...stored.entries.keys()].find(value => !assetPaths.map(url).includes(value));
  assert.ok(metadataKey);
  const metadata = JSON.parse(await (await stored.match(metadataKey))!.text());
  metadata.state = "installing";
  await stored.put(metadataKey, new Response(JSON.stringify(metadata)));
  stored.entries.delete(url("/assets/lazy.mjs"));
  assert.equal(await cache.isReady(), false);
  await cache.install();
  assert.equal(await cache.isReady(), true);
});

test("PWA navigation without a completed shell propagates the original network failure", async () => {
  const { cache, setFetch } = setup();
  const error = new Error("offline before bootstrap");
  setFetch(async () => { throw error; });
  await assert.rejects(handledFetch(cache, documentRequest("/notes")), value => value === error);
});

test("PWA runtime asset misses fetch without changing the immutable precache", async () => {
  const { cache, cacheStorage, setFetch } = setup();
  await cache.install();
  const stored = await cacheStorage.open("sync-engine:notes:build1");
  stored.entries.delete(url("/assets/lazy.mjs"));
  setFetch(async () => assetResponse("/assets/lazy.mjs", "new network body"));
  assert.equal(await (await handledFetch(cache, new Request(url("/assets/lazy.mjs")))).text(), "new network body");
  assert.equal(stored.entries.has(url("/assets/lazy.mjs")), false);
  assert.equal(await cache.isReady(), false);
});

test("PWA cache write failures clean up the new candidate without reporting readiness", async () => {
  const { cache, cacheStorage } = setup();
  const open = cacheStorage.open.bind(cacheStorage);
  cacheStorage.open = async name => {
    const result = await open(name);
    result.failPut = key => key.endsWith("app.css");
    return result;
  };
  await assert.rejects(cache.install(), /Cache write failed/);
  assert.equal(await cache.isReady(), false);
  assert.equal(cacheStorage.caches.size, 0);
});

test("PWA cache completion waits for asset bodies and rejects a failing response stream", async () => {
  const { cache, cacheStorage, setFetch } = setup();
  setFetch(async path => {
    if (!String(path).endsWith("app.js")) return assetResponse(path);
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("partial script")); controller.error(new Error("body interrupted")); },
    }), { headers: { "Content-Type": "application/javascript" } });
  });
  await assert.rejects(cache.install(), /body interrupted/);
  assert.equal(await cache.isReady(), false);
  assert.equal(cacheStorage.caches.size, 0);
});

test("PWA cache captures immutable configuration rather than following later option mutations", async () => {
  const cacheStorage = new MemoryCacheStorage();
  const options = { origin, cacheName: "original-build", shellUrl, assets: [...assetPaths], navigationPaths: ["/notes"], cacheStorage, fetch: async (path: FetchInput) => assetResponse(path) };
  const cache = createPwaCache(options);
  options.cacheName = "another-application";
  options.assets.length = 0;
  options.navigationPaths[0] = "/private";
  await cache.install();
  assert.equal(await cache.isReady(), true);
  assert.deepEqual([...cacheStorage.caches.keys()], ["original-build"]);
});

test("PWA cache denial reports unavailable readiness but preserves online asset loading", async () => {
  const { cache, cacheStorage } = setup();
  cacheStorage.has = async () => { throw new Error("storage denied"); };
  assert.equal(await cache.isReady(), false);
  assert.equal((await handledFetch(cache, new Request(url("/assets/app.js")))).status, 200);
  await assert.rejects(cache.install(), /storage denied/);
});

for (const [name, makeResponse] of [
  ["missing asset", () => new Response("missing", { status: 404, headers: { "Content-Type": "application/javascript" } })],
  ["partial content", () => new Response("partial", { status: 206, headers: { "Content-Type": "application/javascript" } })],
  ["HTML served as JavaScript", () => new Response("<html>login</html>", { headers: { "Content-Type": "text/html" } })],
  ["wrong CSS MIME", () => new Response("body{}", { headers: { "Content-Type": "text/plain" } })],
  ["RSC response", () => new Response("flight", { headers: { "Content-Type": "text/x-component" } })],
  ["private asset", () => assetResponse("/assets/app.js", "private", { "Cache-Control": "private, max-age=10" })],
  ["no-store asset", () => assetResponse("/assets/app.js", "private", { "Cache-Control": "public, no-store" })],
  ["cookie-varying asset", () => assetResponse("/assets/app.js", "private", { Vary: "Accept-Encoding, Cookie" })],
  ["authorization-varying asset", () => assetResponse("/assets/app.js", "private", { Vary: "Authorization" })],
  ["Vary star", () => assetResponse("/assets/app.js", "private", { Vary: "*" })],
  ["session-setting asset", () => assetResponse("/assets/app.js", "private", { "Set-Cookie": "session=secret" })],
  ["redirected asset", () => { const response = assetResponse("/assets/app.js"); Object.defineProperty(response, "redirected", { value: true }); return response; }],
  ["changed response URL", () => { const response = assetResponse("/assets/app.js"); Object.defineProperty(response, "url", { value: "https://other.test/login" }); return response; }],
] satisfies [string, () => Response][]) {
  test(`PWA rejects ${name} during installation`, async () => {
    const { cache, cacheStorage, setFetch } = setup();
    setFetch(async path => String(path).endsWith("app.js") ? makeResponse() : assetResponse(path));
    await assert.rejects(cache.install(), /invalid status, redirect, cache policy or MIME/);
    assert.equal(await cache.isReady(), false);
    assert.equal(cacheStorage.caches.size, 0);
  });
}

test("PWA requires an HTML MIME type for the neutral shell", async () => {
  const { cache, setFetch } = setup();
  setFetch(async () => new Response("not HTML", { headers: { "Content-Type": "text/plain" } }));
  await assert.rejects(cache.install(), /MIME/);
});

for (const [name, overrides] of [
  ["missing shell", { assets: ["/assets/app.js"] }],
  ["cross-origin asset", { assets: [...assetPaths, "https://cdn.test/app.js"] }],
  ["cross-origin shell", { shellUrl: "https://other.test/offline.html" }],
  ["API asset", { assets: [...assetPaths, "/api/data.json"] }],
  ["encoded private asset", { assets: [...assetPaths, "/assets/%61uth/data.json"] }],
  ["RSC asset", { assets: [...assetPaths, "/route.rsc"] }],
  ["RSC query", { assets: [...assetPaths, "/assets/app.js?_rsc=1"] }],
  ["metadata spoof", { assets: [...assetPaths, "/.sync-engine-pwa/cache-metadata"] }],
  ["URL credentials", { assets: [...assetPaths, "https://user:secret@app.test/file.js"] }],
  ["fragment", { assets: [...assetPaths, "/assets/app.js#hidden"] }],
  ["scope without trailing slash", { scope: "/app" }],
  ["scope escape", { scope: "/app/" }],
  ["cross-origin scope", { scope: "https://other.test/" }],
  ["wildcard navigation", { navigationPaths: ["/notes/*"] }],
  ["private navigation", { navigationPaths: ["/auth/login"] }],
  ["navigation query", { navigationPaths: ["/notes?view=board"] }],
  ["invalid origin", { origin: "https://app.test/path" }],
  ["empty cache name", { cacheName: "" }],
] satisfies [string, Partial<PwaCacheOptions>][]) {
  test(`PWA rejects configuration with ${name}`, () => assert.throws(() => setup(overrides), TypeError));
}

test("PWA custom base and effective scope keep navigations within the declared app", async () => {
  const { cache, setFetch } = setup({ scope: "/app/", navigationPaths: ["/app/", "/app/notes"], shellUrl: "/app/offline.html", assets: ["/app/offline.html", "/app/assets/app.js"] });
  await cache.install();
  setFetch(async () => { throw new Error("offline"); });
  assert.equal((await handledFetch(cache, documentRequest("/app/notes"))).headers.get("content-type"), "text/html");
  assert.equal(cache.handleFetch(documentRequest("/notes")), undefined);
  assert.equal(cache.handleFetch(documentRequest("/application/notes")), undefined);
});
