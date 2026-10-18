import type { VinextGeneratorConfig } from "@mintcd/sync-engine/integrations/vinext";
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { generateVinext, runVinextCli } from "@mintcd/sync-engine/integrations/vinext/node";

const config = (overrides: Partial<VinextGeneratorConfig> = {}) => ({ version: 1 as const, contractVersion: "notes/v1", ...overrides });

async function fixture<Result>(run: (root: string) => Promise<Result>) {
  const base = path.resolve(".tmp/vinext-safety");
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, "app-"));
  try { return await run(root); }
  finally {
    assert.equal(path.dirname(root), base, "recursive fixture cleanup stays inside its known workspace directory");
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function snapshot(root: string, relative = ""): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(files, await snapshot(root, child));
    else files[child] = (await fs.readFile(path.join(root, child))).toString("hex");
  }
  return files;
}

test("Vinext refuses to turn an owned client file into server composition before stale-output deletion", async () => {
  await fixture(async root => {
    assert.equal((await generateVinext({ root, config: config({ scaffoldServer: true }) })).ok, true);
    const before = await snapshot(root);
    for (const serverModule of ["sync/client.generated.ts", "SYNC/CLIENT.GENERATED.ts"]) {
      for (const scaffoldServer of [false, true]) {
        const outcome = await generateVinext({ root, config: config({ serverModule, clientModule: "sync/public.generated.ts", scaffoldServer }) }).then(
          result => ({ result }), (error: unknown) => ({ error }),
        );
        if ("error" in outcome) {
          assert.equal(serverModule, "SYNC/CLIENT.GENERATED.ts");
          assert.ok(outcome.error instanceof Error && "code" in outcome.error);
          assert.equal(outcome.error.code, "unsafe-path");
        } else {
          assert.equal(outcome.result.ok, false);
          assert.ok(outcome.result.files.some(file => file.path === serverModule && file.status === "conflict"));
        }
        assert.deepEqual(await snapshot(root), before);
      }
    }
  });
});

test("Vinext refuses to turn an owned route into server composition after moving the endpoint", async () => {
  await fixture(async root => {
    assert.equal((await generateVinext({ root, config: config({ scaffoldServer: true }) })).ok, true);
    const before = await snapshot(root);
    const result = await generateVinext({ root, config: config({ endpoint: "/api/new-sync", serverModule: "app/api/sync/route.ts" }) });
    assert.equal(result.ok, false);
    assert.ok(result.files.some(file => file.path === "app/api/sync/route.ts" && file.status === "conflict"));
    assert.deepEqual(await snapshot(root), before);
  });
});

test("Vinext CLI reports invalid authored config as an argument error without creating output", async () => {
  await fixture(async root => {
    for (const invalid of [{ ...config(), token: "private" }, { ...config(), version: 2 }, config({ endpoint: "/api/[stream]" })]) {
      await fs.writeFile(path.join(root, "sync-engine.json"), JSON.stringify(invalid));
      const before = await snapshot(root);
      let stdout = "";
      let stderr = "";
      const exit = await runVinextCli(["generate", "vinext", "--config", "sync-engine.json", "--json"], {
        cwd: root,
        stdout: value => { stdout += value; },
        stderr: value => { stderr += value; },
      });
      assert.equal(exit, 2);
      assert.equal(JSON.parse(stdout).error.code, "invalid-arguments");
      assert.equal(stderr, "");
      assert.deepEqual(await snapshot(root), before);
    }
  });
});
