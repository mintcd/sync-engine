import { parseVinextGeneratorConfig, planVinextGeneration } from "@mintcd/sync-engine/integrations/vinext";
import type { VinextGeneratorConfig, VinextGenerationPlan } from "@mintcd/sync-engine/integrations/vinext";
import { generateVinext, VinextGenerationError } from "@mintcd/sync-engine/integrations/vinext/node";
import type { VinextGenerationResult } from "@mintcd/sync-engine/integrations/vinext/node";

const config: VinextGeneratorConfig = { version: 1, contractVersion: "notes/1", appDirectory: "src/app" };
const parsed: VinextGeneratorConfig = parseVinextGeneratorConfig(config);
const plan: VinextGenerationPlan = planVinextGeneration(parsed);
const generatedPath: string | undefined = plan.files[0]?.path;
void generatedPath;

async function checkVinextConsumers(root: string): Promise<void> {
  const result: VinextGenerationResult = await generateVinext({ root, config, mode: "dry-run" });
  const safe: boolean = result.ok;
  void safe;
  // @ts-expect-error App Router roots are explicit supported layouts.
  planVinextGeneration({ version: 1, contractVersion: "notes/1", appDirectory: "pages" });
  // @ts-expect-error Write modes cannot silently force overwrites.
  await generateVinext({ root, config, mode: "force" });
  const error: Error = new VinextGenerationError("locked", "Generation is already running.");
  void error;
}
void checkVinextConsumers;
