import type { SyncVinextConfig } from "@mintcd/sync-engine-vinext/config";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import test, { type TestContext } from "node:test";
import { generateSyncVinext, planSyncVinext, parseSyncVinextConfig } from "@mintcd/sync-engine-vinext/node";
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

test("Vinext package generates typed runtime, authenticated authority scaffold and immutable initial migration", async t => {
  const root = await app(t);
  const first = await generateSyncVinext({ root, config });
  assert.equal(first.ok, true);
  assert.equal((await generateSyncVinext({ root, config, mode: "check" })).ok, true);
  const plan = await planSyncVinext({ root, config });
  assert.ok(plan.files.some(file => file.path === "app/api/sync/route.ts"));
  assert.ok(plan.files.some(file => file.path === "sync/client.generated.ts"));
  assert.match(await readFile(join(root, "sync/model.generated.ts"), "utf8"), /as const/);
  const server = await readFile(join(root, "sync/server.generated.ts"), "utf8");
  assert.match(server, /cloudflare:workers/);
  assert.match(server, /database: \(\) => env.DB/);
  assert.match(await readFile(join(root, "sync/server.ts"), "utf8"), /throw new SyncHttpError\(503/);
  const migration = await readFile(join(root, "migrations/0001_sync_notes.sql"), "utf8");
  assert.match(migration, /__sync_stream/);
  assert.match(migration, /"archived" INTEGER/);
  for (const file of plan.files.filter(file => /(?:client|model|runtime|worker|register)\./.test(file.path))) {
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

test("environment binding validation never falls back to top-level D1", async t => {
  const root = await app(t, JSON.stringify({ d1_databases: [{ binding: "DB" }], env: { staging: {} } }));
  await assert.rejects(planSyncVinext({ root, config: { ...config, wrangler: { binding: "DB", environment: "staging" } } }), /own d1_databases/);
  await assert.rejects(planSyncVinext({ root, config: { ...config, wrangler: { binding: "DB", environment: "missing" } } }), /does not exist/);
});

test("generation refuses edited outputs and unsafe configuration", async t => {
  const root = await app(t);
  await generateSyncVinext({ root, config });
  await writeFile(join(root, "sync/client.generated.ts"), "// Application edits.\n");
  assert.equal((await generateSyncVinext({ root, config })).ok, false);
  assert.throws(() => parseSyncVinextConfig({ ...config, wrangler: { binding: "DB", config: "../wrangler.jsonc" } }), /inside/);
  await assert.rejects(planSyncVinext({ root, config: { ...config, serverModule: "sync/client.generated.ts" } }), /application-owned/);
});

test("generated client preserves table, field, predicate, key, CRUD and projection inference", async t => {
  const root = await app(t);
  await generateSyncVinext({ root, config });
  await writeFile(join(root, "consumer.ts"), `import { createSyncEngine } from './sync/client.generated';
async function check() {
 const engine = await createSyncEngine({accountId:'alice',streamId:'alice/notes',initialize:true});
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
`);
  await writeFile(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: {
    target: "ES2022", lib: ["ES2022", "DOM"], module: "ESNext", moduleResolution: "Bundler", strict: true,
    exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true, skipLibCheck: true, noEmit: true,
  }, files: ["consumer.ts"] }));
  const result = await execute(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "-p", join(root, "tsconfig.json")]);
  assert.equal(result.stderr, "");
});
