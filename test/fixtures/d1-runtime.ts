import type { D1Binding, D1PreparedStatementPort, D1ResultPort } from "@mintcd/sync-engine/adapters/d1";
import type { MiniflareOptions } from "miniflare";
import { Miniflare } from "miniflare";
import type { TestContext } from "node:test";

export interface FixtureStatement extends D1PreparedStatementPort {
  readonly sql: string;
  readonly values: readonly unknown[];
  bind(...values: unknown[]): FixtureStatement;
}
export interface FixtureBinding extends D1Binding {
  prepare(sql: string): FixtureStatement;
  exec(sql: string): Promise<unknown>;
}

// Keep synchronous D1 calls inside workerd: host-side getD1Database().prepare()
// can block the Windows test process. This facade forwards actual SQL/batches
// to the native local D1 binding and leaves prepare/bind entirely synchronous.
export async function createD1Fixture(test: TestContext, options: Partial<MiniflareOptions> = {}) {
  const runtimeOptions = {
    modules: true as const,
    script: `export default { async fetch(request, env) {
      try {
        const input = await request.json();
        const values = items => items.map(value => value && typeof value === "object" && Array.isArray(value.__fixture_blob) ? Uint8Array.from(value.__fixture_blob).buffer : value);
        let result;
        if (input.mode === "exec") result = await env.DB.exec(input.sql);
        else if (input.mode === "batch") result = await env.DB.batch(input.statements.map(statement => env.DB.prepare(statement.sql).bind(...values(statement.values))));
        else result = await env.DB.prepare(input.sql).bind(...values(input.values)).all();
        return Response.json(result);
      } catch(error) { return Response.json({ message: error.message, cause: error.cause?.message }, { status: 500 }); }
    } };`,
    d1Databases: ["DB"],
    // Pinned to the newest compatibility date supported by this test runtime.
    compatibilityDate: "2026-08-06",
    cf: false,
    host: "127.0.0.1",
    ...options,
  };
  if ("scriptPath" in options && options.scriptPath) {
    // workerd needs one bundle because emitted tests retain public package imports.
    const { build } = await import("vite");
    const bundle = await build({ configFile: false, logLevel: "error", ssr: { target: "webworker", noExternal: ["@mintcd/sync-engine"] }, build: { ssr: options.scriptPath, write: false, minify: false, target: "es2022" } });
    if (Array.isArray(bundle) || !("output" in bundle)) throw new Error("Expected one Worker bundle");
    const chunk = bundle.output.find(output => output.type === "chunk" && output.isEntry);
    if (!chunk || chunk.type !== "chunk") throw new Error("Missing Worker entry bundle");
    runtimeOptions.script = chunk.code;
    delete runtimeOptions.scriptPath;
  }
  const mf = new Miniflare(runtimeOptions as MiniflareOptions);
  test.after(() => mf.dispose());
  async function call<Value>(input: unknown): Promise<Value> {
    const response = await mf.dispatchFetch("http://local-d1/sql", { method: "POST", body: JSON.stringify(input, (_key, value) => value instanceof ArrayBuffer ? { __fixture_blob: [...new Uint8Array(value)] } : value) });
    const result = await response.json() as Value & { message?: string; cause?: string };
    if (!response.ok) throw new Error(result.message ?? "D1 fixture request failed", { cause: result.cause });
    return result;
  }
  const statement = (sql: string, values: readonly unknown[] = []): FixtureStatement => ({
    sql, values,
    bind(...bound: unknown[]) { return statement(sql, bound); },
    all<Value>() { return call<D1ResultPort<Value>>({ mode: "all", sql, values }); },
  });
  const database: FixtureBinding = {
    prepare: statement,
    batch: <Value>(statements: D1PreparedStatementPort[]) => call<D1ResultPort<Value>[]>({ mode: "batch", statements: statements.map(statement => {
      if (!("sql" in statement) || !("values" in statement)) throw new Error("Expected a D1 fixture statement");
      return { sql: statement.sql, values: statement.values };
    }) }),
    exec: (sql: string) => call({ mode: "exec", sql }),
  };
  return { database, mf };
}

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

export function interceptBinding(database: FixtureBinding, overrides: Partial<D1Binding> = {}): D1Binding {
  return { prepare: (query: string) => database.prepare(query), batch: <Value>(statements: D1PreparedStatementPort[]) => database.batch<Value>(statements), ...overrides };
}
