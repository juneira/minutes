import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { PrepareManifest, ManifestChunk } from "./prepare.js";
import { atomicWriteJson } from "./paths.js";
import { cutClip } from "./audio/ffmpeg.js";
import { loadFakeSttResponse } from "./stt/fake.js";
import {
  modelArtifactFileName,
  modelRequestParams,
  buildSttRequestBody,
} from "./stt/models.js";
import {
  mergeNormalizedChunks,
  normalizeSttResponse,
  type NormalizedChunkResult,
  type NormalizedSegment,
  type NormalizedUsage,
  type NormalizedWord,
} from "./stt/normalize.js";
import {
  requestTranscription,
  SttRequestError,
  type FetchLike,
} from "./stt/openrouter-stt.js";

export const TRANSCRIBE_CACHE_DIR = "derived/transcribe-cache";
export const MIN_SPLIT_DURATION_S = 5;
export const MAX_SPLIT_DEPTH = 4;

export interface TranscribeCoreArgs {
  modelId: string;
  meetingDir: string;
  audioSha256: string;
  manifest: PrepareManifest;
  language: string;
  fake: boolean;
  fixturesDir?: string;
  apiKey?: string;
  maxRetries?: number;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  backoffBaseMs?: number;
  url?: string;
  minSplitDurationS?: number;
  maxSplitDepth?: number;
  now?: () => Date;
}

export interface ArtifactChunk {
  index: number;
  startS: number;
  endS: number;
  overlapS: number;
  text: string;
  segments: NormalizedSegment[];
  words: NormalizedWord[];
  speakerLabels: number[];
  usage: NormalizedUsage;
  generationId: string;
}

export interface TranscriptionArtifact {
  model: string;
  audioSha256: string;
  params: Record<string, unknown>;
  language: string;
  durationS: number;
  chunks: ArtifactChunk[];
  usage: NormalizedUsage;
}

interface ChunkCacheFile {
  key: string;
  modelId: string;
  index: number;
  startS: number;
  endS: number;
  result: NormalizedChunkResult;
  createdAt: string;
  split?: boolean;
}

export function readPrepareManifest(meetingDir: string): PrepareManifest {
  const path = join(meetingDir, "derived", "manifest.json");
  if (!existsSync(path)) {
    throw new Error(`Prepare manifest not found: ${path}. Run "minutes prepare" first.`);
  }
  let parsed: PrepareManifest;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as PrepareManifest;
  } catch (error) {
    throw new Error(
      `Could not parse prepare manifest ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.chunks)) {
    throw new Error(`Invalid prepare manifest: ${path}`);
  }
  return parsed;
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function ms(value: number): string {
  return String(Math.round(value * 1000)).padStart(7, "0");
}

function modelSlug(modelId: string): string {
  return modelArtifactFileName(modelId).replace(/\.json$/, "");
}

export function chunkCacheKey(
  args: Pick<TranscribeCoreArgs, "modelId" | "audioSha256" | "language" | "fake">,
  startS: number,
  endS: number,
): string {
  const params = modelRequestParams(args.modelId, { language: args.language });
  const payload = {
    audioSha256: args.audioSha256,
    modelId: args.modelId,
    startS,
    endS,
    params,
    fake: args.fake,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function chunkCachePath(
  meetingDir: string,
  modelId: string,
  index: number,
  startS: number,
  endS: number,
  key: string,
): string {
  const fileName = `chunk_${String(index).padStart(3, "0")}_${ms(startS)}_${ms(
    endS,
  )}_${key.slice(0, 12)}.json`;
  return join(meetingDir, TRANSCRIBE_CACHE_DIR, modelSlug(modelId), fileName);
}

function readCacheFile(
  path: string,
  key: string,
  modelId: string,
): NormalizedChunkResult | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as ChunkCacheFile;
    if (parsed.key !== key || parsed.modelId !== modelId) return undefined;
    if (!parsed.result || typeof parsed.result !== "object") return undefined;
    return parsed.result;
  } catch {
    return undefined;
  }
}

function writeCacheFile(
  path: string,
  data: ChunkCacheFile,
): void {
  atomicWriteJson(path, data);
}

function readChunkAudioBase64(
  args: TranscribeCoreArgs,
  chunk: ManifestChunk,
  startS: number,
  endS: number,
): string {
  const chunkAbsolute = join(args.meetingDir, chunk.path);
  if (
    Math.abs(startS - chunk.startS) < 1e-6 &&
    Math.abs(endS - chunk.endS) < 1e-6 &&
    existsSync(chunkAbsolute)
  ) {
    return readFileSync(chunkAbsolute).toString("base64");
  }
  const normalizedPath = join(args.meetingDir, args.manifest.normalized.path);
  const tempDir = join(args.meetingDir, TRANSCRIBE_CACHE_DIR, modelSlug(args.modelId));
  mkdirSync(tempDir, { recursive: true });
  const tempPath = join(
    tempDir,
    `.audio_${ms(startS)}_${ms(endS)}_${process.pid}.mp3`,
  );
  try {
    cutClip(normalizedPath, tempPath, startS, endS, {
      bitrate: "64k",
      durationS: args.manifest.normalized.probe.durationS,
    });
    return readFileSync(tempPath).toString("base64");
  } finally {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup of temporary split audio.
    }
  }
}

async function transcribeRangeWithCache(
  args: TranscribeCoreArgs,
  chunk: ManifestChunk,
  startS: number,
  endS: number,
  depth: number,
): Promise<NormalizedChunkResult> {
  const key = chunkCacheKey(args, startS, endS);
  const cachePath = chunkCachePath(
    args.meetingDir,
    args.modelId,
    chunk.index,
    startS,
    endS,
    key,
  );
  const cached = readCacheFile(cachePath, key, args.modelId);
  if (cached) return cached;

  let result: NormalizedChunkResult;
  try {
    if (args.fake) {
      const fakeResponse = loadFakeSttResponse({
        modelId: args.modelId,
        startS,
        endS,
        key,
        fixturesDir: args.fixturesDir,
      });
      result = normalizeSttResponse(fakeResponse.raw, {
        chunkStartS: startS,
        chunkEndS: endS,
        generationId: fakeResponse.generationId,
        modelId: args.modelId,
      });
    } else {
      if (!args.apiKey) {
        throw new Error("OPENROUTER_API_KEY is not set for STT request");
      }
      const audioBase64 = readChunkAudioBase64(args, chunk, startS, endS);
      const body = buildSttRequestBody(args.modelId, {
        audioBase64,
        audioFormat: "mp3",
        language: args.language,
      });
      const response = await requestTranscription({
        apiKey: args.apiKey,
        body,
        url: args.url,
        fetchImpl: args.fetchImpl,
        timeoutMs: args.timeoutMs,
        maxRetries: args.maxRetries,
        backoffBaseMs: args.backoffBaseMs,
        sleep: args.sleep,
      });
      result = normalizeSttResponse(response.raw, {
        chunkStartS: startS,
        chunkEndS: endS,
        generationId: response.generationId,
        modelId: args.modelId,
      });
    }
  } catch (error) {
    const durationS = endS - startS;
    const minSplitDurationS = args.minSplitDurationS ?? MIN_SPLIT_DURATION_S;
    const maxSplitDepth = args.maxSplitDepth ?? MAX_SPLIT_DEPTH;
    const canSplit =
      error instanceof SttRequestError &&
      error.splitEligible &&
      durationS > minSplitDurationS &&
      depth < maxSplitDepth;
    if (!canSplit) throw error;
    const mid = roundMs((startS + endS) / 2);
    if (!(mid > startS) || !(mid < endS)) throw error;
    const left = await transcribeRangeWithCache(args, chunk, startS, mid, depth + 1);
    const right = await transcribeRangeWithCache(args, chunk, mid, endS, depth + 1);
    result = mergeNormalizedChunks(left, right);
    const mergedEntry: ChunkCacheFile = {
      key,
      modelId: args.modelId,
      index: chunk.index,
      startS,
      endS,
      result,
      createdAt: (args.now ?? (() => new Date()))().toISOString(),
      split: true,
    };
    writeCacheFile(cachePath, mergedEntry);
    return result;
  }

  const entry: ChunkCacheFile = {
    key,
    modelId: args.modelId,
    index: chunk.index,
    startS,
    endS,
    result,
    createdAt: (args.now ?? (() => new Date()))().toISOString(),
  };
  writeCacheFile(cachePath, entry);
  return result;
}

export async function transcribeChunkWithCache(
  args: TranscribeCoreArgs,
  chunk: ManifestChunk,
): Promise<{ result: NormalizedChunkResult; cacheHit: boolean; cachePath: string }> {
  const key = chunkCacheKey(args, chunk.startS, chunk.endS);
  const cachePath = chunkCachePath(
    args.meetingDir,
    args.modelId,
    chunk.index,
    chunk.startS,
    chunk.endS,
    key,
  );
  const cached = readCacheFile(cachePath, key, args.modelId);
  if (cached) {
    return { result: cached, cacheHit: true, cachePath };
  }
  const result = await transcribeRangeWithCache(
    args,
    chunk,
    chunk.startS,
    chunk.endS,
    0,
  );
  return { result, cacheHit: false, cachePath };
}

export interface ConsolidatedModelArtifact {
  artifact: TranscriptionArtifact;
  artifactAbsolutePath: string;
  artifactRelativePath: string;
  usage: NormalizedUsage;
}

export async function consolidateModelArtifact(
  args: TranscribeCoreArgs,
): Promise<ConsolidatedModelArtifact> {
  const params = modelRequestParams(args.modelId, { language: args.language });
  const chunks: ArtifactChunk[] = [];
  const usage: NormalizedUsage = { seconds: 0, costUsd: 0 };
  let language = args.language;

  for (const chunk of args.manifest.chunks) {
    const { result } = await transcribeChunkWithCache(args, chunk);
    chunks.push({
      index: chunk.index,
      startS: chunk.startS,
      endS: chunk.endS,
      overlapS: chunk.overlapS,
      text: result.text,
      segments: result.segments,
      words: result.words,
      speakerLabels: result.speakerLabels,
      usage: result.usage,
      generationId: result.generationId,
    });
    usage.seconds += result.usage.seconds;
    usage.costUsd += result.usage.costUsd;
    if (result.language) language = result.language;
  }

  const artifact: TranscriptionArtifact = {
    model: args.modelId,
    audioSha256: args.audioSha256,
    params,
    language,
    durationS: args.manifest.normalized.probe.durationS,
    chunks,
    usage,
  };
  const fileName = modelArtifactFileName(args.modelId);
  const artifactRelativePath = `transcriptions/${fileName}`;
  const artifactAbsolutePath = join(args.meetingDir, artifactRelativePath);
  atomicWriteJson(artifactAbsolutePath, artifact);
  return { artifact, artifactAbsolutePath, artifactRelativePath, usage };
}
