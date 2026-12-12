import type { SyncVinextConfig } from "@mintcd/sync-engine-vinext/config";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import test, { type TestContext } from "node:test";
import ts from "typescript";
import { generateSyncVinext, planSyncVinext, parseSyncVinextConfig } from "@mintcd/sync-engine-vinext/node";
import { applyVinextGenerationPlan } from "@mintcd/sync-engine/integrations/vinext/node";
const { parseJsonc } = await import(pathToFileURL(resolve("packages/vinext/dist/jsonc.js")).href) as typeof import("../packages/vinext/dist/jsonc.js");

const execute = promisify(execFile);
const config = {
  version: 1, appId: "notes", contractVersion: "notes/1",
  wrangler: { binding: "DB" },
  collections: { notes: {
    fields: { id: { type: "string" }, title: { type: "string" }, folderId: { type: "string" }, archived: { type: "boolean" }, score: { type: "number", optional: true } },
    primaryKey: ["id"], indexes: { byFolder: ["folderId"] },
  } },
} satisfies SyncVinextConfig;
async function app(t: TestContext, wrangler = '{ // Bindings remain server-only\n "d1_databases": [{"binding":"DB","database_id":"PRIVATE_DATABASE_ID","database_name":"notes","migrations_dir":"migrations",}],}') {
  await mkdir(resolve(".tmp"), { recursive: true });
  const root = await mkdtemp(resolve(".tmp", "vinext-package-"));
  await writeFile(join(root, "wrangler.jsonc"), wrangler);
  return root;
}

test("JSONC keeps comment-like strings and handles comments/trailing commas", () => {
  assert.deepEqual(parseJsonc('{/*a*/"url":"https://example.test/*x*/", "values":[1,2,],//line\n}'), { url: "https://example.test/*x*/", values: [1, 2] });
  assert.throws(() => parseJsonc('{/*unterminated'), /Unterminated/);
  assert.throws(() => parseJsonc('{ "x": undefined }'));
});

test("Vinext package generates one typed client entry, route and application-owned server/migration scaffolds", async t => {
  const root = await app(t);
  const first = await generateSyncVinext({ root, config });
  assert.equal(first.ok, true);
  assert.equal((await generateSyncVinext({ root, config, mode: "check" })).ok, true);
  const plan = await planSyncVinext({ root, config });
  assert.deepEqual(plan.files.map(file => [file.path, file.ownership]), [
    ["app/api/sync/route.ts", "generated"],
    ["migrations/0001_sync_notes.sql", "scaffold"],
    ["sync/generated.ts", "generated"],
    ["sync/server.ts", "scaffold"],
  ]);
  const route = await readFile(join(root, "app/api/sync/route.ts"), "utf8");
  assert.match(route, /cloudflare:workers/);
  assert.match(route, /database: \(\) => env.DB/);
  assert.match(route, /createPolicy\(model\)/);
  assert.match(route, /export async function GET/);
  const client = await readFile(join(root, "sync/generated.ts"), "utf8");
  assert.match(client, /useSyncEngine/);
  assert.throws(() => parseSyncVinextConfig({ ...config, deploymentVersion: "invalid value" }), /deploymentVersion/);
  const source = ts.createSourceFile("generated.ts", client, ts.ScriptTarget.Latest, true);
  const exports: string[] = [];
  const names = (name: ts.BindingName): string[] => ts.isIdentifier(name) ? [name.text] : name.elements.flatMap(item => ts.isBindingElement(item) ? names(item.name) : []);
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      assert.ok(statement.exportClause && ts.isNamedExports(statement.exportClause), "Generated exports must be explicit.");
      exports.push(...statement.exportClause.elements.map(element => element.name.text));
    } else if (ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      if (ts.isVariableStatement(statement)) exports.push(...statement.declarationList.declarations.flatMap(declaration => names(declaration.name)));
      else if ("name" in statement && statement.name && ts.isIdentifier(statement.name)) exports.push(statement.name.text);
      else assert.fail("Unexpected generated export.");
    }
  }
  assert.deepEqual(exports, ["useSyncEngine"]);
  assert.match(client, /as const/);
  const scaffold = await readFile(join(root, "sync/server.ts"), "utf8");
  assert.match(scaffold, /throw new SyncHttpError\(503/);
  assert.match(scaffold, /import type .*SyncModel/);
  assert.match(scaffold, /createPolicy\(model: SyncModel\)/);
  const migration = await readFile(join(root, "migrations/0001_sync_notes.sql"), "utf8");
  assert.match(migration, /__sync_stream/);
  assert.match(migration, /"archived" INTEGER/);
  for (const file of plan.files.filter(file => file.path === "sync/generated.ts")) {
    assert.doesNotMatch(file.content, /PRIVATE_DATABASE_ID|cloudflare:workers|adapters\/d1|server-model/);
  }
  await writeFile(join(root, "sync/server.ts"), "// My application authorization.\n");
  assert.equal((await generateSyncVinext({ root, config })).ok, true);
  assert.equal(await readFile(join(root, "sync/server.ts"), "utf8"), "// My application authorization.\n");
  const changed = structuredClone(config);
  changed.contractVersion = "notes/2";
  Object.assign(changed.collections.notes.fields, { extra: { type: "string" } });
  await assert.rejects(generateSyncVinext({ root, config: changed }), /explicit schema migration/);
  assert.equal(await readFile(join(root, "migrations/0001_sync_notes.sql"), "utf8"), migration);
});

test("regeneration removes owned legacy modules and preserves authored server hooks", async t => {
  const root = await app(t);
  const marker = "// Generated by @mintcd/sync-engine. Do not edit.\n";
  const paths = ["client", "model", "runtime", "endpoint", "d1", "server", "worker-options", "worker", "register"].map(name => `sync/${name}.generated.ts`);
  await applyVinextGenerationPlan({ root, plan: {
    version: 1, manifestPath: ".sync-engine/vinext.manifest.json",
    files: paths.map(path => ({ path, content: marker + "export {};\n", ownership: "generated" })),
  } });
  const authored = "// Existing application-owned authorization.\n";
  await writeFile(join(root, "sync/server.ts"), authored);
  const check = await generateSyncVinext({ root, config, mode: "check" });
  assert.equal(check.ok, false);
  for (const path of paths) assert.equal(check.files.find(file => file.path === path)?.status, "delete");
  assert.equal((await generateSyncVinext({ root, config })).ok, true);
  for (const path of paths) await assert.rejects(access(join(root, path)), { code: "ENOENT" });
  assert.equal(await readFile(join(root, "sync/server.ts"), "utf8"), authored);
  assert.equal((await generateSyncVinext({ root, config, mode: "check" })).ok, true);
});

test("PWA support keeps worker and registration implementation out of generated application sources", async t => {
  const root = await app(t);
  const plan = await planSyncVinext({ root, config: { ...config, pwa: {
    offlineEntry: "offline/entry.ts", scope: "/", navigationPaths: ["/", "/notes"],
    manifest: { id: "/", name: "Notes", shortName: "Notes", startUrl: "/notes", scope: "/", display: "standalone",
      icons: [192, 512].map(size => ({ src: `/icon-${size}.png`, sizes: `${size}x${size}`, type: "image/png" })),
    },
  } } });
  assert.deepEqual(plan.files.filter(file => file.ownership === "generated").map(file => file.path), ["app/api/sync/route.ts", "sync/generated.ts"]);
});

test("environment binding validation never falls back to top-level D1", async t => {
  const root = await app(t, JSON.stringify({ d1_databases: [{ binding: "DB" }], env: { staging: {} } }));
  await assert.rejects(planSyncVinext({ root, config: { ...config, wrangler: { binding: "DB", environment: "staging" } } }), /own d1_databases/);
  await assert.rejects(planSyncVinext({ root, config: { ...config, wrangler: { binding: "DB", environment: "missing" } } }), /does not exist/);
});

test("generation refuses edited outputs and unsafe configuration", async t => {
  const root = await app(t);
  await generateSyncVinext({ root, config });
  await writeFile(join(root, "sync/generated.ts"), "// Application edits.\n");
  assert.equal((await generateSyncVinext({ root, config })).ok, false);
  assert.throws(() => parseSyncVinextConfig({ ...config, wrangler: { binding: "DB", config: "../wrangler.jsonc" } }), /inside/);
  await assert.rejects(planSyncVinext({ root, config: { ...config, serverModule: "sync/generated.ts" } }), /application-owned/);
});

test("package client configuration and generated hook preserve collection and CRUD inference", async t => {
  const root = await app(t);
  await generateSyncVinext({ root, config });
  await writeFile(join(root, "consumer.ts"), `import { createSyncConfig } from '@mintcd/sync-engine-vinext';
import { createSyncConfig as createClientConfig } from '@mintcd/sync-engine-vinext/client';
import { useSyncEngine } from './sync/generated';
// @ts-expect-error The generated module exports only its application hook.
import { createSyncEngine, logoutSync, createSyncConfig as generatedConfig } from './sync/generated';
// @ts-expect-error Engine types are inferred from the hook, without generated type exports.
import type { Engine, Schema, SyncConfig } from './sync/generated';
const config = createSyncConfig({accountId:'alice',streamId:'alice/notes',initialize:true});
// @ts-expect-error Client configuration requires an authenticated account.
createSyncConfig({streamId:'alice/notes'});
// @ts-expect-error Client configuration uses boolean initialization.
createSyncConfig({accountId:'alice',streamId:'alice/notes',initialize:'yes'});
function useNotes() {
 const state = useSyncEngine(config);
 const idle = useSyncEngine(null);
 useSyncEngine(createClientConfig({accountId:'alice',streamId:'alice/notes'}));
 // @ts-expect-error Hook configuration must be created by the package helper.
 useSyncEngine({accountId:'alice',streamId:'alice/notes'});
 void state.logoutSync({deleteData:false});
 if (state.engine) {
  state.engine.from('notes').select('id','title').where('folderId','eq','inbox');
  // @ts-expect-error Hook engine preserves declared collection names.
  state.engine.from('missing');
  // @ts-expect-error Hook engine preserves declared field types.
  state.engine.from('notes').where('folderId','eq',42);
  // @ts-expect-error Hook engine preserves primary-key tuple types.
  state.engine.from('notes').delete([42]);
 }
 async function check() {
 if (!state.engine) return;
 const engine = state.engine;
 const page = await engine.from('notes').select('id','title').where('folderId','eq','inbox').limit(50).execute();
 const title: string | undefined = page.rows[0]?.title;
 // @ts-expect-error Only selected fields are exposed.
 page.rows[0]?.folderId;
 // @ts-expect-error Unknown table.
 engine.from('missing');
 // @ts-expect-error Unknown field.
 engine.from('notes').select('missing');
 // @ts-expect-error Incorrect predicate type.
 engine.from('notes').where('folderId','eq',42);
 await engine.from('notes').insert({id:'1',title:'One',folderId:'inbox',archived:false});
 await engine.from('notes').update(['1'],{title:'Renamed'});
 // @ts-expect-error Primary keys cannot be patched.
 engine.from('notes').update(['1'],{id:'2'});
 // @ts-expect-error Incorrect key type.
 engine.from('notes').delete([42]);
 await engine.sync(); await engine.status(); await engine.close();
 }
 void check;
 return {state,idle};
}
void useNotes;
`);
  await writeFile(join(root, "cloudflare.d.ts"), `declare module "cloudflare:workers" {
 export const env: { DB: import("@mintcd/sync-engine/adapters/d1").D1Binding };
}
`);
  await writeFile(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: {
    target: "ES2022", lib: ["ES2022", "DOM"], module: "ESNext", moduleResolution: "Bundler", strict: true,
    exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true, skipLibCheck: true, noEmit: true,
  }, files: ["consumer.ts", "sync/server.ts", "app/api/sync/route.ts", "cloudflare.d.ts"] }));
  const result = await execute(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "-p", join(root, "tsconfig.json")]);
  assert.equal(result.stderr, "");
});
