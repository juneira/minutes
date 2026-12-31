import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { MinutesConfig } from "./config.js";
import { UserError } from "./errors.js";
import {
  MeetingDocToken,
  type MeetingDoc,
} from "./durable/meeting-doc.js";
import { openMinutesHarness } from "./durable/storage.js";
import { listMeetingRecords } from "./ingest.js";
import {
  estimateBase64Bytes,
  planChunks,
  type PlannedChunk,
} from "./audio/chunk-plan.js";
import {
  cutClip,
  detectSilences,
  normalizeAudio,
  probeAudio,
  type AudioProbe,
  type SilenceInterval,
} from "./audio/ffmpeg.js";
import { atomicWriteJson, sha256File } from "./paths.js";

export const NORMALIZED_AUDIO_PATH = "derived/audio.mp3";
export const MANIFEST_PATH = "derived/manifest.json";
export const CHUNKS_DIR = "derived/chunks";
export const MAX_CHUNK_BASE64_BYTES = 5 * 1024 * 1024;
export const NORMALIZED_BITRATE_BPS = 64000;

export interface ManifestChunk {
  index: number;
  startS: number;
  endS: number;
  durationS: number;
  overlapS: number;
  path: string;
  sha256: string;
  sizeBytes: number;
  estimatedBase64Bytes: number;
  cutoff: PlannedChunk["cutoff"];
  probedDurationS: number;
}

export interface PrepareManifest {
  version: 1;
  meetingId: string;
  audioSha256: string;
  createdAt: string;
  source: {
    path: string;
    format: string;
    sizeBytes: number;
    probe: AudioProbe;
  };
  normalized: {
    path: string;
    sha256: string;
    sizeBytes: number;
    probe: AudioProbe;
    format: "mp3";
    codec: "mp3";
    sampleRate: number;
    channels: number;
    bitrateBps: number;
  };
  params: {
    chunkMaxS: number;
    chunkMinS: number;
    chunkOverlapS: number;
    normalize: { sampleRate: number; channels: number; format: "mp3"; bitrate: string };
    maxBase64PayloadBytes: number;
    silence: { noiseDb: number; minDurationS: number };
  };
  chunks: ManifestChunk[];
}

export interface PrepareOptions {
  force?: boolean;
  now?: Date;
}

export interface PrepareResult {
  meetingId: string;
  prepared: boolean;
  manifest: PrepareManifest;
  manifestPath: string;
  doc: Readonly<MeetingDoc>;
}

function chunkFileName(index: number): string {
  return `chunk_${String(index).padStart(3, "0")}.mp3`;
}

function chunkRelativePath(index: number): string {
  return `${CHUNKS_DIR}/${chunkFileName(index)}`;
}

function safeReadManifest(path: string): PrepareManifest | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as PrepareManifest;
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1) return undefined;
    if (!Array.isArray(parsed.chunks) || !parsed.normalized || !parsed.params) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

async function validateManifest(
  manifest: PrepareManifest | undefined,
  meetingDir: string,
  doc: Readonly<MeetingDoc>,
  config: MinutesConfig,
): Promise<boolean> {
  if (!manifest) return false;
  if (manifest.meetingId !== doc.meetingId) return false;
  if (manifest.audioSha256 !== doc.audio.sha256) return false;
  if (
    manifest.params.chunkMaxS !== config.chunkMaxS ||
    manifest.params.chunkMinS !== config.chunkMinS ||
    manifest.params.chunkOverlapS !== config.chunkOverlapS
  ) {
    return false;
  }
  if (manifest.normalized.path !== NORMALIZED_AUDIO_PATH) return false;
  const normalizedAbsolute = join(meetingDir, manifest.normalized.path);
  if (!existsSync(normalizedAbsolute)) return false;
  if ((await sha256File(normalizedAbsolute)) !== manifest.normalized.sha256) return false;
  if (manifest.chunks.length === 0) return false;
  for (const chunk of manifest.chunks) {
    const chunkAbsolute = join(meetingDir, chunk.path);
    if (!existsSync(chunkAbsolute)) return false;
    if ((await sha256File(chunkAbsolute)) !== chunk.sha256) return false;
  }
  return true;
}

function docMatchesManifest(doc: Readonly<MeetingDoc>, manifest: PrepareManifest): boolean {
  if (!doc.preparedAt) return false;
  if (doc.status !== "transcribing") return false;
  if (doc.chunkPlan.overlapS !== manifest.params.chunkOverlapS) return false;
  if (doc.chunkPlan.chunks.length !== manifest.chunks.length) return false;
  return manifest.chunks.every((chunk, index) => {
    const existing = doc.chunkPlan.chunks[index];
    return (
      existing !== undefined &&
      existing.index === chunk.index &&
      existing.startS === chunk.startS &&
      existing.endS === chunk.endS &&
      existing.path === chunk.path &&
      existing.sha256 === chunk.sha256
    );
  });
}

async function updateMeetingDoc(
  harness: Awaited<ReturnType<typeof openMinutesHarness>>["harness"],
  conversationId: import("@earendil-works/pi-durable").ConversationId,
  mutate: (doc: MeetingDoc) => void,
): Promise<Readonly<MeetingDoc>> {
  await harness.commit(async (tx) => {
    const doc = await tx.doc(MeetingDocToken, conversationId);
    mutate(doc);
  }, BACKGROUND_CONTEXT);
  const saved = await harness.snapshot(MeetingDocToken, conversationId, BACKGROUND_CONTEXT);
  if (!saved) throw new Error("MeetingDoc was not persisted");
  return saved;
}

function resolveSourceAudio(meetingDir: string, doc: Readonly<MeetingDoc>, cwd: string): string {
  const fromDoc = resolve(cwd, doc.audio.path);
  if (existsSync(fromDoc)) return fromDoc;
  const fallback = join(meetingDir, `audio.${doc.audio.format}`);
  if (existsSync(fallback)) return fallback;
  throw new UserError(`Source audio not found for meeting ${doc.meetingId}: ${doc.audio.path}`);
}

function removeStaleChunks(chunksDir: string, keepNames: Set<string>): void {
  if (!existsSync(chunksDir)) return;
  for (const name of readdirSync(chunksDir)) {
    if (!/^chunk_\d+\.mp3$/.test(name)) continue;
    if (keepNames.has(name)) continue;
    try {
      unlinkSync(join(chunksDir, name));
    } catch {
      // Best-effort cleanup of stale chunks.
    }
  }
}

export async function prepareMeeting(
  config: MinutesConfig,
  meetingId: string,
  options: PrepareOptions = {},
): Promise<PrepareResult> {
  const opened = await openMinutesHarness(config);
  try {
    const { harness } = opened;
    const records = await listMeetingRecords(harness);
    const record = records.find((item) => item.doc.meetingId === meetingId);
    if (!record) {
      throw new UserError(`Meeting not found: ${meetingId}`);
    }
    const meetingDir = join(config.meetingsDir, record.doc.folder);
    const manifestPath = join(meetingDir, MANIFEST_PATH);

    if (!options.force) {
      const manifest = safeReadManifest(manifestPath);
      if (await validateManifest(manifest, meetingDir, record.doc, config)) {
        const validManifest = manifest!;
        let doc = record.doc;
        if (!docMatchesManifest(doc, validManifest)) {
          doc = await updateMeetingDoc(harness, record.conversationId, (draft) => {
            draft.status = "transcribing";
            draft.preparedAt = validManifest.createdAt;
            draft.audio.durationS = validManifest.normalized.probe.durationS;
            draft.audio.channels = validManifest.normalized.probe.channels;
            draft.audio.sampleRate = validManifest.normalized.probe.sampleRate;
            draft.chunkPlan = {
              overlapS: validManifest.params.chunkOverlapS,
              chunks: validManifest.chunks.map((chunk) => ({
                index: chunk.index,
                startS: chunk.startS,
                endS: chunk.endS,
                path: chunk.path,
                sha256: chunk.sha256,
              })),
            };
          });
        }
        return {
          meetingId,
          prepared: false,
          manifest: validManifest,
          manifestPath,
          doc,
        };
      }
    }

    await updateMeetingDoc(harness, record.conversationId, (draft) => {
      draft.status = "preparing";
      delete draft.error;
    });

    const sourcePath = resolveSourceAudio(meetingDir, record.doc, config.cwd);
    const sourceProbe = probeAudio(sourcePath);
    const normalizedAbsolute = join(meetingDir, NORMALIZED_AUDIO_PATH);
    const normalizedProbe = normalizeAudio(sourcePath, normalizedAbsolute, {
      sampleRate: 16000,
      channels: 1,
      bitrate: "64k",
    });
    const normalizedSha = await sha256File(normalizedAbsolute);
    const silences: SilenceInterval[] = detectSilences(normalizedAbsolute, {
      noiseDb: -35,
      minDurationS: 0.5,
    });
    const planned = planChunks(normalizedProbe.durationS, silences, {
      maxS: config.chunkMaxS,
      minS: config.chunkMinS,
      overlapS: config.chunkOverlapS,
      maxBase64Bytes: MAX_CHUNK_BASE64_BYTES,
      bitrateBps: NORMALIZED_BITRATE_BPS,
    });

    const chunksDir = join(meetingDir, CHUNKS_DIR);
    const manifestChunks: ManifestChunk[] = [];
    const keepNames = new Set<string>();
    for (const chunk of planned) {
      const relativePath = chunkRelativePath(chunk.index);
      const absolutePath = join(meetingDir, relativePath);
      const probed = cutClip(normalizedAbsolute, absolutePath, chunk.startS, chunk.endS, {
        bitrate: "64k",
        durationS: normalizedProbe.durationS,
      });
      const sha256 = await sha256File(absolutePath);
      const sizeBytes = statSync(absolutePath).size;
      const estimatedBase64Bytes = estimateBase64Bytes(sizeBytes);
      if (estimatedBase64Bytes >= MAX_CHUNK_BASE64_BYTES) {
        throw new UserError(
          `Chunk ${chunk.index} exceeds the base64 payload limit (${estimatedBase64Bytes} bytes)`,
        );
      }
      keepNames.add(chunkFileName(chunk.index));
      manifestChunks.push({
        index: chunk.index,
        startS: chunk.startS,
        endS: chunk.endS,
        durationS: chunk.durationS,
        overlapS: config.chunkOverlapS,
        path: relativePath,
        sha256,
        sizeBytes,
        estimatedBase64Bytes,
        cutoff: chunk.cutoff,
        probedDurationS: probed.durationS,
      });
    }
    removeStaleChunks(chunksDir, keepNames);

    const createdAt = (options.now ?? new Date()).toISOString();
    const manifest: PrepareManifest = {
      version: 1,
      meetingId,
      audioSha256: record.doc.audio.sha256,
      createdAt,
      source: {
        path: record.doc.audio.path,
        format: record.doc.audio.format,
        sizeBytes: sourceProbe.sizeBytes,
        probe: { ...sourceProbe, path: record.doc.audio.path },
      },
      normalized: {
        path: NORMALIZED_AUDIO_PATH,
        sha256: normalizedSha,
        sizeBytes: normalizedProbe.sizeBytes,
        probe: { ...normalizedProbe, path: NORMALIZED_AUDIO_PATH },
        format: "mp3",
        codec: "mp3",
        sampleRate: normalizedProbe.sampleRate,
        channels: normalizedProbe.channels,
        bitrateBps: NORMALIZED_BITRATE_BPS,
      },
      params: {
        chunkMaxS: config.chunkMaxS,
        chunkMinS: config.chunkMinS,
        chunkOverlapS: config.chunkOverlapS,
        normalize: { sampleRate: 16000, channels: 1, format: "mp3", bitrate: "64k" },
        maxBase64PayloadBytes: MAX_CHUNK_BASE64_BYTES,
        silence: { noiseDb: -35, minDurationS: 0.5 },
      },
      chunks: manifestChunks,
    };
    atomicWriteJson(manifestPath, manifest);

    const doc = await updateMeetingDoc(harness, record.conversationId, (draft) => {
      draft.status = "transcribing";
      draft.preparedAt = createdAt;
      draft.audio.durationS = normalizedProbe.durationS;
      draft.audio.channels = normalizedProbe.channels;
      draft.audio.sampleRate = normalizedProbe.sampleRate;
      draft.chunkPlan = {
        overlapS: config.chunkOverlapS,
        chunks: manifestChunks.map((chunk) => ({
          index: chunk.index,
          startS: chunk.startS,
          endS: chunk.endS,
          path: chunk.path,
          sha256: chunk.sha256,
        })),
      };
    });

    return {
      meetingId,
      prepared: true,
      manifest,
      manifestPath,
      doc,
    };
  } finally {
    await opened.close();
  }
}

export function readManifest(meetingDirAbsolute: string): PrepareManifest | undefined {
  return safeReadManifest(join(meetingDirAbsolute, MANIFEST_PATH));
}
