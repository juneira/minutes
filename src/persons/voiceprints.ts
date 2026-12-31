import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson } from "../paths.js";
import {
  cosineSimilarity,
  l2Normalize,
  roundNumber,
  weightedCentroid,
} from "../voice/math.js";

export type VoiceSampleSource = "intro" | "cluster_enrollment" | "manual";

export interface VoiceSample {
  id: string;
  vector: number[];
  meetingId: string;
  turnId: string;
  startS: number;
  endS: number;
  durationS: number;
  quality: number;
  source: VoiceSampleSource;
}

export interface VoiceprintsFile {
  model: string;
  dim: number;
  updatedAt: string;
  samples: VoiceSample[];
  centroid?: number[];
}

export interface EmbeddingRecordForSample {
  turnId: string;
  startS: number;
  endS: number;
  vector: number[];
  quality: number;
  model: string;
  dim: number;
}

export const VOICEPRINTS_FILENAME = "voiceprints.json";
export const DEFAULT_DEDUPE_COSINE = 0.98;

function roundTime(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export function voiceprintsPath(personDir: string): string {
  return join(personDir, VOICEPRINTS_FILENAME);
}

export function computeVoiceprintsCentroid(samples: readonly VoiceSample[], dim: number): number[] {
  if (samples.length === 0) return new Array<number>(dim).fill(0);
  return weightedCentroid(
    samples.map((sample) => ({
      vector: sample.vector,
      weight: Math.max(0.01, sample.durationS) * Math.max(0.01, sample.quality),
    })),
    dim,
  );
}

export function voiceSampleId(
  meetingId: string,
  turnId: string,
  startS: number,
  endS: number,
): string {
  const hash = createHash("sha256")
    .update(`${meetingId}|${turnId}|${startS.toFixed(3)}|${endS.toFixed(3)}`)
    .digest("hex")
    .slice(0, 12);
  return `vp_${hash}`;
}

export function readVoiceprintsFile(path: string): VoiceprintsFile | undefined {
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (typeof record.model !== "string") return undefined;
  const dim = Number(record.dim);
  if (!Number.isInteger(dim) || dim <= 0) return undefined;
  const samples: VoiceSample[] = [];
  for (const item of Array.isArray(record.samples) ? record.samples : []) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const sample = item as Record<string, unknown>;
    const vector = Array.isArray(sample.vector)
      ? sample.vector.map((value) => Number(value))
      : [];
    if (vector.length !== dim || vector.some((value) => !Number.isFinite(value))) continue;
    if (
      typeof sample.id !== "string" ||
      typeof sample.meetingId !== "string" ||
      typeof sample.turnId !== "string"
    ) {
      continue;
    }
    const startS = Number(sample.startS);
    const endS = Number(sample.endS);
    if (!Number.isFinite(startS) || !Number.isFinite(endS)) continue;
    const source =
      sample.source === "intro" || sample.source === "manual"
        ? sample.source
        : "cluster_enrollment";
    samples.push({
      id: sample.id,
      vector,
      meetingId: sample.meetingId,
      turnId: sample.turnId,
      startS,
      endS,
      durationS: Number.isFinite(Number(sample.durationS))
        ? Number(sample.durationS)
        : Math.max(0, endS - startS),
      quality: Number.isFinite(Number(sample.quality)) ? Number(sample.quality) : 0.5,
      source,
    });
  }
  const storedCentroid = Array.isArray(record.centroid)
    ? record.centroid.map((value) => Number(value))
    : undefined;
  const centroid =
    storedCentroid &&
    storedCentroid.length === dim &&
    storedCentroid.every((value) => Number.isFinite(value))
      ? l2Normalize(storedCentroid)
      : computeVoiceprintsCentroid(samples, dim);
  const updatedAt =
    typeof record.updatedAt === "string" ? record.updatedAt : new Date(0).toISOString();
  return {
    model: record.model,
    dim,
    updatedAt,
    samples,
    centroid,
  };
}

export function writeVoiceprintsFile(personDir: string, file: VoiceprintsFile): void {
  mkdirSync(personDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(personDir, 0o700);
  } catch {
    // Best-effort directory permission tightening.
  }
  const centroid = computeVoiceprintsCentroid(file.samples, file.dim);
  atomicWriteJson(
    voiceprintsPath(personDir),
    {
      model: file.model,
      dim: file.dim,
      updatedAt: file.updatedAt,
      samples: file.samples,
      centroid,
    },
    0o600,
  );
  try {
    chmodSync(voiceprintsPath(personDir), 0o600);
  } catch {
    // Best-effort permission enforcement.
  }
}

export function voiceprintsCompatible(
  file: VoiceprintsFile,
  model: string,
  dim: number,
): boolean {
  return file.model === model && file.dim === dim;
}

export function buildVoiceSamples(
  meetingId: string,
  records: readonly EmbeddingRecordForSample[],
  source: VoiceSampleSource,
): VoiceSample[] {
  const samples: VoiceSample[] = [];
  for (const record of records) {
    if (record.vector.length !== record.dim) continue;
    const vector = l2Normalize(record.vector).map((value) => roundNumber(value, 6));
    const startS = roundTime(record.startS);
    const endS = roundTime(record.endS);
    samples.push({
      id: voiceSampleId(meetingId, record.turnId, startS, endS),
      vector,
      meetingId,
      turnId: record.turnId,
      startS,
      endS,
      durationS: roundTime(Math.max(0, endS - startS)),
      quality: roundNumber(record.quality, 3),
      source,
    });
  }
  return samples;
}

function samplePriority(sample: VoiceSample): number {
  const sourceBoost = sample.source === "intro" ? 1.5 : 1;
  return sourceBoost * Math.max(0.01, sample.durationS) * Math.max(0.01, sample.quality);
}

export interface EnrollSamplesResult {
  file: VoiceprintsFile;
  samplesAdded: number;
}

export function addVoiceSamples(
  existing: VoiceprintsFile | undefined,
  input: {
    model: string;
    dim: number;
    samples: VoiceSample[];
    maxSamples: number;
    now?: Date;
  },
): EnrollSamplesResult {
  if (existing && !voiceprintsCompatible(existing, input.model, input.dim)) {
    throw new Error(
      `Incompatible voiceprints: existing model/dim is ${existing.model}/${existing.dim}, ` +
        `new is ${input.model}/${input.dim}`,
    );
  }
  const currentSamples = existing ? [...existing.samples] : [];
  const accepted = [...currentSamples];
  const existingIds = new Set(accepted.map((sample) => sample.id));
  const candidates = input.samples
    .filter((sample) => sample.vector.length === input.dim)
    .map((sample) => ({
      ...sample,
      vector: l2Normalize(sample.vector).map((value) => roundNumber(value, 6)),
    }))
    .sort(
      (a, b) =>
        samplePriority(b) - samplePriority(a) ||
        a.id.localeCompare(b.id),
    );

  let samplesAdded = 0;
  for (const candidate of candidates) {
    if (accepted.length >= input.maxSamples) break;
    if (existingIds.has(candidate.id)) continue;
    const duplicate = accepted.some(
      (sample) =>
        cosineSimilarity(sample.vector, candidate.vector) > DEFAULT_DEDUPE_COSINE,
    );
    if (duplicate) continue;
    accepted.push(candidate);
    existingIds.add(candidate.id);
    samplesAdded += 1;
  }

  if (samplesAdded === 0 && existing) {
    return { file: existing, samplesAdded: 0 };
  }
  const updatedAt = (input.now ?? new Date()).toISOString();
  const file: VoiceprintsFile = {
    model: input.model,
    dim: input.dim,
    updatedAt,
    samples: accepted,
    centroid: computeVoiceprintsCentroid(accepted, input.dim),
  };
  return { file, samplesAdded };
}
