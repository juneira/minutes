import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { MinutesConfig } from "../config.js";
import { cutClip, probeAudio } from "../audio/ffmpeg.js";
import { atomicWriteJson, sha256File } from "../paths.js";
import { buildSttRequestBody, getSttModelConfig, modelArtifactFileName } from "../stt/models.js";
import { normalizeSttResponse, type NormalizedSegment, type NormalizedWord } from "../stt/normalize.js";
import { requestTranscription, type FetchLike } from "../stt/openrouter-stt.js";

export const CLIPS_DIR = "derived/speakers/clips";
export const CLIPS_INDEX_PATH = "derived/speakers/clips/clips.json";

export interface ClipInfo {
  clipId: string;
  path: string;
  absolutePath: string;
  startS: number;
  endS: number;
  padS: number;
  sha256: string;
  sizeBytes: number;
}

interface ClipsIndexFile {
  version: 1;
  clips: Record<string, Omit<ClipInfo, "absolutePath">>;
}

function clipsIndexPath(meetingDir: string): string {
  return join(meetingDir, CLIPS_INDEX_PATH);
}

function loadClipsIndex(meetingDir: string): ClipsIndexFile {
  const path = clipsIndexPath(meetingDir);
  if (!existsSync(path)) return { version: 1, clips: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ClipsIndexFile>;
    if (parsed.version !== 1 || !parsed.clips || typeof parsed.clips !== "object") {
      return { version: 1, clips: {} };
    }
    return { version: 1, clips: parsed.clips };
  } catch {
    return { version: 1, clips: {} };
  }
}

function saveClipsIndex(meetingDir: string, index: ClipsIndexFile): void {
  atomicWriteJson(clipsIndexPath(meetingDir), index);
}

export function deterministicClipId(
  meetingId: string,
  startS: number,
  endS: number,
  padS: number,
): string {
  const hash = createHash("sha256")
    .update(`${meetingId}|${startS.toFixed(3)}|${endS.toFixed(3)}|${padS.toFixed(3)}`)
    .digest("hex")
    .slice(0, 12);
  return `clip_${hash}`;
}

export interface CutClipToolOptions {
  meetingId: string;
  meetingDir: string;
  durationS: number;
  normalizedAudioPath: string;
  startS: number;
  endS: number;
  padS?: number;
}

export function cutClipForMeeting(options: CutClipToolOptions): ClipInfo {
  const padS = Math.max(0, options.padS ?? 1.5);
  const startWithPad = Math.max(0, options.startS - padS);
  const endWithPad = Math.min(options.durationS, options.endS + padS);
  if (!(options.startS >= 0) || !(options.endS > options.startS) || options.endS > options.durationS + 0.002) {
    throw new Error(
      `Invalid clip range: start=${options.startS}, end=${options.endS}, duration=${options.durationS}`,
    );
  }
  if (endWithPad - startWithPad > 60) {
    throw new Error("Clip exceeds maximum duration of 60 seconds");
  }
  const clipId = deterministicClipId(options.meetingId, options.startS, options.endS, padS);
  const relativePath = `${CLIPS_DIR}/${clipId}.mp3`;
  const absolutePath = join(options.meetingDir, relativePath);
  const index = loadClipsIndex(options.meetingDir);
  if (existsSync(absolutePath)) {
    const existing = index.clips[clipId];
    const sha256 = existing?.sha256 ?? sha256FileSync(absolutePath);
    const sizeBytes = existing?.sizeBytes ?? statSync(absolutePath).size;
    return {
      clipId,
      path: relativePath,
      absolutePath,
      startS: options.startS,
      endS: options.endS,
      padS,
      sha256,
      sizeBytes,
    };
  }
  cutClip(options.normalizedAudioPath, absolutePath, options.startS, options.endS, {
    bitrate: "48k",
    padS,
    durationS: options.durationS,
  });
  const sha256 = sha256FileSync(absolutePath);
  const sizeBytes = statSync(absolutePath).size;
  const info: Omit<ClipInfo, "absolutePath"> = {
    clipId,
    path: relativePath,
    startS: options.startS,
    endS: options.endS,
    padS,
    sha256,
    sizeBytes,
  };
  index.clips[clipId] = info;
  saveClipsIndex(options.meetingDir, index);
  return { ...info, absolutePath };
}

function sha256FileSync(path: string): string {
  // Sync hash for small clip files.
  const data = readFileSync(path);
  return createHash("sha256").update(data).digest("hex");
}

export function getClipInfo(meetingId: string, meetingDir: string, clipId: string): ClipInfo | undefined {
  const index = loadClipsIndex(meetingDir);
  const stored = index.clips[clipId];
  if (!stored) return undefined;
  const absolutePath = join(meetingDir, stored.path);
  if (!existsSync(absolutePath)) return undefined;
  return { ...stored, absolutePath };
}

export interface TranscribeClipOptions {
  meetingId: string;
  meetingDir: string;
  clipId: string;
  config: MinutesConfig;
  model?: string;
  language?: string;
  keyterms?: string[];
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  backoffBaseMs?: number;
}

export interface TranscribeClipResult {
  clipId: string;
  model: string;
  text: string;
  segments: NormalizedSegment[];
  words: NormalizedWord[];
  usage: { seconds: number; costUsd: number };
  generationId: string;
  cached: boolean;
  cachePath: string;
}

export async function transcribeClipForMeeting(
  options: TranscribeClipOptions,
): Promise<TranscribeClipResult> {
  const clip = getClipInfo(options.meetingId, options.meetingDir, options.clipId);
  if (!clip) throw new Error(`Clip not found: ${options.clipId}`);
  const model = options.model ?? "elevenlabs/scribe-v2";
  getSttModelConfig(model);
  const language = options.language ?? options.config.language;
  const keyterms = options.keyterms ?? [];
  const params = { language, keyterms };
  const key = createHash("sha256")
    .update(JSON.stringify({ clipSha: clip.sha256, model, params }))
    .digest("hex");
  const modelSlug = modelArtifactFileName(model).replace(/\.json$/, "");
  const cachePath = join(options.meetingDir, CLIPS_DIR, `${clip.clipId}.${modelSlug}.json`);
  if (existsSync(cachePath)) {
    try {
      const cached = JSON.parse(readFileSync(cachePath, "utf8")) as {
        key?: string;
        result?: Omit<TranscribeClipResult, "cached" | "cachePath">;
      };
      if (cached.key === key && cached.result) {
        return { ...cached.result, cached: true, cachePath };
      }
    } catch {
      // Ignore corrupt cache and retry.
    }
  }
  if (!options.config.openrouterApiKey) {
    throw new Error("OPENROUTER_API_KEY is not set for clip transcription");
  }
  const audioBase64 = readFileSync(clip.absolutePath).toString("base64");
  const body = buildSttRequestBody(model, {
    audioBase64,
    audioFormat: "mp3",
    language,
    keyterms,
  });
  const response = await requestTranscription({
    apiKey: options.config.openrouterApiKey,
    body,
    fetchImpl: options.fetchImpl,
    sleep: options.sleep,
    timeoutMs: options.timeoutMs,
    backoffBaseMs: options.backoffBaseMs,
    maxRetries: options.config.maxRetries,
  });
  const durationS = Math.max(0, probeAudio(clip.absolutePath).durationS);
  const normalized = normalizeSttResponse(response.raw, {
    chunkStartS: 0,
    chunkEndS: durationS,
    generationId: response.generationId,
    modelId: model,
  });
  const result: Omit<TranscribeClipResult, "cached" | "cachePath"> = {
    clipId: clip.clipId,
    model,
    text: normalized.text,
    segments: normalized.segments,
    words: normalized.words,
    usage: normalized.usage,
    generationId: normalized.generationId,
  };
  atomicWriteJson(cachePath, { key, clipId: clip.clipId, clipSha: clip.sha256, model, params, result });
  return { ...result, cached: false, cachePath };
}
