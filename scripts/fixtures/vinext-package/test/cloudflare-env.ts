// Test-only server binding proxy. Generated routes and server composition are unchanged.
const bridgeUrl = process.env.SYNC_ENGINE_FIXTURE_D1_URL;
const bridgeToken = process.env.SYNC_ENGINE_FIXTURE_D1_TOKEN;
async function call(input) {
  const response = await fetch(bridgeUrl, { method: "POST", headers: { authorization: `Bearer ${bridgeToken}` }, body: JSON.stringify(input) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message);
  return result;
}
const statement = (sql, values = []) => ({ sql, values,
  bind(...bound) { return statement(sql, bound); },
  all() { return call({ mode: "all", sql, values }); },
});
export const env = { DB: {
  prepare: statement,
  batch: statements => call({ mode: "batch", statements: statements.map(({ sql, values }) => ({ sql, values })) }),
} };
