import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import test, { type TestContext } from "node:test";
import { generateVinext, runVinextCli } from "@mintcd/sync-engine/integrations/vinext/node";
const { generateVinextWithHooks } = await import(pathToFileURL(path.resolve("dist/cli/filesystem.js")).href) as typeof import("../dist/cli/filesystem.js");
import { planVinextGeneration } from "@mintcd/sync-engine/integrations/vinext";

const execute = promisify(execFile);
const config = { version: 1 as const, contractVersion: "notes/v1", scaffoldServer: true };
const manifestPath = ".sync-engine/vinext.manifest.json";
const bin = path.resolve("dist/cli/bin.js");

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(tmpdir(), "sync-engine-vinext-"));
  t.after(async () => {
    const resolved = path.resolve(root);
    assert.equal(resolved, root);
    assert.ok(resolved.startsWith(path.join(tmpdir(), "sync-engine-vinext-")));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return root;
}

async function write(root: string, relative: string, content: string) {
  await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
  await fs.writeFile(path.join(root, relative), content);
}

async function tree(root: string, relative = ""): Promise<Record<string, string | null>> {
  const result: Record<string, string | null> = {};
  for (const entry of (await fs.readdir(path.join(root, relative), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      result[`${name}/`] = null;
      Object.assign(result, await tree(root, name));
    } else if (entry.isSymbolicLink()) result[name] = `link:${await fs.readlink(path.join(root, name))}`;
    else result[name] = await fs.readFile(path.join(root, name), "utf8");
  }
  return result;
}

function hasCode(expected: string) { return (error: unknown) => error instanceof Error && "code" in error && error.code === expected; }

test("vinext writer creates deterministic owned files and a scaffold, then checks cleanly", async (t) => {
  const root = await fixture(t);
  const result = await generateVinext({ root, config });
  assert.equal(result.ok, true);
  assert.equal(result.drift, true);
  assert.equal(result.files.length, 4);
  assert.ok(result.files.every((file) => file.status === "create"));
  const manifest: { generator: string; files: { path: string; sha256: string }[] } = JSON.parse(await fs.readFile(path.join(root, manifestPath), "utf8"));
  assert.deepEqual(Object.keys(manifest), ["version", "generator", "files"]);
  assert.equal(manifest.generator, "@mintcd/sync-engine/vinext");
  assert.deepEqual(manifest.files.map((file) => file.path), ["app/api/sync/route.ts", "sync/client.generated.ts"]);
  for (const file of manifest.files) {
    assert.equal(file.sha256, createHash("sha256").update(await fs.readFile(path.join(root, file.path))).digest("hex"));
  }
  assert.equal(manifest.files.some((file) => file.path === "sync/server.ts"), false);
  const checked = await generateVinext({ root, config, mode: "check" });
  assert.equal(checked.ok, true);
  assert.equal(checked.drift, false);
  assert.ok(checked.files.every((file) => file.status === "unchanged"));
  const second = await fixture(t);
  await generateVinext({ root: second, config });
  assert.deepEqual(await tree(second), await tree(root));
});

for (const mode of ["dry-run", "check"] as const) {
  test(`vinext ${mode} does not create directories, lock files, or outputs`, async (t) => {
    const root = await fixture(t);
    const before = await tree(root);
    const result = await generateVinext({ root, config, mode });
    assert.equal(result.ok, mode === "dry-run");
    assert.equal(result.drift, true);
    assert.deepEqual(await tree(root), before);
  });
}

test("vinext refuses to adopt an identical untracked file and leaves every output untouched", async (t) => {
  const root = await fixture(t);
  const route = planVinextGeneration(config).files.find((file) => file.path.endsWith("route.ts"));
  assert.ok(route);
  await write(root, route.path, route.content);
  const before = await tree(root);
  const result = await generateVinext({ root, config });
  assert.equal(result.ok, false);
  assert.equal(result.files.find((file) => file.path === route.path)?.status, "conflict");
  assert.deepEqual(await tree(root), before);
});

test("vinext refuses an edited generated file before recreating another missing file", async (t) => {
  const root = await fixture(t);
  await generateVinext({ root, config });
  await fs.appendFile(path.join(root, "app/api/sync/route.ts"), "// handwritten edit\n");
  await fs.unlink(path.join(root, "sync/client.generated.ts"));
  const before = await tree(root);
  const result = await generateVinext({ root, config: { ...config, contractVersion: "notes/v2" } });
  assert.equal(result.ok, false);
  assert.match(result.files.find((file) => file.path === "app/api/sync/route.ts")?.reason ?? "", /edited/);
  assert.deepEqual(await tree(root), before);
});

test("vinext preserves edited application scaffolds and only replaces owned generated files", async (t) => {
  const root = await fixture(t);
  await generateVinext({ root, config });
  await fs.writeFile(path.join(root, "sync/server.ts"), "export const handleSync = customHandler;\n");
  const result = await generateVinext({ root, config: { ...config, contractVersion: "notes/v2" } });
  assert.equal(result.ok, true);
  assert.equal(result.files.find((file) => file.path === "sync/server.ts")?.status, "unchanged");
  assert.equal(await fs.readFile(path.join(root, "sync/server.ts"), "utf8"), "export const handleSync = customHandler;\n");
  assert.match(await fs.readFile(path.join(root, "sync/client.generated.ts"), "utf8"), /notes\/v2/);
});

test("vinext requires server composition unless explicitly scaffolding", async (t) => {
  const root = await fixture(t);
  const noScaffold = { ...config, scaffoldServer: false };
  const result = await generateVinext({ root, config: noScaffold });
  assert.equal(result.ok, false);
  assert.match(result.files.find((file) => file.path === "sync/server.ts")?.reason ?? "", /missing/);
  assert.deepEqual(await tree(root), {});
  await write(root, "sync/server.ts", "export async function handleSync(request) { return new Response(); }\n");
  assert.equal((await generateVinext({ root, config: noScaffold })).ok, true);
});

test("vinext moves outputs by deleting only stale unedited owned files", async (t) => {
  const root = await fixture(t);
  await generateVinext({ root, config });
  const changed = { ...config, appDirectory: "src/app" as const, endpoint: "/api/notes/sync", clientModule: "src/sync/client.generated.ts" };
  const result = await generateVinext({ root, config: changed });
  assert.equal(result.ok, true);
  assert.equal(result.files.find((file) => file.path === "app/api/sync/route.ts")?.status, "delete");
  assert.equal(result.files.find((file) => file.path === "sync/client.generated.ts")?.status, "delete");
  await assert.rejects(fs.stat(path.join(root, "app/api/sync/route.ts")), hasCode("ENOENT"));
  assert.equal((await fs.stat(path.join(root, "src/app/api/notes/sync/route.ts"))).isFile(), true);
  assert.equal((await generateVinext({ root, config: changed, mode: "check" })).ok, true);
});

test("vinext refuses to delete an edited stale output", async (t) => {
  const root = await fixture(t);
  await generateVinext({ root, config });
  await fs.appendFile(path.join(root, "app/api/sync/route.ts"), "// keep me\n");
  const before = await tree(root);
  const result = await generateVinext({ root, config: { ...config, endpoint: "/api/new-sync" } });
  assert.equal(result.ok, false);
  assert.equal(result.files.find((file) => file.path === "app/api/sync/route.ts")?.status, "conflict");
  assert.deepEqual(await tree(root), before);
});

test("vinext recreates missing owned files", async (t) => {
  const root = await fixture(t);
  await generateVinext({ root, config });
  await fs.unlink(path.join(root, "sync/client.generated.ts"));
  const result = await generateVinext({ root, config });
  assert.equal(result.ok, true);
  assert.equal(result.files.find((file) => file.path === "sync/client.generated.ts")?.status, "create");
});

for (const unsafe of ["../outside.ts", "C:/outside.ts", ".sync-engine/vinext.lock", "sync/CON.ts", "sync/server.ts."]) {
  test(`vinext rejects unsafe manifest path ${unsafe}`, async (t) => {
    const root = await fixture(t);
    await write(root, manifestPath, JSON.stringify({ version: 1, generator: "@mintcd/sync-engine/vinext", files: [{ path: unsafe, sha256: "0".repeat(64) }] }));
    const before = await tree(root);
    await assert.rejects(generateVinext({ root, config }), (error) => ["unsafe-path", "invalid-manifest"].includes((error as NodeJS.ErrnoException)?.code ?? ""));
    assert.deepEqual(await tree(root), before);
  });
}

test("vinext rejects duplicate case-folded ownership paths", async (t) => {
  const root = await fixture(t);
  await write(root, manifestPath, JSON.stringify({ version: 1, generator: "@mintcd/sync-engine/vinext", files: [
    { path: "sync/client.ts", sha256: "0".repeat(64) }, { path: "SYNC/client.ts", sha256: "0".repeat(64) },
  ] }));
  await assert.rejects(generateVinext({ root, config }), hasCode("invalid-manifest"));
});

test("vinext refuses manifest ownership claims over handwritten content", async (t) => {
  const root = await fixture(t);
  const handwritten = "These are application notes.\n";
  await write(root, "notes.txt", handwritten);
  await write(root, manifestPath, JSON.stringify({ version: 1, generator: "@mintcd/sync-engine/vinext", files: [{ path: "notes.txt", sha256: createHash("sha256").update(handwritten).digest("hex") }] }));
  const before = await tree(root);
  assert.equal((await generateVinext({ root, config })).ok, false);
  assert.deepEqual(await tree(root), before);
});

test("vinext refuses case-only output migrations portably", async (t) => {
  const root = await fixture(t);
  await generateVinext({ root, config });
  const before = await tree(root);
  await assert.rejects(generateVinext({ root, config: { ...config, clientModule: "sync/Client.generated.ts" } }), hasCode("unsafe-path"));
  assert.deepEqual(await tree(root), before);
});

test("vinext rejects linked output ancestors and linked application roots", async (t) => {
  const root = await fixture(t);
  const outside = await fixture(t);
  await fs.symlink(outside, path.join(root, "app"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(generateVinext({ root, config }), hasCode("unsafe-path"));
  assert.deepEqual(await tree(outside), {});
  const linkRoot = path.join(await fixture(t), "linked-app");
  await fs.symlink(outside, linkRoot, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(generateVinext({ root: linkRoot, config }), hasCode("unsafe-path"));
});

for (const mode of ["write", "dry-run", "check"] as const) {
  test(`vinext ${mode} fails closed on an interrupted generation journal`, async (t) => {
    const root = await fixture(t);
    await write(root, ".sync-engine/vinext.journal.json", "{\"interrupted\":true}\n");
    const before = await tree(root);
    await assert.rejects(generateVinext({ root, config, mode }), hasCode("incomplete-generation"));
    assert.deepEqual(await tree(root), before);
  });
}

test("vinext serializes writers and refuses read-only checks while generation holds its lock", async (t) => {
  const root = await fixture(t);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const first = generateVinextWithHooks({ root, config }, { beforeMutation: async (index) => {
    if (index === 0) { entered(); await gate; }
  } });
  await ready;
  try {
    for (const mode of ["write", "dry-run", "check"] as const) {
      await assert.rejects(generateVinext({ root, config, mode }), (error) => ["locked", "incomplete-generation"].includes((error as NodeJS.ErrnoException)?.code ?? ""));
    }
  } finally { release(); }
  assert.equal((await first).ok, true);
  assert.equal((await generateVinext({ root, config, mode: "check" })).ok, true);
});

test("vinext rolls back every output when a new generation fails partway", async (t) => {
  const root = await fixture(t);
  const before = await tree(root);
  await assert.rejects(generateVinextWithHooks({ root, config }, { beforeMutation(index) {
    if (index === 1) throw new Error("injected write failure");
  } }), /injected write failure/);
  assert.deepEqual(await tree(root), before);
  assert.equal((await generateVinext({ root, config })).ok, true);
});

test("vinext restores previous output bytes and ownership after a failed migration", async (t) => {
  const root = await fixture(t);
  await generateVinext({ root, config });
  const before = await tree(root);
  await assert.rejects(generateVinextWithHooks({ root, config: { ...config, appDirectory: "src/app", contractVersion: "notes/v2" } }, { beforeMutation(index) {
    if (index === 2) throw new Error("migration failure");
  } }), /migration failure/);
  assert.deepEqual(await tree(root), before);
  assert.equal((await generateVinext({ root, config, mode: "check" })).ok, true);
});

test("vinext preserves recovery state if another writer prevents rollback", async (t) => {
  const root = await fixture(t);
  let appliedPath = "";
  await assert.rejects(generateVinextWithHooks({ root, config }, { async beforeMutation(index, relative) {
    if (index === 0) appliedPath = relative;
    if (index === 1) {
      await fs.writeFile(path.join(root, appliedPath), "external change during generation\n");
      throw new Error("injected concurrent edit");
    }
  } }), hasCode("incomplete-generation"));
  assert.equal(await fs.readFile(path.join(root, appliedPath), "utf8"), "external change during generation\n");
  const journal = JSON.parse(await fs.readFile(path.join(root, ".sync-engine/vinext.journal.json"), "utf8"));
  assert.equal(journal.version, 1);
  assert.ok(journal.changes.length > 0);
  assert.equal((await fs.stat(path.join(root, journal.transactionDirectory))).isDirectory(), true);
  await assert.rejects(generateVinext({ root, config, mode: "check" }), hasCode("incomplete-generation"));
});

test("vinext snapshots caller configuration before asynchronous filesystem reads", async (t) => {
  const root = await fixture(t);
  const mutable: { version: 1; contractVersion: string; scaffoldServer: boolean; serverModule?: string } = { ...config, scaffoldServer: false };
  await write(root, "sync/server.ts", "export const handleSync = appHandler;\n");
  const pending = generateVinext({ root, config: mutable });
  mutable.serverModule = "missing/server.ts";
  assert.equal((await pending).ok, true);
  assert.match(await fs.readFile(path.join(root, "app/api/sync/route.ts"), "utf8"), /sync\/server/);
});

async function cli(argv: string[], cwd: string) {
  let stdout = "";
  let stderr = "";
  const exitCode = await runVinextCli(argv, { cwd, stdout(value) { stdout += value; }, stderr(value) { stderr += value; } });
  return { exitCode, stdout, stderr };
}

test("vinext CLI roots output at the JSON configuration directory and supports app-dir overrides", async (t) => {
  const root = await fixture(t);
  await write(root, "config.json", JSON.stringify({ version: 1, contractVersion: "notes/v1" }));
  const cwd = await fixture(t);
  const arguments_ = ["generate", "vinext", "--config", path.join(root, "config.json"), "--app-dir", "src/app", "--scaffold-server", "--json"];
  const generated = await cli(arguments_, cwd);
  assert.equal(generated.exitCode, 0, generated.stderr);
  assert.equal(JSON.parse(generated.stdout).ok, true);
  assert.equal((await fs.stat(path.join(root, "src/app/api/sync/route.ts"))).isFile(), true);
  assert.deepEqual(await tree(cwd), {});
  const checked = await cli([...arguments_, "--check"], cwd);
  assert.equal(checked.exitCode, 0);
  assert.equal(JSON.parse(checked.stdout).drift, false);
});

test("vinext CLI explicit roots resolve from the invocation directory", async (t) => {
  const root = await fixture(t);
  await write(root, "config.json", JSON.stringify(config));
  await fs.mkdir(path.join(root, "application"));
  const result = await cli(["generate", "vinext", "--config", "config.json", "--root", "application", "--json"], root);
  assert.equal(result.exitCode, 0);
  assert.equal((await fs.stat(path.join(root, "application/app/api/sync/route.ts"))).isFile(), true);
  await assert.rejects(fs.stat(path.join(root, "app")), hasCode("ENOENT"));
});

test("vinext CLI dry-run is read-only, check exits nonzero on drift, and imports never execute", async (t) => {
  const root = await fixture(t);
  await write(root, "config.json", JSON.stringify(config));
  const before = await tree(root);
  const base = ["generate", "vinext", "--config", "config.json", "--json"];
  const dry = await cli([...base, "--dry-run"], root);
  assert.equal(dry.exitCode, 0);
  const checked = await cli([...base, "--check"], root);
  assert.equal(checked.exitCode, 1);
  assert.deepEqual(await tree(root), before);
  await write(root, "not-json.ts", "throw new Error('MUST NOT EXECUTE');");
  const invalid = await cli(["generate", "vinext", "--config", "not-json.ts", "--json"], root);
  assert.equal(invalid.exitCode, 2);
  assert.equal(JSON.parse(invalid.stdout).error.code, "invalid-arguments");
  assert.doesNotMatch(invalid.stdout, /MUST NOT EXECUTE/);
});

for (const flags of [["--dry-run", "--check"], ["--config", "one", "--config", "two"], ["--app-dir", "pages"], ["--force"], ["--config"]]) {
  test(`vinext CLI rejects unsupported arguments ${flags.join(" ")}`, async () => {
    const result = await cli(["generate", "vinext", ...flags, "--json"], process.cwd());
    assert.equal(result.exitCode, 2);
    assert.equal(JSON.parse(result.stdout).error.code, "invalid-arguments");
  });
}

test("vinext CLI executable prints help and importing it has no side effects", async () => {
  const helped = await execute(process.execPath, [bin, "--help"]);
  assert.match(helped.stdout, /generate vinext/);
  assert.equal(helped.stderr, "");
  const imported = await execute(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(bin).href)})`]);
  assert.equal(imported.stdout, "");
  assert.equal(imported.stderr, "");
});

test("vinext CLI recognizes a symlinked executable entry point", async (t) => {
  const root = await fixture(t);
  const linked = path.join(root, "sync-engine.mjs");
  try { await fs.symlink(bin, linked, "file"); }
  catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException)?.code ?? "")) {
      t.skip("This Windows account cannot create file symbolic links.");
      return;
    }
    throw error;
  }
  const result = await execute(process.execPath, [linked, "--help"]);
  assert.match(result.stdout, /generate vinext/);
  assert.equal(result.stderr, "");
});
