import "./lazy.css";
export async function loadLazyScreen(fixture) {
  const page = await fixture.query();
  const output = document.createElement("output");
  output.className = "pwa-lazy";
  output.textContent = `Lazy screen: ${page.rows[0]?.title ?? "empty"}`;
  document.body.append(output);
  return { title: page.rows[0]?.title, color: getComputedStyle(output).color };
}
