import type { SyncConfigEnvironment } from "../packages/vinext/dist/load-config.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
const { loadSyncConfigFile } = await import(pathToFileURL(resolve("packages/vinext/dist/load-config.js")).href) as typeof import("../packages/vinext/dist/load-config.js");

const execute = promisify(execFile);
const config = {
  version: 1, appId: "notes", contractVersion: "notes/1", wrangler: { binding: "DB" },
  collections: { notes: { fields: { id: { type: "string" }, title: { type: "string" } }, primaryKey: ["id"] } },
};
const loaderUrl = pathToFileURL(resolve("packages/vinext/dist/load-config.js")).href;
async function application() {
  await mkdir(resolve(".tmp"), { recursive: true });
  const root = await mkdtemp(resolve(".tmp", "vinext-ts-config-"));
  await writeFile(join(root, "package.json"), '{"type":"module"}\n');
  return root;
}
async function loadWithViteHook(root: string, hook: string, configPath?: string): Promise<{ value: unknown } | { error: string; cause?: string }> {
  const hookUrl = `data:text/javascript,${encodeURIComponent(hook)}`;
  const code = `import { loadSyncConfigFile } from ${JSON.stringify(loaderUrl)};
try {
 const result = await loadSyncConfigFile(${JSON.stringify(root)}, ${JSON.stringify(configPath)});
 console.log(JSON.stringify({ value: result.value }));
} catch (error) {
 console.log(JSON.stringify({ error: error.message, cause: error.cause?.message }));
}`;
  const result = await execute(process.execPath, ["--experimental-loader", hookUrl, "--input-type=module", "--eval", code], { cwd: root });
  return JSON.parse(result.stdout.trim());
}

test("JSONC configuration is auto-discovered with its committed watch path", async () => {
  const root = await application();
  const file = join(root, "sync-engine.config.jsonc");
  await writeFile(file, `// Application sync configuration\n${JSON.stringify(config).replace(/}$/, ",}")}`);
  const loaded = await loadSyncConfigFile(root);
  assert.deepEqual(loaded.value, config);
  assert.equal(loaded.path, file);
  assert.deepEqual(loaded.dependencies, [file]);
  assert.equal(Object.isFrozen(loaded.dependencies), true);
});

test("JSON configuration never imports Vite and never evaluates executable syntax", async () => {
  const root = await application();
  await writeFile(join(root, "sync-engine.config.json"), JSON.stringify(config));
  const result = await loadWithViteHook(root, `export async function resolve(specifier, context, next) {
    if (specifier === 'vite') throw new Error('Vite must stay unloaded for JSON');
    return next(specifier, context);
  }`);
  assert.ok("value" in result);
  assert.deepEqual(result.value, config);
  await writeFile(join(root, "sync-engine.config.json"), "export default (() => ({ version: 1 }))();");
  await assert.rejects(loadSyncConfigFile(root), SyntaxError);
});

test("TypeScript configuration bundles typed schema imports and refreshes their contents", async () => {
  const root = await application();
  const file = join(root, "sync-engine.config.ts");
  const schema = join(root, "schema.ts");
  const field = join(root, "field.ts");
  await writeFile(file, `import { defineSyncConfig } from '@mintcd/sync-engine-vinext/config';
import { collections } from './schema.ts';
export default defineSyncConfig({ version: 1, appId: 'notes', contractVersion: 'notes/1', wrangler: { binding: 'DB' }, collections });
`);
  await writeFile(schema, `import { titleType } from './field.ts';
export const collections = { notes: { fields: { id: { type: 'string' }, title: { type: titleType } }, primaryKey: ['id'] } } as const;
`);
  // Enums require transformation, even on Node versions with native type stripping.
  const fieldSource = (kind: "Text" | "Number") => `enum FieldType { Text = 'string', Number = 'number' }
export const titleType: FieldType = FieldType.${kind};
`;
  await writeFile(field, fieldSource("Text"));
  const first = await loadSyncConfigFile(root);
  assert.equal((first.value as typeof config).collections.notes.fields.title.type, "string");
  assert.equal(first.path, file);
  assert.deepEqual(new Set(first.dependencies), new Set([file, schema, field]));
  await writeFile(field, fieldSource("Number"));
  const second = await loadSyncConfigFile(root);
  assert.equal((second.value as typeof config).collections.notes.fields.title.type, "number");
  assert.deepEqual(new Set(second.dependencies), new Set(first.dependencies));
});

test("TypeScript functions receive production defaults and the actual Vite environment", async () => {
  const root = await application();
  await writeFile(join(root, "sync-engine.config.ts"), `const base = ${JSON.stringify(config)};
export default async ({ command, mode }: { command: string; mode: string }) => ({ ...base, contractVersion: command + '/' + mode });
`);
  assert.equal(((await loadSyncConfigFile(root)).value as typeof config).contractVersion, "build/production");
  assert.equal(((await loadSyncConfigFile(root, undefined, { command: "serve", mode: "staging" })).value as typeof config).contractVersion, "serve/staging");
});

test("multiple conventional configuration files require explicit selection", async () => {
  const root = await application();
  await writeFile(join(root, "sync-engine.config.ts"), "throw new Error('The unselected configuration must not run');");
  await writeFile(join(root, "sync-engine.config.json"), JSON.stringify(config));
  await assert.rejects(loadSyncConfigFile(root), /Multiple sync configuration files/);
  assert.deepEqual((await loadSyncConfigFile(root, "sync-engine.config.json")).value, config);
});

test("explicit nested configuration paths are supported", async () => {
  const root = await application();
  await mkdir(join(root, "configuration"));
  await writeFile(join(root, "configuration/sync.jsonc"), JSON.stringify(config));
  const loaded = await loadSyncConfigFile(root, "configuration/sync.jsonc");
  assert.equal(loaded.path, join(root, "configuration/sync.jsonc"));
  assert.deepEqual(loaded.value, config);
});

test("missing, escaping and unsupported configuration paths fail explicitly", async () => {
  const root = await application();
  await assert.rejects(loadSyncConfigFile(root), /Sync configuration not found/);
  for (const file of ["../config.ts", "/config.ts", "C:/config.ts", "nested/../../config.ts", "node_modules/config.ts", "config\\sync.ts"]) {
    await assert.rejects(loadSyncConfigFile(root, file), /inside the application/);
  }
  await assert.rejects(loadSyncConfigFile(root, "config.js"), /\.ts, \.json, or \.jsonc/);
  await assert.rejects(loadSyncConfigFile(root, "missing.json"), { code: "ENOENT" });
});

test("configuration size and file-kind checks run before TypeScript execution", async () => {
  const root = await application();
  for (const name of ["large.json", "large.ts"]) {
    await writeFile(join(root, name), " ".repeat(1024 * 1024 + 1));
    await assert.rejects(loadSyncConfigFile(root, name), /exceeds 1 MiB/);
  }
  await mkdir(join(root, "directory.json"));
  await assert.rejects(loadSyncConfigFile(root, "directory.json"), /regular file/);
});

test("TypeScript syntax and missing default exports preserve load failures", async () => {
  const root = await application();
  await writeFile(join(root, "sync-engine.config.ts"), "export default { version: ; }");
  await assert.rejects(loadSyncConfigFile(root));
  await writeFile(join(root, "sync-engine.config.ts"), "export const config = {};");
  await assert.rejects(loadSyncConfigFile(root), /config must export or return an object/);
});

test("TypeScript configuration reports its optional Vite requirement clearly", async () => {
  const root = await application();
  await writeFile(join(root, "sync-engine.config.ts"), `export default ${JSON.stringify(config)};`);
  const result = await loadWithViteHook(root, `export async function resolve(specifier, context, next) {
    if (specifier === 'vite') throw Object.assign(new Error('No installed Vite'), { code: 'ERR_MODULE_NOT_FOUND' });
    return next(specifier, context);
  }`);
  assert.ok("error" in result);
  assert.match(result.error, /TypeScript sync configuration requires Vite >=8\.3\.4 <9/);
  assert.equal(result.cause, "No installed Vite");
});

test("TypeScript configuration refuses unsupported Vite versions before loading", async () => {
  const root = await application();
  await writeFile(join(root, "sync-engine.config.ts"), `export default ${JSON.stringify(config)};`);
  const viteUrl = `data:text/javascript,${encodeURIComponent("export const version = '9.0.0'; export function loadConfigFromFile() { throw new Error('Unsupported loader must not execute'); }")}`;
  const result = await loadWithViteHook(root, `export async function resolve(specifier, context, next) {
    if (specifier === 'vite') return { url: ${JSON.stringify(viteUrl)}, shortCircuit: true };
    return next(specifier, context);
  }`);
  assert.ok("error" in result);
  assert.match(result.error, /requires Vite >=8\.3\.4 <9; found 9\.0\.0/);
});

test("configuration environment validation rejects malformed values", async () => {
  const root = await application();
  await writeFile(join(root, "sync-engine.config.json"), JSON.stringify(config));
  for (const environment of [{ command: "test", mode: "test" }, { command: "build", mode: "" }, null]) {
    await assert.rejects(loadSyncConfigFile(root, undefined, environment as SyncConfigEnvironment), /Configuration environment/);
  }
});
