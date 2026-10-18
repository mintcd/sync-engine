// Imported exclusively by the fixture's server composition and migration check.
export const collections = { notes: {
  table: "fixture_notes",
  columns: { title: { type: "TEXT", value: row => row.title, indexed: true } },
} };

export function policy(_view, proposal, context) {
  if (context.session !== "local-only") throw new Error("Missing trusted fixture context.");
  const title = proposal.intent.title.trim();
  return title ? { status: "accepted", operation: { ...proposal.intent, title } }
    : { status: "rejected", reason: "A title is required." };
}
