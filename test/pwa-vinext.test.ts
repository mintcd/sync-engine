import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { build } from "vite";
import type { Plugin, ResolvedConfig } from "vite";
import type { VinextGeneratorConfig, VinextPwaConfig, VinextPwaManifest } from "@mintcd/sync-engine/integrations/vinext";
import ts from "typescript";
import { parseVinextGeneratorConfig, planVinextGeneration } from "@mintcd/sync-engine/integrations/vinext";
import { syncEnginePwa } from "@mintcd/sync-engine/integrations/vinext/pwa";

const root = process.cwd();
type AuthoredConfig = VinextGeneratorConfig & { pwa: VinextPwaConfig & { manifest: VinextPwaManifest } };
type HookConfig = Pick<ResolvedConfig, "root" | "base" | "command"> & { experimental?: Pick<ResolvedConfig["experimental"], "renderBuiltUrl"> };
interface PwaPluginHarness {
  configResolved(config: HookConfig): Promise<void>;
  transform(this: { environment: { name: string } }, code: string, id: string): { code: string } | undefined;
  load(id: string): string | undefined;
}
// These hook tests supply only the Vite context/config fields consumed by this plugin.
const pluginHarness = (options: Parameters<typeof syncEnginePwa>[0]) => syncEnginePwa(options) as PwaPluginHarness;
const probes = globalThis as typeof globalThis & { __pwaVersionProbe?: string };
interface BuildMetadata { buildId: string; cacheName: string; assets: string[] }
const authored = (overrides: Record<string, unknown> = {}): AuthoredConfig => ({
  version: 1, contractVersion: "pwa-notes/1", pwa: {
    appId: "notes", workerModule: "sync/worker.ts", offlineEntry: "offline/entry.ts",
    scope: "/", navigationPaths: ["/", "/notes"], publicAssets: ["/font.woff2"],
    manifest: { id: "/", name: "Offline notes", startUrl: "/", scope: "/", display: "standalone",
      icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }, { src: "/icon-512.png", sizes: "512x512", type: "image/png" }] },
    ...overrides,
  },
});

test("PWA generation is strict, deterministic, opt-in, and separates public registration from worker composition", () => {
  const input = authored();
  const parsed = parseVinextGeneratorConfig(input);
  assert.ok(parsed.pwa);
  assert.equal(parsed.pwa.workerPath, "/sync-worker.js");
  assert.equal(parsed.pwa.shellPath, "/sync-offline.html");
  assert.deepEqual(parsed.pwa.publicAssets, ["/font.woff2", "/icon-192.png", "/icon-512.png"]);
  assert.equal(input.pwa.workerPath, undefined);
  assert.equal(Object.isFrozen(parsed.pwa.manifest.icons), true);
  const plan = planVinextGeneration(input);
  assert.deepEqual(plan, planVinextGeneration(JSON.parse(JSON.stringify(input))));
  const worker = plan.files.find(file => file.path === "sync/worker.generated.ts")!.content;
  assert.match(worker, /createSyncWorkerHost/);
  assert.match(worker, /createPwaCache/);
  assert.match(worker, /syncWorkerOptions/);
  assert.match(worker, /event\.waitUntil\(cache\.install\(\)\)/);
  assert.doesNotMatch(worker, /skipWaiting|caches\.delete|adapters\/d1/);
  const registration = plan.files.find(file => file.path === "sync/register.generated.ts")!.content;
  assert.match(registration, /export function registerSyncServiceWorker/);
  assert.match(registration, /type: "module"/);
  assert.doesNotMatch(registration, /syncWorkerOptions|workerModule|adapters\/d1|createSyncWorkerHost/);
  assert.equal(plan.files.some(file => file.path.includes("vite.config")), false);
  assert.deepEqual(planVinextGeneration({ version: 1, contractVersion: "v1" }).files.map(file => file.path), ["app/api/sync/route.ts", "sync/client.generated.ts"]);
});

test("PWA configuration rejects executable/unknown fields, ambiguous URLs, scope escapes, private routes, and output collisions", () => {
  const cases = [
    { token: "secret" }, { scope: "https://example.test/" }, { scope: "/app" },
    { navigationPaths: ["/api/sync"] }, { navigationPaths: ["/notes?account=a"] },
    { workerPath: "/nested/worker.js" }, { workerPath: "/sync-worker.js?account=a" },
    { workerPath: "/%77orker.js" }, { workerPath: "//example.test/worker.js" },
    { publicAssets: ["/auth/session.json"] }, { publicAssets: ["/sync-worker.js"] },
    { workerModule: "sync/register.generated.ts" }, { offlineEntry: "../private.ts" },
    { offlineEntry: "sync/worker.ts" }, { manifest: { ...authored().pwa.manifest, secret: "no" } },
    { manifest: { ...authored().pwa.manifest, icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }] } },
    { manifest: { ...authored().pwa.manifest, startUrl: "/unlisted" } },
    { manifest: { ...authored().pwa.manifest, scope: "/notes/" } },
  ];
  for (const input of cases) assert.throws(() => parseVinextGeneratorConfig(authored(input)), { code: "invalid-input" }, JSON.stringify(input));
  let invoked = false;
  const pwa = Object.defineProperty(authored().pwa, "scope", { enumerable: true, get() { invoked = true; return "/"; } });
  assert.throws(() => parseVinextGeneratorConfig({ ...authored(), pwa }), { code: "invalid-input" });
  assert.equal(invoked, false);
  for (const key of ["navigationPaths", "publicAssets"]) {
    let read = false;
    const values = ["/"];
    Object.defineProperty(values, "0", { enumerable: true, get() { read = true; return "/"; } });
    assert.throws(() => parseVinextGeneratorConfig(authored({ [key]: values })), { code: "invalid-input" });
    assert.equal(read, false);
  }
});

test("generated registration preserves an existing application-owned worker and permits updates to its own worker", async () => {
  const descriptors = new Map(["window", "navigator", "document"].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  let calls = 0;
  let existing: { scope: string; active?: { scriptURL: string } | null; waiting?: { scriptURL: string } | null; installing?: { scriptURL: string } | null } | undefined;
  const serviceWorker = { async getRegistration() { return existing; }, async register() { calls++; return { active: true }; } };
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: { isSecureContext: true, location: { href: "https://app.test/" } } });
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { serviceWorker } });
    Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector() { return {}; } } });
    for (const workerSlot of ["active", "waiting", "installing"]) {
      existing = { scope: "https://app.test/", active: null, waiting: null, installing: null, [workerSlot]: { scriptURL: "https://app.test/application-worker.js" } };
      const module = await registrationModule(authored());
      assert.equal(calls, 0, "Import must not register a worker.");
      await assert.rejects(module.registerSyncServiceWorker, /application-owned service worker/);
      assert.equal(calls, 0);
    }
    existing = { scope: "https://app.test/", active: { scriptURL: "https://app.test/sync-worker.js" }, waiting: null, installing: null };
    const owned = await registrationModule(authored());
    await Promise.all([owned.registerSyncServiceWorker(), owned.registerSyncServiceWorker()]);
    assert.equal(calls, 1, "Concurrent callers coalesce an update to the package worker.");
    existing = { scope: "https://app.test/", active: { scriptURL: "https://app.test/application-worker.js" } };
    const scoped = authored({ scope: "/app/", navigationPaths: ["/app/"], manifest: { ...authored().pwa.manifest, scope: "/app/", startUrl: "/app/" } });
    await (await registrationModule(scoped)).registerSyncServiceWorker();
    assert.equal(calls, 2, "A broader registration is preserved while creating a distinct child scope.");
  } finally {
    for (const [name, descriptor] of descriptors) if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name);
  }
});

test("automatic injection targets Vinext browser entries and avoids server/development/manual execution", async () => {
  const plugin = pluginHarness({ config: authored() });
  await plugin.configResolved(fakeConfig());
  const transform = plugin.transform;
  const context = (name: string) => ({ environment: { name } });
  for (const id of ["\0virtual:vinext-app-browser-entry", "\0virtual:vinext-client-entry"]) {
    assert.match(transform.call(context("client"), "export {};", id)!.code, /virtual:sync-engine-pwa-register/);
    assert.equal(transform.call(context("ssr"), "export {};", id), undefined);
  }
  assert.equal(transform.call(context("client"), "export {};", "\0virtual:vinext-app-rsc-entry"), undefined);
  const manual = pluginHarness({ config: authored(), register: "manual" });
  await manual.configResolved(fakeConfig());
  assert.equal(manual.transform.call(context("client"), "", "\0virtual:vinext-app-browser-entry"), undefined);
  await plugin.configResolved({ ...fakeConfig(), command: "serve" });
  assert.equal(transform.call(context("client"), "", "\0virtual:vinext-client-entry"), undefined);
  assert.doesNotMatch(plugin.load("\0virtual:sync-engine-pwa-register")!, /navigator|registerSyncServiceWorker/);
  const vinextSource = await readFile(join(root, "node_modules/vinext/dist/index.js"), "utf8");
  for (const id of ["virtual:vinext-app-browser-entry", "virtual:vinext-client-entry"]) assert.ok(vinextSource.includes(id));
  assert.equal(JSON.parse(await readFile(join(root, "node_modules/vinext/package.json"), "utf8")).version, "1.2.1");
});

test("the plugin rejects cross-origin bases and worker scopes outside the client base", async () => {
  for (const base of ["https://cdn.test/", "//cdn.test/", "./", "/app/?v=1", "/%61pp/"]) {
    await assert.rejects(() => pluginHarness({ config: authored() }).configResolved({ ...fakeConfig(), base }));
  }
  await assert.rejects(() => pluginHarness({ config: authored() }).configResolved({ ...fakeConfig(), base: "/app/" }));
  await assert.rejects(() => pluginHarness({ config: authored() }).configResolved({ ...fakeConfig(), experimental: { renderBuiltUrl: () => "https://cdn.test/_next/static/probe.js" } }), /cross-origin assetPrefix/);
});

test("only executing the build plugin requires the supported Vite version", async () => {
  await mkdir(join(root, ".tmp"), { recursive: true });
  for (const version of ["7.0.0", "8.3.3", "9.0.0", "8.3.4"]) {
    const fixture = await mkdtemp(join(root, ".tmp/pwa-vite-version-"));
    await cp(join(root, "dist/integrations/vinext"), join(fixture, "dist/integrations/vinext"), { recursive: true });
    await cp(join(root, "dist/core"), join(fixture, "dist/core"), { recursive: true });
    await mkdir(join(fixture, "node_modules/vite"), { recursive: true });
    await writeFile(join(fixture, "package.json"), JSON.stringify({ type: "module", private: true }));
    await writeFile(join(fixture, "node_modules/vite/package.json"), JSON.stringify({ name: "vite", version, type: "module", exports: "./index.js" }));
    await writeFile(join(fixture, "node_modules/vite/index.js"), `globalThis.__pwaVersionProbe=${JSON.stringify(version)};export const version=${JSON.stringify(version)};`);
    delete probes.__pwaVersionProbe;
    const module = await import(pathToFileURL(join(fixture, "dist/integrations/vinext/pwa.js")).href);
    const plugin = module.syncEnginePwa({ config: authored() }) as PwaPluginHarness;
    assert.equal(probes.__pwaVersionProbe, undefined, "Importing and constructing the plugin must not load the optional Vite runtime.");
    if (version === "8.3.4") await plugin.configResolved(fakeConfig());
    else await assert.rejects(() => plugin.configResolved(fakeConfig()), /requires its tested Vite range >=8\.3\.4 <9/);
    assert.equal(probes.__pwaVersionProbe, version);
    delete probes.__pwaVersionProbe;
  }
});

test("production builds bundle worker and complete offline lazy/CSS/public graph into the actual client output and base", async () => {
  const fixture = await createFixture("/app/");
  await fixture.run();
  const metadata = JSON.parse(await readFile(join(fixture.outDir, ".sync-engine-pwa/notes/build.json"), "utf8")) as BuildMetadata;
  assert.match(metadata.buildId, /^[0-9a-f]{24}$/);
  assert.ok(metadata.assets.some(path => path.includes("lazy-") && path.endsWith(".js")));
  assert.ok(metadata.assets.some(path => path.endsWith(".css")));
  for (const path of metadata.assets) {
    assert.ok(path.startsWith("/app/"));
    assert.doesNotMatch(path, /server|\.ts$|\.map$|private/);
    await readFile(join(fixture.outDir, path.slice("/app/".length)));
  }
  const worker = await readFile(join(fixture.outDir, "sync-worker.js"), "utf8");
  assert.ok(worker.includes(metadata.cacheName));
  assert.doesNotMatch(worker, /__SYNC_ENGINE_PWA_BUILD_ID__|virtual:sync-engine|\bimport\s*\(/);
  assert.doesNotMatch(worker, /bridge-secret|D1Database|node:fs/);
  const shell = await readFile(join(fixture.outDir, "sync-offline.html"), "utf8");
  assert.match(shell, /<script type="module" src="\/app\/sync-engine-pwa\/notes\/offline-/);
  assert.match(shell, /<link rel="stylesheet"/);
  assert.match(shell, /href="\/app\/manifest.webmanifest"/);
  assert.match(shell, /Offline &lt;notes&gt;/);
  assert.ok(metadata.assets.some(path => path.includes("main-lazy-") && path.endsWith(".js")), "The online client graph must remain available to old open pages.");
  assert.ok(metadata.assets.some(path => path.includes("main-lazy-") && path.endsWith(".css")));
  for (const fileName of ["sync-worker.js", "sync-offline.html", "manifest.webmanifest", ".sync-engine-pwa/notes/build.json"]) {
    assert.ok(fixture.clientBuildFiles.has(fileName), `${fileName} must appear in the framework's writeBundle view, not just on disk.`);
  }
  for (const asset of metadata.assets) assert.ok(fixture.clientBuildFiles.has(asset.slice("/app/".length)), `${asset} must be registered with the client build.`);
  const manifest = JSON.parse(await readFile(join(fixture.outDir, "manifest.webmanifest"), "utf8"));
  assert.equal(manifest.start_url, "/app/");
  assert.equal(manifest.scope, "/app/");
  const original = metadata.buildId;
  await writeFile(join(fixture.path, "public/font.woff2"), "changed-public-font");
  await fixture.run();
  const changed = JSON.parse(await readFile(join(fixture.outDir, ".sync-engine-pwa/notes/build.json"), "utf8"));
  assert.notEqual(changed.buildId, original, "Unhashed public asset bytes must change the immutable cache identity.");
  await fixture.run();
  assert.equal(JSON.parse(await readFile(join(fixture.outDir, ".sync-engine-pwa/notes/build.json"), "utf8")).buildId, changed.buildId, "An unchanged rebuild must retain its immutable cache identity.");
});

test("PWA builds fail for application-owned worker conflicts and unsupported browser imports", async () => {
  const conflict = await createFixture();
  await writeFile(join(conflict.path, "public/sync-worker.js"), "// application-owned worker");
  await assert.rejects(conflict.run, /conflicts with an application-owned public file/);
  assert.equal(await readFile(join(conflict.path, "public/sync-worker.js"), "utf8"), "// application-owned worker");
  const serverImport = await createFixture();
  await writeFile(join(serverImport.path, "offline/entry.ts"), 'import {readFile} from "node:fs/promises";globalThis.fixture=readFile;');
  await assert.rejects(serverImport.run, /Server-only import/);
  const cssImport = await createFixture();
  await writeFile(join(cssImport.path, "offline/main.css"), '@import "https://fonts.test/private.css";body{color:blue}');
  await assert.rejects(cssImport.run, /undeclared or cross-origin asset/);
});

function fakeConfig(): HookConfig { return { root, base: "/", command: "build" }; }

async function createFixture(base = "/") {
  await mkdir(join(root, ".tmp"), { recursive: true });
  const path = await mkdtemp(join(root, ".tmp/pwa-build-"));
  const outDir = join(path, "output/browser");
  const source = authored({ scope: base, navigationPaths: [base, `${base}notes`], publicAssets: [`${base}font.woff2`],
    manifest: { ...authored().pwa.manifest, name: "Offline <notes>", id: base, startUrl: base, scope: base,
      icons: authored().pwa.manifest.icons.map(icon => ({ ...icon, src: `${base}${icon.src.slice(1)}` })) } });
  for (const directory of ["sync", "offline", "public"]) await mkdir(join(path, directory));
  for (const file of planVinextGeneration(source).files) {
    await mkdir(resolve(path, file.path, ".."), { recursive: true });
    await writeFile(join(path, file.path), file.content);
  }
  await writeFile(join(path, "sync/worker.ts"), 'export const syncWorkerOptions = {contractVersion:"pwa-notes/1",replicaKeys:["main"],openSession(){throw new Error("bootstrap required")}};');
  await writeFile(join(path, "offline/entry.ts"), 'import "./main.css";document.getElementById("root").textContent="Offline";globalThis.fixtureLazy=()=>import("./lazy.ts");');
  await writeFile(join(path, "offline/lazy.ts"), 'import "./lazy.css";export const lazy="Lazy offline screen";');
  await writeFile(join(path, "offline/main.css"), "body{color:rgb(25,25,25)}");
  await writeFile(join(path, "offline/lazy.css"), ".lazy{color:green}");
  await writeFile(join(path, "online-lazy.ts"), 'import "./online-lazy.css";export const onlineLazy="Previous online tab";');
  await writeFile(join(path, "online-lazy.css"), ".online-lazy{color:purple}");
  await writeFile(join(path, "public/font.woff2"), "explicit-public-font");
  for (const size of [192, 512]) await writeFile(join(path, `public/icon-${size}.png`), png(size));
  const fakeVinext: Plugin = {
    name: "test:vinext-client-entry",
    resolveId(id) { if (id === "virtual:vinext-app-browser-entry") return `\0${id}`; },
    load(id) { if (id === "\0virtual:vinext-app-browser-entry") return `document.body.dataset.online="true";globalThis.onlineLazy=()=>import(${JSON.stringify(join(path, "online-lazy.ts").replace(/\\/g, "/"))});`; },
  };
  let clientBuildFiles = new Set<string>();
  const frameworkAssets: Plugin = { name: "test:framework-production-client-assets", enforce: "post", writeBundle(_output, bundle) { clientBuildFiles = new Set(Object.keys(bundle)); } };
  const run = () => build({ root: path, base, configFile: false, logLevel: "silent", plugins: [fakeVinext, frameworkAssets, syncEnginePwa({ config: source })],
    build: { outDir, rolldownOptions: { input: "virtual:vinext-app-browser-entry", output: { chunkFileNames: "assets/main-lazy-[hash].js", assetFileNames: "assets/main-lazy-[hash][extname]" } } } });
  return { path, outDir, run, get clientBuildFiles() { return clientBuildFiles; } };
}

function png(size: number) {
  function crc(bytes: Uint8Array) { let c = 0xffffffff; for (const b of bytes) { c ^= b; for (let j = 0; j < 8; j++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0); } return (c ^ 0xffffffff) >>> 0; }
  function chunk(type: string, data: Buffer) { const name = Buffer.from(type), result = Buffer.alloc(data.length + 12); result.writeUInt32BE(data.length); name.copy(result, 4); data.copy(result, 8); result.writeUInt32BE(crc(Buffer.concat([name, data])), result.length - 4); return result; }
  const header = Buffer.alloc(13); header.writeUInt32BE(size); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.alloc((size * 4 + 1) * size))), chunk("IEND", Buffer.alloc(0))]);
}

async function registrationModule(config: VinextGeneratorConfig): Promise<{ registerSyncServiceWorker(): Promise<unknown> }> {
  const source = planVinextGeneration(config).files.find(file => file.path === "sync/register.generated.ts")!.content;
  const javascript = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}#${crypto.randomUUID()}`);
}
