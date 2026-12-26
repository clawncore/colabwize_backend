import type { CanonicalDocument, OutputFormat } from "../cdm";
import type { AdapterComplexity, GenCtx, GenResult, OutputAdapter } from "../types";
import { buildResult } from "../adapters/output/util";
import { buildPubrooterZip } from "./package";

/** Zip of manuscript, citations, images, and tables for a later Pubrooter import. */
export class PubrooterPackageAdapter implements OutputAdapter {
  format: OutputFormat = "pubrooter";
  supportedFormats: OutputFormat[] = ["pubrooter"];

  estimateComplexity(_doc: CanonicalDocument): AdapterComplexity {
    return "fast";
  }

  async generate(doc: CanonicalDocument, _ctx: GenCtx): Promise<GenResult> {
    const buffer = await buildPubrooterZip(doc);
    return buildResult("pubrooter", buffer);
  }
}
