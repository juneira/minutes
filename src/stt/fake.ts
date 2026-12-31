import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getSttModelConfig, modelArtifactFileName } from "./models.js";

export function defaultSttFixturesDir(): string {
  return fileURLToPath(new URL("../../test/fixtures/stt/", import.meta.url));
}

export interface FakeSttResponseInput {
  modelId: string;
  startS: number;
  endS: number;
  key: string;
  fixturesDir?: string;
}

export interface FakeSttResponse {
  raw: unknown;
  generationId: string;
}

export function loadFakeSttResponse(input: FakeSttResponseInput): FakeSttResponse {
  const dir = input.fixturesDir?.trim()
    ? resolve(input.fixturesDir)
    : defaultSttFixturesDir();
  const fileName = modelArtifactFileName(input.modelId);
  const path = join(dir, fileName);
  if (!existsSync(path)) {
    throw new Error(`Fake STT fixture not found for ${input.modelId}: ${path}`);
  }
  let fixture: unknown;
  try {
    fixture = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(
      `Could not parse fake STT fixture for ${input.modelId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const base =
    fixture && typeof fixture === "object" && !Array.isArray(fixture)
      ? (fixture as Record<string, unknown>)
      : {};
  const durationS = Math.max(0, input.endS - input.startS);
  const rate = getSttModelConfig(input.modelId).referenceCostPerSecond;
  return {
    raw: {
      ...base,
      usage: {
        type: "duration",
        seconds: durationS,
        cost: durationS * rate,
      },
    },
    generationId: `fake-${input.key.slice(0, 12)}`,
  };
}
